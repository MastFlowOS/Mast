-- =============================================================================
-- Migration 060: Opportunity Intelligence Hardening (RLS, Pool Lookup, Delivery)
-- =============================================================================
-- Additive, idempotent hardening migration addressing pre-deployment audit findings:
--   1. Strict ownership-aware & team-workspace-aware RLS across:
--        - `user_service_profiles` (workspace read via mast_can_access_user_data;
--          write strictly owner-only auth.uid() = user_id)
--        - `business_evidence_snapshots` (public business facts readable by
--          workspace lead owners via mast_can_access_user_data; write service_role only)
--        - `opportunity_audits` (STRICT lead-linked isolation: readable ONLY when
--          the authenticated user/workspace has a lead explicitly linked via
--          l.opportunity_audit_id = opportunity_audits.id AND matching business_id;
--          NEVER grants cross-freelancer access merely from shared business_id
--          or matching service_profile_hash; write service_role only).
--   2. Safe FK constraint on `leads.opportunity_audit_id -> opportunity_audits(id) ON DELETE SET NULL`.
--   3. Extend 11-argument `pool_lookup` RPC to return `explanation_summary` from
--      its existing LEFT JOIN on `business_opportunity_scores` (0 extra DB round-trips).
--   4. Update 6-argument `deliver_lead_for_user` RPC to persist `opportunity_reason`,
--      `opportunity_audit_status`, and `opportunity_score_source` from `p_lead_row`
--      while preserving exact signature, credit, cooldown, and locking guarantees.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Safe FK on leads.opportunity_audit_id (idempotent)
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'leads_opportunity_audit_id_fkey'
      AND conrelid = 'public.leads'::regclass
  ) THEN
    ALTER TABLE public.leads
      ADD CONSTRAINT leads_opportunity_audit_id_fkey
      FOREIGN KEY (opportunity_audit_id)
      REFERENCES public.opportunity_audits(id)
      ON DELETE SET NULL;
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 2. Tighten RLS Policies (Privacy Isolation + Team Workspace Parity w/ 055)
-- -----------------------------------------------------------------------------

-- 2a. user_service_profiles:
--   - SELECT: owner OR authorized active team workspace member via mast_can_access_user_data(user_id)
--   - INSERT / UPDATE / DELETE: STRICTLY profile owner only (auth.uid() = user_id)
DROP POLICY IF EXISTS user_service_profiles_owner_select ON public.user_service_profiles;
DROP POLICY IF EXISTS user_service_profiles_owner_upsert ON public.user_service_profiles;
DROP POLICY IF EXISTS user_service_profiles_owner_insert ON public.user_service_profiles;
DROP POLICY IF EXISTS user_service_profiles_owner_update ON public.user_service_profiles;
DROP POLICY IF EXISTS user_service_profiles_owner_delete ON public.user_service_profiles;

CREATE POLICY user_service_profiles_workspace_select
  ON public.user_service_profiles
  FOR SELECT TO authenticated
  USING (public.mast_can_access_user_data(user_id));

CREATE POLICY user_service_profiles_owner_insert
  ON public.user_service_profiles
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY user_service_profiles_owner_update
  ON public.user_service_profiles
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY user_service_profiles_owner_delete
  ON public.user_service_profiles
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON public.user_service_profiles FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_service_profiles TO authenticated;
GRANT ALL ON public.user_service_profiles TO service_role;

-- 2b. business_evidence_snapshots (shared public business facts only; zero private freelancer data):
--   - SELECT: owner OR authorized team member owning a lead for that business_id
--   - INSERT / UPDATE / DELETE: service_role ONLY
DROP POLICY IF EXISTS business_evidence_snapshots_lead_owner_select ON public.business_evidence_snapshots;
DROP POLICY IF EXISTS business_evidence_snapshots_workspace_select ON public.business_evidence_snapshots;

CREATE POLICY business_evidence_snapshots_workspace_select
  ON public.business_evidence_snapshots
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.leads l
      WHERE l.business_id = business_evidence_snapshots.business_id
        AND public.mast_can_access_user_data(l.user_id)
    )
  );

REVOKE ALL ON public.business_evidence_snapshots FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE ON public.business_evidence_snapshots FROM authenticated;
GRANT SELECT ON public.business_evidence_snapshots TO authenticated;
GRANT ALL ON public.business_evidence_snapshots TO service_role;

-- 2c. opportunity_audits (strict ownership-aware lead-linked isolation):
--   - SELECT: authorized ONLY when the user/workspace owns a lead explicitly
--     associated with THIS exact audit record (l.opportunity_audit_id = opportunity_audits.id
--     AND l.business_id = opportunity_audits.business_id AND mast_can_access_user_data(l.user_id)).
--     Prevents Freelancer A from reading Freelancer B's audit for the same business_id,
--     and never grants access merely from a matching service_profile_hash without a linked lead.
--   - INSERT / UPDATE / DELETE: service_role ONLY
DROP POLICY IF EXISTS opportunity_audits_lead_owner_select ON public.opportunity_audits;
DROP POLICY IF EXISTS opportunity_audits_workspace_select ON public.opportunity_audits;

