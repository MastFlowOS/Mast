-- =============================================================================
-- Migration 058: Lead Business Category Preservation & Delivery Parity
-- =============================================================================
-- Separates:
--   - `leads.niche`    : Search configuration (what the user asked to find)
--   - `leads.category` : Business classification (what Google Maps says the business actually is)
--
-- Backwards-compatible and idempotent:
--   - Adds nullable `category TEXT` to `public.leads`
--   - Backfills existing leads from `public.businesses.category` where null
--   - Updates `deliver_lead_for_user` to persist `p_lead_row->>'category'`
--     (preserving all existing cooldown, concurrency lock, and credit rules).
-- =============================================================================

ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS category TEXT;

-- Safe, idempotent backfill for existing production rows
UPDATE public.leads l
SET category = b.category
FROM public.businesses b
WHERE l.business_id = b.id
  AND l.category IS NULL
  AND b.category IS NOT NULL
  AND pg_catalog.btrim(b.category) <> '';

CREATE OR REPLACE FUNCTION public.deliver_lead_for_user(
  p_user_id uuid,
  p_business_id uuid,
  p_lead_row jsonb,
  p_daily_limit integer DEFAULT NULL,
  p_monthly_limit integer DEFAULT NULL,
  p_discovery_plan_id uuid DEFAULT NULL
)
RETURNS TABLE (
  status text,
  lead_id bigint,
  was_new_for_user boolean,
  credit_charged boolean,
  limit_reached boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_existing_lead_id bigint;
  v_inserted_lead_id bigint;
  v_plan_claimed boolean := FALSE;
  v_credit_allowed boolean := FALSE;
  v_source_label text;
  v_discovery_mode text;
  v_profession_slug text;
  v_cooldown_until timestamptz;
  v_cooldown_days integer;
  v_cooldown_max_users integer;
BEGIN
  v_profession_slug := COALESCE(NULLIF(pg_catalog.btrim(p_lead_row->>'profession_slug'), ''), '__global__');

  -- 1. Serialize concurrent delivery attempts for the same (user, business) pair
  PERFORM pg_catalog.pg_advisory_xact_lock(
    424243,
    pg_catalog.hashtext(p_user_id::text || ':' || p_business_id::text)
  );

  -- 2. Check if user already owns this business
  SELECT l.id INTO v_existing_lead_id
  FROM public.leads l
  WHERE l.user_id = p_user_id
    AND l.business_id = p_business_id
  LIMIT 1;

  IF v_existing_lead_id IS NOT NULL THEN
    RETURN QUERY SELECT 'duplicate'::text, v_existing_lead_id, FALSE, FALSE, FALSE;
    RETURN;
  END IF;

  -- 3. Serialize and check per-profession cooldown before claiming any plan
  --    slot or charging user credits.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    424244,
    pg_catalog.hashtext(p_business_id::text || ':' || v_profession_slug)
  );

  SELECT bpc.cooldown_until INTO v_cooldown_until
  FROM public.business_profession_cooldowns bpc
  WHERE bpc.business_id = p_business_id
    AND bpc.profession_slug = v_profession_slug;

  IF v_cooldown_until IS NOT NULL AND v_cooldown_until > pg_catalog.now() THEN
    RETURN QUERY SELECT 'duplicate'::text, NULL::bigint, FALSE, FALSE, FALSE;
    RETURN;
  END IF;

  -- 4. If attached to a discovery plan, claim a delivery slot atomically
  IF p_discovery_plan_id IS NOT NULL THEN
    SELECT public.claim_discovery_delivery(p_discovery_plan_id) INTO v_plan_claimed;
    IF NOT COALESCE(v_plan_claimed, FALSE) THEN
      RETURN QUERY SELECT 'plan_limit_reached'::text, NULL::bigint, FALSE, FALSE, TRUE;
      RETURN;
    END IF;
  END IF;

  -- 5. Reserve 1 lead credit atomically
  SELECT u.allowed INTO v_credit_allowed
  FROM public.try_increment_lead_usage(p_user_id, p_daily_limit, p_monthly_limit, 1) u;

  IF NOT COALESCE(v_credit_allowed, FALSE) THEN
    IF v_plan_claimed AND p_discovery_plan_id IS NOT NULL THEN
      PERFORM public.release_discovery_delivery(p_discovery_plan_id);
    END IF;
    RETURN QUERY SELECT 'credit_limit_reached'::text, NULL::bigint, FALSE, FALSE, TRUE;
    RETURN;
  END IF;

  -- 6. Insert the lead row (ON CONFLICT DO NOTHING as safety belt)
  INSERT INTO public.leads (
    user_id,
    business_id,
    profession_slug,
    opportunity_score,
    discovery_mode,
    scrape_job_id,
    credit_charged,
    business_name,
    instagram_handle,
    linkedin_handle,
    email,
    website,
    phone,
    niche,
    category,
    location,
    status,
    ig_followers,
    ig_bio,
    ig_last_post,
    source
  ) VALUES (
    p_user_id,
    p_business_id,
    p_lead_row->>'profession_slug',
    CASE WHEN p_lead_row->>'opportunity_score' IS NOT NULL
         THEN (p_lead_row->>'opportunity_score')::numeric
         ELSE NULL
    END,
    p_lead_row->>'discovery_mode',
    CASE WHEN NULLIF(p_lead_row->>'scrape_job_id', '') IS NOT NULL
         THEN (p_lead_row->>'scrape_job_id')::uuid
         ELSE NULL
    END,
    TRUE,
    COALESCE(p_lead_row->>'business_name', 'Unnamed Business'),
    p_lead_row->>'instagram_handle',
    p_lead_row->>'linkedin_handle',
    p_lead_row->>'email',
    p_lead_row->>'website',
    p_lead_row->>'phone',
    p_lead_row->>'niche',
    NULLIF(pg_catalog.btrim(COALESCE(p_lead_row->>'category', '')), ''),
    p_lead_row->>'location',
    COALESCE(p_lead_row->>'status', 'new'),
    p_lead_row->>'ig_followers',
    p_lead_row->>'ig_bio',
    p_lead_row->>'ig_last_post',
    COALESCE(p_lead_row->>'source', 'discover_live')
  )
  ON CONFLICT (user_id, business_id) WHERE business_id IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_inserted_lead_id;

  IF v_inserted_lead_id IS NULL THEN
    PERFORM public.try_increment_lead_usage(p_user_id, p_daily_limit, p_monthly_limit, -1);
    IF v_plan_claimed AND p_discovery_plan_id IS NOT NULL THEN
      PERFORM public.release_discovery_delivery(p_discovery_plan_id);
    END IF;

    SELECT l.id INTO v_existing_lead_id
    FROM public.leads l
    WHERE l.user_id = p_user_id
      AND l.business_id = p_business_id
    LIMIT 1;

    RETURN QUERY SELECT 'duplicate'::text, v_existing_lead_id, FALSE, FALSE, FALSE;
    RETURN;
  END IF;

  -- 7. Increment per-profession delivery counter and stamp 15-day cooldown
  --    only when the 5th distinct user in this profession receives the lead.
  v_cooldown_days := GREATEST(
    1,
    COALESCE(NULLIF(p_lead_row->>'cooldown_days', '')::integer, 15)
  );
  v_cooldown_max_users := GREATEST(
    1,
    COALESCE(NULLIF(p_lead_row->>'cooldown_max_users', '')::integer, 5)
  );

  INSERT INTO public.business_profession_cooldowns AS bpc (
    business_id,
    profession_slug,
    delivery_count,
    window_started_at,
    cooldown_until,
    updated_at
  ) VALUES (
    p_business_id,
    v_profession_slug,
    1,
    pg_catalog.now(),
    CASE WHEN 1 >= v_cooldown_max_users
         THEN pg_catalog.now() + pg_catalog.make_interval(days => v_cooldown_days)
         ELSE NULL
    END,
    pg_catalog.now()
  )
  ON CONFLICT (business_id, profession_slug) DO UPDATE
  SET
    delivery_count = CASE
      WHEN (bpc.cooldown_until IS NOT NULL AND bpc.cooldown_until <= pg_catalog.now())
        OR bpc.window_started_at <= pg_catalog.now() - pg_catalog.make_interval(days => v_cooldown_days)
      THEN 1
      ELSE bpc.delivery_count + 1
    END,
    window_started_at = CASE
      WHEN (bpc.cooldown_until IS NOT NULL AND bpc.cooldown_until <= pg_catalog.now())
        OR bpc.window_started_at <= pg_catalog.now() - pg_catalog.make_interval(days => v_cooldown_days)
      THEN pg_catalog.now()
      ELSE bpc.window_started_at
    END,
    cooldown_until = CASE
      WHEN (
        CASE
          WHEN (bpc.cooldown_until IS NOT NULL AND bpc.cooldown_until <= pg_catalog.now())
            OR bpc.window_started_at <= pg_catalog.now() - pg_catalog.make_interval(days => v_cooldown_days)
          THEN 1
          ELSE bpc.delivery_count + 1
        END
      ) >= v_cooldown_max_users
      THEN pg_catalog.now() + pg_catalog.make_interval(days => v_cooldown_days)
      ELSE NULL
    END,
    updated_at = pg_catalog.now();

  -- 8. Seed initial timeline activity (non-fatal)
  v_discovery_mode := COALESCE(p_lead_row->>'discovery_mode', 'live');
  v_source_label := CASE v_discovery_mode
    WHEN 'live' THEN 'Live Discovery'
    WHEN 'instant_pool_ranked' THEN 'Instant Discovery (Opportunity-ranked)'
    ELSE 'Instant Discovery'
  END;

  BEGIN
    INSERT INTO public.lead_activities (
      lead_id,
      user_id,
      type,
      timestamp,
      content
    ) VALUES (
      v_inserted_lead_id,
      p_user_id,
      'opportunity_discovered',
      pg_catalog.now(),
      'Opportunity discovered via ' || v_source_label || '.'
    );
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  RETURN QUERY SELECT 'delivered'::text, v_inserted_lead_id, TRUE, TRUE, FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.deliver_lead_for_user(
  uuid, uuid, jsonb, integer, integer, uuid
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.deliver_lead_for_user(
  uuid, uuid, jsonb, integer, integer, uuid
) TO service_role;
