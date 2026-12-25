-- =============================================================================
-- Migration 063: Phase 2 — Multi-Location Business Upsert Reliability
-- =============================================================================
-- Fixes the 21 production `ambiguous` upsert failures where a distinct Google
-- Maps branch (with a valid p_place_id) collided on shared brand fingerprints
-- (web:, tel:, name:) or contaminated fingerprints[] on another branch's row.
--
-- Identity Hierarchy when p_place_id IS NOT NULL:
--   1. Exact `b.place_id = v_place_id` match -> UPDATE that exact branch.
--   2. Legacy `b.place_id IS NULL AND b.fingerprints @> ARRAY['place:' || lower(v_place_id)]`
--      -> backfill `place_id = v_place_id` and UPDATE that exact branch.
--   3. Otherwise -> INSERT as a new distinct branch with `place_id = v_place_id`.
--      Never merge into another branch (different place_id or legacy place_id IS NULL
--      OSM/chain row) solely because website, phone, or name fingerprints overlap.
--
-- Identity Hierarchy when p_place_id IS NULL:
--   - Match by `b.fingerprints && v_sorted_fingerprints`.
--   - 0 matches -> INSERT.
--   - 1 match with `b.place_id IS NULL` -> UPDATE.
--   - 1 match with `b.place_id IS NOT NULL` or > 1 matches -> return 'ambiguous'.
-- =============================================================================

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
  p_reviews_count integer default null,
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
  action text,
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
  v_match_count integer;
  v_existing_id uuid;
  v_place_id text;
  v_current_fps text[];
  v_current_emails jsonb;
  v_current_phones jsonb;
  v_current_place_id text;
  v_current_cc text;
  v_effective_cc text;
  v_merged_fingerprints text[];
  v_merged_emails jsonb;
  v_merged_phones jsonb;
  v_valid_email text;
  v_valid_phone text;
  v_valid_instagram text;
