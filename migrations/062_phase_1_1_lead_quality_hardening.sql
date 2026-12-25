-- =============================================================================
-- Migration 062: Phase 1.1 — Lead Quality Hardening (Contact Repair & Review Integrity)
-- =============================================================================
-- 1. Adds deterministic SQL contact validators:
--      - public._is_valid_contact_email(text)
--      - public._is_valid_contact_phone(text, text)
--      - public._is_valid_contact_instagram(text)
-- 2. Updates public.upsert_business_from_fingerprints:
--      - Preserves NULL as unknown review count (removes coalesce(..., 0) on INSERT).
--      - Refreshes existing NULL or <= 0 reviews_count when a positive count is observed,
--        while never overwriting a known positive count with NULL/0.
--      - Protects valid stored email/phone/instagram from invalid overwrites, and
--        repairs invalid stored email/phone/instagram when valid incoming data arrives.
-- 3. Updates 11-arg public.pool_lookup:
--      - Excludes NULL and <= 0 reviews_count rows when p_min_reviews IS NOT NULL
--        so p_limit is not wasted on unknown/zero-review businesses.
-- =============================================================================

CREATE OR REPLACE FUNCTION public._is_valid_contact_email(v text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  e text;
  at_pos integer;
  local_part text;
  domain_part text;
  labels text[];
  tld text;
BEGIN
  IF v IS NULL OR trim(v) = '' THEN
    RETURN false;
  END IF;
  e := lower(trim(v));
  IF e !~ '^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}$' THEN
    RETURN false;
  END IF;
  at_pos := position('@' IN e);
  local_part := substring(e FROM 1 FOR at_pos - 1);
  domain_part := substring(e FROM at_pos + 1);
  IF length(local_part) = 0 OR length(local_part) > 50 THEN
    RETURN false;
  END IF;
  IF local_part LIKE '.%' OR local_part LIKE '%.' OR position('..' IN local_part) > 0 THEN
    RETURN false;
  END IF;
  IF domain_part LIKE '.%' OR domain_part LIKE '%.' OR position('..' IN domain_part) > 0 THEN
    RETURN false;
  END IF;
  IF local_part = ANY (ARRAY[
    'test','example','someone','user','youremail','your-email','name',
    'firstname.lastname','email','placeholder','sample','yourname','username',
    'johnconner','john.conner','johnconnor','john.connor','sarahconnor','sarah.connor',
    'johndoe','john.doe','john_doe','janedoe','jane.doe','jane_doe','jdoe',
    'testuser','fake','asdf','qwerty','nobody','noone','anonymous',
    'for','var','let','const','while','switch','typeof','instanceof',
    'void','delete','throw','catch','finally','function'
  ]) THEN
    RETURN false;
  END IF;
  IF e ~ '^(noreply|no-reply|donotreply|do-not-reply|wordpress|example|sentry|mailer-daemon|privacy|legal|abuse|webmaster|postmaster|newsletter|unsubscribe|subscriptions|bounce|daemon|spam|phishing|security|test|demo|hostmaster)@'
     OR e LIKE 'admin@wordpress%' THEN
    RETURN false;
  END IF;
  IF domain_part ~ '(^|\.)(example\.com|example\.org|test\.com|domain\.com|email\.com|yourdomain\.com|placeholder\.com|sentry\.io|wixpress\.com|godaddy\.com|squarespace\.com|shopify\.com|wix\.com|sky\.net|mystore\.com|template\.gift|allsetnow\.com|gist-apps\.com|mailinator\.com|guerrillamail\.com|tempmail\.com|10minutemail\.com|yopmail\.com|sharklasers\.com|throwaway\.email|trashmail\.com|dispostable\.com|getnada\.com|maildrop\.cc)$' THEN
    RETURN false;
  END IF;
  labels := string_to_array(domain_part, '.');
  IF array_length(labels, 1) < 2 THEN
    RETURN false;
  END IF;
  tld := labels[array_length(labels, 1)];
  IF length(tld) < 2 OR length(tld) > 24 OR tld !~ '^[a-z]+$' THEN
    RETURN false;
  END IF;
  IF tld = ANY (ARRAY[
    'png','jpg','jpeg','gif','webp','svg','ico','bmp','tif','tiff','avif','heic',
    'css','js','mjs','map','json','xml','html','htm','php','asp','aspx',
    'woff','woff2','ttf','otf','eot','mp3','mp4','webm','mov','avi','wav',
    'pdf','zip','gz','tar','rar','txt','csv','doc','docx','xls','xlsx','ppt','pptx',
    'exe','dmg','apk','wasm','md','yml','yaml','ts','tsx','jsx','scss','less',
    'the','and','for','with','from','that','this','your','our','not','but','are','was',
    'were','been','have','has','had','will','would','can','could','should','into','over',
    'under','then','than','here','there','when','where','why','how','all','any','both',
    'each','few','more','most','other','some','such','only','own','same','too','very',
    'just','local','localhost','internal','invalid','lan','home','corp','intranet',
    'localdomain','arpa','example','test','null','undefined','none','true','false',
    'mailto','http','https','www',
    'come','comm','con','cmo','ocm','coom','ogr','orgg','nett','ney',
    'invald','locl','domian','gamil','gmial','yaho','hotmal','outlok',
    'removeattribute','setattribute','getattribute','addeventlistener',
    'queryselector','queryselectorall','getelementbyid','createelement',
    'appendchild','innerhtml','outerhtml','textcontent','classlist',
    'preventdefault','stoppropagation','tostring','valueof','hasownproperty',
    'foreach','indexof','substring','lowercase','uppercase','prototype',
    'constructor','length','function','object','string','number','boolean',
    'array','promise','async','await','return','import','export','default',
    'module','require','window','document','console','error','event',
    'target','currenttarget','clone','node','element','attribute'
  ]) THEN
    RETURN false;
  END IF;
  IF local_part ~ '^[0-9a-f]{24,}$' THEN
    RETURN false;
  END IF;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public._is_valid_contact_phone(v text, cc text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  s text;
  d text;
  cc_norm text;
  nat10 text;
BEGIN
  IF v IS NULL OR trim(v) = '' THEN
    RETURN false;
  END IF;
  s := trim(v);
  d := regexp_replace(s, '\D', '', 'g');
  IF length(d) < 7 OR length(d) > 15 THEN
    RETURN false;
  END IF;
  IF d ~ '^(\d)\1+$' THEN
    RETURN false;
  END IF;
  IF d = ANY (ARRAY['1234567890','0123456789','9876543210','123456789','1234567','5555555555']) THEN
    RETURN false;
  END IF;
  IF d ~ '(?:1234567890?|0123456789|9876543210?)$' THEN
    RETURN false;
  END IF;
  IF s NOT LIKE '+%' AND length(d) <= 9 AND d ~ '^(?:19|20)[0-9]{5,7}$' THEN
    RETURN false;
  END IF;
  cc_norm := upper(coalesce(trim(cc), ''));
  IF cc_norm IN ('US', 'CA') THEN
    IF length(d) = 10 THEN
      nat10 := d;
    ELSIF length(d) = 11 AND d LIKE '1%' THEN
      nat10 := substring(d FROM 2);
    ELSIF length(d) = 13 AND d LIKE '001%' THEN
      nat10 := substring(d FROM 4);
    ELSE
      RETURN false;
    END IF;
    IF substring(nat10 FROM 1 FOR 1) IN ('0', '1') OR substring(nat10 FROM 4 FOR 1) IN ('0', '1') THEN
      RETURN false;
    END IF;
    IF right(nat10, 7) = '5551234' THEN
      RETURN false;
    END IF;
  END IF;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public._is_valid_contact_instagram(v text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  s text;
  handle text;
BEGIN
  IF v IS NULL OR trim(v) = '' THEN
    RETURN false;
  END IF;
  s := trim(v);
  s := split_part(split_part(s, '?', 1), '#', 1);
  WHILE s ~* '^(?:https?://|//)?(?:www\.|m\.)?(?:instagram\.com|instagr\.am)/?' LOOP
    s := regexp_replace(s, '^(?:https?://|//)?(?:www\.|m\.)?(?:instagram\.com|instagr\.am)/?', '', 'i');
  END LOOP;
  IF s ~* '^(?:https?://|//)' THEN
    RETURN false;
  END IF;
  s := trim(BOTH '/' FROM trim(LEADING '@' FROM s));
  handle := lower(split_part(s, '/', 1));
  IF handle = '' OR handle ~ '^[0-9]+$' THEN
    RETURN false;
  END IF;
  IF handle !~ '^[a-z0-9_][a-z0-9_.]{1,29}$' THEN
    RETURN false;
  END IF;
  IF handle LIKE '%.' OR position('..' IN handle) > 0 THEN
    RETURN false;
  END IF;
  IF handle = ANY (ARRAY[
    'p','reel','reels','tv','explore','stories','accounts','about','directory',
    'legal','privacy','press','help','api','oauth','challenge','login','signup',
    'direct','instagram','sharer','embed','static','web','developer','developers',
    'nametag','oembed','emails','session','ajax','graphql','_u','location',
    'locations','share','intent','pages','page','blog','news','menu','order',
    'cart','checkout','events','contact','home','index','search','tag','tags',
    'category','categories','wp-content','assets','cdn-cgi',
    'wix','squarespace','shopify','wordpress','webflow','godaddy','canva',
    'weebly','linktree','toasttab','doordash','ubereats','grubhub','opentable',
    'yelp','facebook','twitter','youtube','tiktok','linkedin','pinterest',
    'google','apple','meta'
  ]) THEN
    RETURN false;
  END IF;
  IF handle ~* '\.(?:js|mjs|php|asp|aspx|html?|json|xml|css|png|jpe?g|gif|webp|svg|ico|txt|map|woff2?|ttf|com|net|org|io|co|la|nyc|cafe|coffee|us|uk|de|fr|ca|au|biz|info|xyz|app|dev|shop|store|online|site|me|tv|ai|agency|studio|club|bar|restaurant|pizza|bakery)$' THEN
    RETURN false;
  END IF;
  RETURN true;
END;
$$;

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
  v_place_matching_ids uuid[];
  v_fp_matching_ids uuid[];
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

  IF array_length(v_sorted_fingerprints, 1) > 0 THEN
    FOREACH v_fp IN ARRAY v_sorted_fingerprints LOOP
      PERFORM pg_advisory_xact_lock(424242, hashtext(v_fp));
    END LOOP;
  END IF;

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
      OR (b.reviews_count IS NOT NULL AND b.reviews_count >= p_min_reviews)
    )
  ORDER BY
    (CASE WHEN p_rank THEN coalesce(s.opportunity_score, -1) ELSE 0 END) DESC,
    b.first_discovered_at DESC
  LIMIT p_limit;
$$;