CREATE POLICY opportunity_audits_workspace_select
  ON public.opportunity_audits
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.leads l
      WHERE l.business_id = opportunity_audits.business_id
        AND l.opportunity_audit_id = opportunity_audits.id
        AND public.mast_can_access_user_data(l.user_id)
    )
  );

REVOKE ALL ON public.opportunity_audits FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE ON public.opportunity_audits FROM authenticated;
GRANT SELECT ON public.opportunity_audits TO authenticated;
GRANT ALL ON public.opportunity_audits TO service_role;

-- -----------------------------------------------------------------------------
-- 3. Extend 11-argument pool_lookup RPC to return explanation_summary (0 extra queries)
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.pool_lookup(
  uuid, text, text, text, boolean, integer, text[], boolean, text[], numeric, integer
);

CREATE OR REPLACE FUNCTION public.pool_lookup(
  p_user_id uuid,
  p_region text,
  p_niche text,
  p_profession_slug text,
  p_rank boolean,
  p_limit integer,
  p_country_codes text[],
  p_country_strict boolean,
  p_channels text[],
  p_min_rating numeric DEFAULT NULL,
  p_min_reviews integer DEFAULT NULL
)
RETURNS TABLE (
  business_id uuid,
  opportunity_score numeric,
  explanation_summary text
)
LANGUAGE sql
STABLE
AS $$
  SELECT b.id AS business_id,
         s.opportunity_score,
         s.explanation_summary
  FROM public.businesses b
  LEFT JOIN public.business_opportunity_scores s
    ON s.business_id = b.id AND s.profession_slug = p_profession_slug
  WHERE b.is_disqualified = false
    AND b.archived_at IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM public.business_profession_cooldowns bpc
      WHERE bpc.business_id = b.id
        AND bpc.profession_slug = COALESCE(NULLIF(btrim(p_profession_slug), ''), '__global__')
        AND bpc.cooldown_until IS NOT NULL
        AND bpc.cooldown_until > now()
    )
    AND (
      CASE
        WHEN p_country_strict THEN coalesce(b.country_code = ANY(p_country_codes), false)
        ELSE (
          p_region = ''
          OR b.region ILIKE '%' || p_region || '%'
          OR coalesce(b.country_code = ANY(p_country_codes), false)
        )
      END
    )
    AND (p_niche = '' OR b.niche ILIKE '%' || p_niche || '%')
    AND NOT EXISTS (
      SELECT 1 FROM public.leads l
      WHERE l.user_id = p_user_id AND l.business_id = b.id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM unnest(coalesce(p_channels, ARRAY[]::text[])) AS requested(channel)
      WHERE NOT coalesce(
        CASE requested.channel
          WHEN 'email' THEN nullif(btrim(b.email), '') IS NOT NULL
          WHEN 'phone' THEN nullif(btrim(b.phone), '') IS NOT NULL
          WHEN 'instagram' THEN nullif(btrim(b.instagram), '') IS NOT NULL
          WHEN 'website' THEN nullif(btrim(b.website), '') IS NOT NULL
          ELSE false
        END,
        false
      )
    )
    AND (
      p_min_rating IS NULL
      OR b.reviews_rating IS NULL
      OR b.reviews_rating <= 0
      OR b.reviews_rating > 5
      OR b.reviews_rating >= p_min_rating
    )
    AND (
      p_min_reviews IS NULL
      OR b.reviews_count IS NULL
      OR b.reviews_count <= 0
      OR b.reviews_count >= p_min_reviews
    )
  ORDER BY
    (CASE WHEN p_rank THEN coalesce(s.opportunity_score, -1) ELSE 0 END) DESC,
    b.first_discovered_at DESC
  LIMIT p_limit;
$$;

REVOKE ALL ON FUNCTION public.pool_lookup(
  uuid, text, text, text, boolean, integer, text[], boolean, text[], numeric, integer
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.pool_lookup(
  uuid, text, text, text, boolean, integer, text[], boolean, text[], numeric, integer
) TO service_role;

COMMENT ON FUNCTION public.pool_lookup(uuid, text, text, text, boolean, integer, text[], boolean, text[], numeric, integer) IS
  'Shared pool lookup. Returns business_id, opportunity_score, and baseline explanation_summary in a single query with cooldown, channel, and quality floors.';

-- -----------------------------------------------------------------------------
-- 4. Update deliver_lead_for_user RPC to persist opportunity_reason,
--    opportunity_audit_status, and opportunity_score_source from p_lead_row
--    (preserves exact 6-arg signature, credit, cooldown, duplicate & lock semantics)
-- -----------------------------------------------------------------------------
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
    opportunity_reason,
    opportunity_audit_status,
    opportunity_score_source,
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
    NULLIF(pg_catalog.btrim(COALESCE(p_lead_row->>'opportunity_reason', '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(p_lead_row->>'opportunity_audit_status', '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(p_lead_row->>'opportunity_score_source', '')), ''),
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