BEGIN
  v_place_id := nullif(trim(p_place_id), '');

  SELECT array_agg(DISTINCT trim(f) ORDER BY trim(f))
  INTO v_sorted_fingerprints
  FROM unnest(p_fingerprints) f
  WHERE f IS NOT NULL AND length(trim(f)) > 0;

  IF v_sorted_fingerprints IS NULL THEN
    v_sorted_fingerprints := '{}'::text[];
  END IF;

  IF v_place_id IS NOT NULL THEN
    IF NOT ('place:' || lower(v_place_id) = ANY(v_sorted_fingerprints)) THEN
      SELECT array_agg(DISTINCT f ORDER BY f)
      INTO v_sorted_fingerprints
      FROM unnest(v_sorted_fingerprints || ARRAY['place:' || lower(v_place_id)]) f;
    END IF;
  END IF;

  IF v_place_id IS NULL AND coalesce(cardinality(v_sorted_fingerprints), 0) = 0 THEN
    RAISE EXCEPTION 'invalid_identity: business candidate must have a valid place_id or at least one valid fingerprint'
      USING ERRCODE = '22023';
  END IF;

  -- Deterministic sorted advisory locks serialize concurrent upserts of the same identity
  IF array_length(v_sorted_fingerprints, 1) > 0 THEN
    FOREACH v_fp IN ARRAY v_sorted_fingerprints LOOP
      PERFORM pg_advisory_xact_lock(424242, hashtext(v_fp));
    END LOOP;
  END IF;

  IF v_place_id IS NOT NULL THEN
    -- 1. Strongest branch-level identity: exact place_id match
    SELECT array_agg(b.id)
    INTO v_matching_ids
    FROM public.businesses b
    WHERE b.place_id = v_place_id;

    -- 2. If no exact place_id match, check for a legacy place_id IS NULL row
    --    that explicitly carries this exact place:<id> fingerprint
    IF coalesce(cardinality(v_matching_ids), 0) = 0 THEN
      SELECT array_agg(b.id)
      INTO v_matching_ids
      FROM public.businesses b
      WHERE b.place_id IS NULL
        AND b.fingerprints @> ARRAY['place:' || lower(v_place_id)];
    END IF;
  ELSE
    -- No place_id provided: fall back to fingerprint overlap
    SELECT array_agg(b.id)
    INTO v_matching_ids
    FROM public.businesses b
    WHERE b.fingerprints && v_sorted_fingerprints;
  END IF;

  v_match_count := coalesce(cardinality(v_matching_ids), 0);

  IF v_match_count > 1 THEN
    RETURN QUERY SELECT NULL::uuid, 'ambiguous'::text, v_matching_ids;
    RETURN;
  END IF;

  IF v_match_count = 1 THEN
    v_existing_id := v_matching_ids[1];

    SELECT b.fingerprints, b.emails, b.phones, b.place_id, b.country_code
    INTO v_current_fps, v_current_emails, v_current_phones, v_current_place_id, v_current_cc
    FROM public.businesses b
    WHERE b.id = v_existing_id
    FOR UPDATE;

    -- Safety guard: never merge across two different non-null place_ids
    IF v_place_id IS NOT NULL AND v_current_place_id IS NOT NULL AND v_current_place_id <> v_place_id THEN
      RETURN QUERY SELECT NULL::uuid, 'ambiguous'::text, ARRAY[v_existing_id];
      RETURN;
    END IF;

    -- When p_place_id is NULL, do not merge into a branch that already owns a place_id
    IF v_place_id IS NULL AND v_current_place_id IS NOT NULL THEN
      RETURN QUERY SELECT NULL::uuid, 'ambiguous'::text, ARRAY[v_existing_id];
      RETURN;
    END IF;

    v_effective_cc := coalesce(nullif(trim(p_country_code), ''), v_current_cc);
    v_valid_email := CASE WHEN public._is_valid_contact_email(p_email) THEN lower(trim(p_email)) ELSE NULL END;
    v_valid_phone := CASE WHEN public._is_valid_contact_phone(p_phone, v_effective_cc) THEN trim(p_phone) ELSE NULL END;
    v_valid_instagram := CASE WHEN public._is_valid_contact_instagram(p_instagram) THEN trim(p_instagram) ELSE NULL END;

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
    WHERE public._is_valid_contact_email(e.val);

    SELECT coalesce(jsonb_agg(DISTINCT p.val), '[]'::jsonb)
    INTO v_merged_phones
    FROM (
      SELECT jsonb_array_elements_text(coalesce(v_current_phones, '[]'::jsonb)) AS val
      UNION
      SELECT jsonb_array_elements_text(coalesce(p_phones, '[]'::jsonb)) AS val
    ) p
    WHERE public._is_valid_contact_phone(p.val, v_effective_cc);

    UPDATE public.businesses b
    SET
      last_verified_at = now(),
      verification_due_at = now() + interval '30 days',
      last_verification_kind = 'rediscovery',
      confidence = least(coalesce(b.confidence, 65) + 5, 100),
      niche = coalesce(b.niche, p_niche),
      country_code = coalesce(b.country_code, p_country_code),
      website = coalesce(b.website, p_website),
      email = CASE
        WHEN public._is_valid_contact_email(b.email) THEN b.email
        ELSE coalesce(v_valid_email, b.email)
      END,
      phone = CASE
        WHEN public._is_valid_contact_phone(b.phone, v_effective_cc) THEN b.phone
        ELSE coalesce(v_valid_phone, b.phone)
      END,
      instagram = CASE
        WHEN public._is_valid_contact_instagram(b.instagram) THEN b.instagram
        ELSE coalesce(v_valid_instagram, b.instagram)
      END,
      facebook = coalesce(b.facebook, p_facebook),
      linkedin = coalesce(p_linkedin, b.linkedin),
      emails = v_merged_emails,
      phones = v_merged_phones,
      reviews_count = CASE
        WHEN p_reviews_count IS NOT NULL AND p_reviews_count > 0 AND coalesce(b.reviews_count, 0) <= 0 THEN p_reviews_count
        WHEN p_reviews_count IS NOT NULL AND p_reviews_count > 0 AND b.reviews_count > 0 THEN greatest(b.reviews_count, p_reviews_count)
        ELSE b.reviews_count
      END,
      reviews_rating = coalesce(p_reviews_rating, b.reviews_rating),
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

  v_valid_email := CASE WHEN public._is_valid_contact_email(p_email) THEN lower(trim(p_email)) ELSE NULL END;
  v_valid_phone := CASE WHEN public._is_valid_contact_phone(p_phone, p_country_code) THEN trim(p_phone) ELSE NULL END;
  v_valid_instagram := CASE WHEN public._is_valid_contact_instagram(p_instagram) THEN trim(p_instagram) ELSE NULL END;

  INSERT INTO public.businesses (
    name, category, niche, query_used, region, country_code, address,
    website, email, phone, instagram, facebook, linkedin, emails, phones,
    field_provenance, website_is_weak, ssl_valid, load_time_ms, seo, blog,
    reviews_count, reviews_rating, has_photos, is_disqualified,
    last_verification_kind, signals, raw_data, fingerprints, place_id
  ) VALUES (
    coalesce(p_name, 'Unnamed Business'),
    p_category, p_niche, p_query_used, p_region, p_country_code, p_address,
    p_website, v_valid_email, v_valid_phone, v_valid_instagram, p_facebook, p_linkedin,
    coalesce(p_emails, '[]'::jsonb),
    coalesce(p_phones, '[]'::jsonb),
    coalesce(p_field_provenance, '{}'::jsonb),
    p_website_is_weak, p_ssl_valid, p_load_time_ms,
    coalesce(p_seo, '{}'::jsonb),
    coalesce(p_blog, '{}'::jsonb),
    p_reviews_count,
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
