-- =============================================================================
-- Migration 061: Phase B2 — Business Place ID Index & Upsert Query Optimization
-- =============================================================================
-- Eliminates sequential scans and 8s statement timeouts in
-- `upsert_business_from_fingerprints` under concurrent discovery writes:
--   1. Adds partial B-tree index `idx_businesses_place_id` on
--      `public.businesses(place_id) WHERE place_id IS NOT NULL`.
--   2. Replaces `= ANY(b.fingerprints)` (non-GIN-indexable) with GIN `@>`
--      in the conflicting-place-id guard.
--   3. Splits the multi-branch `OR` lookup into separate index-friendly
--      `place_id` B-tree and `fingerprints &&` GIN lookups.
--
-- Transactional & idempotent (`run-migrations.mjs` compatible).
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_businesses_place_id
  ON public.businesses USING btree (place_id)
  WHERE place_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.upsert_business_from_fingerprints(
  p_name text,
  p_category text default null,
  p_niche text default null,
  p_query_used text default null,
  p_region text default null,
  p_country_code text default null,
  p_address text default null,
  p_website text default null,
  p_email text default null,
  p_phone text default null,
  p_instagram text default null,
  p_facebook text default null,
  p_linkedin text default null,
  p_emails jsonb default '[]'::jsonb,
  p_phones jsonb default '[]'::jsonb,
  p_field_provenance jsonb default '{}'::jsonb,
  p_website_is_weak boolean default null,
  p_ssl_valid boolean default null,
  p_load_time_ms integer default null,
  p_seo jsonb default '{}'::jsonb,
  p_blog jsonb default '{}'::jsonb,
  p_reviews_count integer default 0,
  p_reviews_rating numeric default null,
  p_has_photos boolean default false,
  p_is_disqualified boolean default false,
  p_signals jsonb default '{}'::jsonb,
  p_raw_data jsonb default '{}'::jsonb,
  p_fingerprints text[] default '{}'::text[],
  p_place_id text default null
)
RETURNS TABLE (
  business_id uuid,
  action text,              -- 'inserted' | 'updated' | 'ambiguous'
  ambiguous_ids uuid[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_sorted_fingerprints text[];
  v_fp text;
  v_matching_ids uuid[];
  v_place_matching_ids uuid[];
  v_fp_matching_ids uuid[];
  v_match_count integer;
  v_existing_id uuid;
  v_place_id text;
  v_current_fps text[];
  v_current_emails jsonb;
  v_current_phones jsonb;
  v_current_place_id text;
  v_merged_fingerprints text[];
  v_merged_emails jsonb;
  v_merged_phones jsonb;
BEGIN
  -- Normalize place_id
  v_place_id := nullif(trim(p_place_id), '');

  -- Filter, clean, and deterministically sort fingerprints
  SELECT array_agg(DISTINCT trim(f) ORDER BY trim(f))
  INTO v_sorted_fingerprints
  FROM unnest(p_fingerprints) f
  WHERE f IS NOT NULL AND length(trim(f)) > 0;

  IF v_sorted_fingerprints IS NULL THEN
    v_sorted_fingerprints := '{}'::text[];
  END IF;

  -- Ensure place:<place_id> is present if place_id was provided
  IF v_place_id IS NOT NULL THEN
    IF NOT ('place:' || lower(v_place_id) = ANY(v_sorted_fingerprints)) THEN
      SELECT array_agg(DISTINCT f ORDER BY f)
      INTO v_sorted_fingerprints
      FROM unnest(v_sorted_fingerprints || ARRAY['place:' || lower(v_place_id)]) f;
    END IF;
  END IF;

  -- Reject unidentifiable business candidates
  IF v_place_id IS NULL AND coalesce(cardinality(v_sorted_fingerprints), 0) = 0 THEN
    RAISE EXCEPTION 'invalid_identity: business candidate must have a valid place_id or at least one valid fingerprint'
      USING ERRCODE = '22023';
  END IF;

  -- 1. Deterministic transaction-level advisory locking (Sorted Order)
  IF array_length(v_sorted_fingerprints, 1) > 0 THEN
    FOREACH v_fp IN ARRAY v_sorted_fingerprints LOOP
      PERFORM pg_advisory_xact_lock(424242, hashtext(v_fp));
    END LOOP;
  END IF;

  -- 2. Conflicting Place ID Protection (GIN-indexable `@>` operator)
  IF v_place_id IS NOT NULL THEN
    SELECT array_agg(b.id)
    INTO v_matching_ids
    FROM public.businesses b
    WHERE b.fingerprints @> ARRAY['place:' || lower(v_place_id)]
      AND b.place_id IS NOT NULL
      AND b.place_id <> v_place_id;

    IF v_matching_ids IS NOT NULL AND cardinality(v_matching_ids) > 0 THEN
      RETURN QUERY SELECT NULL::uuid, 'ambiguous'::text, v_matching_ids;
      RETURN;
    END IF;
  END IF;

  -- 3. Split index-friendly lookup (B-tree on place_id + GIN on fingerprints)
  IF v_place_id IS NOT NULL THEN
    SELECT array_agg(b.id)
    INTO v_place_matching_ids
    FROM public.businesses b
    WHERE b.place_id = v_place_id;

    IF coalesce(cardinality(v_sorted_fingerprints), 0) > 0 THEN
      SELECT array_agg(b.id)
      INTO v_fp_matching_ids
      FROM public.businesses b
      WHERE b.place_id IS NULL
        AND b.fingerprints && v_sorted_fingerprints;
    END IF;

    SELECT array_agg(DISTINCT id)
    INTO v_matching_ids
    FROM unnest(coalesce(v_place_matching_ids, '{}'::uuid[]) || coalesce(v_fp_matching_ids, '{}'::uuid[])) AS id;
  ELSE
    SELECT array_agg(b.id)
    INTO v_matching_ids
    FROM public.businesses b
    WHERE b.fingerprints && v_sorted_fingerprints;
  END IF;

  v_match_count := coalesce(cardinality(v_matching_ids), 0);

  -- 4. Outcome A: Multiple matching records -> AMBIGUOUS
  IF v_match_count > 1 THEN
    RETURN QUERY SELECT NULL::uuid, 'ambiguous'::text, v_matching_ids;
    RETURN;
  END IF;

  -- 5. Outcome B: Exactly one matching record -> ROW LOCK & IDENTITY AUDIT
  IF v_match_count = 1 THEN
    v_existing_id := v_matching_ids[1];

    SELECT b.fingerprints, b.emails, b.phones, b.place_id
    INTO v_current_fps, v_current_emails, v_current_phones, v_current_place_id
    FROM public.businesses b
    WHERE b.id = v_existing_id
    FOR UPDATE;

    IF v_place_id IS NOT NULL AND v_current_place_id IS NOT NULL AND v_current_place_id <> v_place_id THEN
      RETURN QUERY SELECT NULL::uuid, 'ambiguous'::text, ARRAY[v_existing_id];
      RETURN;
    END IF;

    IF v_place_id IS NULL AND v_current_place_id IS NULL THEN
      RETURN QUERY SELECT NULL::uuid, 'ambiguous'::text, ARRAY[v_existing_id];
      RETURN;
    END IF;

    IF (v_place_id IS NOT NULL AND v_current_place_id IS NULL)
       OR (v_place_id IS NULL AND v_current_place_id IS NOT NULL) THEN
      IF v_place_id IS NOT NULL AND ('place:' || lower(v_place_id) = ANY(coalesce(v_current_fps, '{}'::text[]))) THEN
        NULL;
      ELSE
        RETURN QUERY SELECT NULL::uuid, 'ambiguous'::text, ARRAY[v_existing_id];
        RETURN;
      END IF;
    END IF;

    SELECT array_agg(DISTINCT f ORDER BY f)
    INTO v_merged_fingerprints
    FROM (
      SELECT unnest(coalesce(v_current_fps, '{}'::text[])) AS f
      UNION
      SELECT unnest(v_sorted_fingerprints) AS f
    ) s;

    SELECT coalesce(jsonb_agg(DISTINCT e.val), '[]'::jsonb)
    INTO v_merged_emails
    FROM (
      SELECT jsonb_array_elements_text(coalesce(v_current_emails, '[]'::jsonb)) AS val
      UNION
      SELECT jsonb_array_elements_text(coalesce(p_emails, '[]'::jsonb)) AS val
    ) e
    WHERE e.val IS NOT NULL AND length(trim(e.val)) > 0;

    SELECT coalesce(jsonb_agg(DISTINCT p.val), '[]'::jsonb)
    INTO v_merged_phones
    FROM (
      SELECT jsonb_array_elements_text(coalesce(v_current_phones, '[]'::jsonb)) AS val
      UNION
      SELECT jsonb_array_elements_text(coalesce(p_phones, '[]'::jsonb)) AS val
    ) p
    WHERE p.val IS NOT NULL AND length(trim(p.val)) > 0;

    UPDATE public.businesses b
    SET
      last_verified_at = now(),
      verification_due_at = now() + interval '30 days',
      last_verification_kind = 'rediscovery',
      confidence = least(coalesce(b.confidence, 65) + 5, 100),
      niche = coalesce(b.niche, p_niche),
      country_code = coalesce(b.country_code, p_country_code),
      website = coalesce(b.website, p_website),
      email = coalesce(b.email, p_email),
      phone = coalesce(b.phone, p_phone),
      instagram = coalesce(b.instagram, p_instagram),
      facebook = coalesce(b.facebook, p_facebook),
      linkedin = coalesce(p_linkedin, b.linkedin),
      emails = v_merged_emails,
      phones = v_merged_phones,
      website_is_weak = coalesce(p_website_is_weak, b.website_is_weak),
      ssl_valid = coalesce(p_ssl_valid, b.ssl_valid),
      load_time_ms = coalesce(p_load_time_ms, b.load_time_ms),
      place_id = coalesce(b.place_id, v_place_id),
      fingerprints = v_merged_fingerprints,
      updated_at = now()
    WHERE b.id = v_existing_id;

    RETURN QUERY SELECT v_existing_id, 'updated'::text, NULL::uuid[];
    RETURN;
  END IF;

  -- 5. Outcome C: Zero matching records -> INSERT
  INSERT INTO public.businesses (
    name, category, niche, query_used, region, country_code, address,
    website, email, phone, instagram, facebook, linkedin, emails, phones,
    field_provenance, website_is_weak, ssl_valid, load_time_ms, seo, blog,
    reviews_count, reviews_rating, has_photos, is_disqualified,
    last_verification_kind, signals, raw_data, fingerprints, place_id
  ) VALUES (
    coalesce(p_name, 'Unnamed Business'),
    p_category, p_niche, p_query_used, p_region, p_country_code, p_address,
    p_website, p_email, p_phone, p_instagram, p_facebook, p_linkedin,
    coalesce(p_emails, '[]'::jsonb),
    coalesce(p_phones, '[]'::jsonb),
    coalesce(p_field_provenance, '{}'::jsonb),
    p_website_is_weak, p_ssl_valid, p_load_time_ms,
    coalesce(p_seo, '{}'::jsonb),
    coalesce(p_blog, '{}'::jsonb),
    coalesce(p_reviews_count, 0),
    p_reviews_rating,
    coalesce(p_has_photos, false),
    coalesce(p_is_disqualified, false),
    'full',
    coalesce(p_signals, '{}'::jsonb),
    coalesce(p_raw_data, '{}'::jsonb),
    v_sorted_fingerprints,
    v_place_id
  )
  RETURNING id INTO v_existing_id;

  RETURN QUERY SELECT v_existing_id, 'inserted'::text, NULL::uuid[];
  RETURN;
END;
$$;

ALTER FUNCTION public.upsert_business_from_fingerprints(
  text, text, text, text, text, text, text, text, text, text,
  text, text, text, jsonb, jsonb, jsonb, boolean, boolean, integer, jsonb,
  jsonb, integer, numeric, boolean, boolean, jsonb, jsonb, text[], text
) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.upsert_business_from_fingerprints(
  text, text, text, text, text, text, text, text, text, text,
  text, text, text, jsonb, jsonb, jsonb, boolean, boolean, integer, jsonb,
  jsonb, integer, numeric, boolean, boolean, jsonb, jsonb, text[], text
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.upsert_business_from_fingerprints(
  text, text, text, text, text, text, text, text, text, text,
  text, text, text, jsonb, jsonb, jsonb, boolean, boolean, integer, jsonb,
  jsonb, integer, numeric, boolean, boolean, jsonb, jsonb, text[], text
) TO service_role, postgres;
