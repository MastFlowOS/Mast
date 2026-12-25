-- =============================================================================
-- Migration 064: Lead Quality Overhaul — Contact Ownership, Phone Preservation
--                & Validator Parity (Local / Pending Release Authorization)
-- =============================================================================
-- 1. Updates public._is_valid_contact_email(text):
--      - Rejects pure-numeric local parts (e.g. 000@wakefern.com).
--      - Rejects malformed JSON Unicode escape prefixes (e.g. u003c...@...).
--      - Rejects non-IANA CSS/typography pseudo-TLDs (e.g. feels@home.bold).
--      - Rejects SaaS form-builder / widget vendor domains (e.g. powerfulform.com).
-- 2. Updates public._is_valid_contact_instagram(text):
--      - Restores parity with TS/Python v1.0.57 so legitimate regional/industry
--        dotted handles (.nyc, .la, .us, .coffee, .cafe, .co) are accepted while
--        file extensions and .com/.net/.org domains-as-handles remain rejected.
-- 3. Updates public.sync_business_enrichment_fingerprints(...):
--      - Preserves an existing valid Google Maps branch phone (v_current_phone)
--        instead of unconditionally overwriting it with a website-scraped phone
--        from a multi-location page or web agency footer.
--      - Validates incoming emails and phones via _is_valid_contact_email /
--        _is_valid_contact_phone / _is_valid_contact_instagram.
--      - Preserves valid stored email/instagram while still allowing newly
--        verified enrichment values to replace invalid/conflicting legacy ones
--        (e.g. feels@home.bold, @jordbans when flagged conflicting in provenance).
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
  IF local_part ~ '^[0-9]+$' OR local_part ~ '^u00[0-9a-f]{2}' OR local_part ~ '^[0-9a-f]{24,}$' THEN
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
  IF domain_part ~ '(^|\.)(example\.com|example\.org|test\.com|domain\.com|dominio\.com|ejemplo\.com|beispiel\.de|exemple\.fr|email\.com|yourdomain\.com|placeholder\.com|sentry\.io|wixpress\.com|godaddy\.com|squarespace\.com|shopify\.com|wix\.com|mailchimp\.com|klaviyo\.com|sendgrid\.net|constantcontact\.com|hubspot\.com|amazonaws\.com|cloudflare\.com|getsauce\.com|toasttab\.com|chownow\.com|olo\.com|getbento\.com|bentobox\.com|popmenu\.com|spoton\.com|clover\.com|squareup\.com|doordash\.com|ubereats\.com|grubhub\.com|postmates\.com|opentable\.com|resy\.com|yelp\.com|order\.online|slicelife\.com|menufy\.com|beyondmenu\.com|eatstreet\.com|owner\.com|spothopperapp\.com|spothopper\.com|schedulista\.com|qodeinteractive\.com|theme-fusion\.com|elegantthemes\.com|latofonts\.com|rfuenzalida\.com|micahrich\.com|fonts\.google\.com|typekit\.com|myfonts\.com|monotype\.com|fontshare\.com|fontawesome\.com|wordpress\.org|wordpress\.com|elementor\.com|wpengine\.com|webflow\.com|weebly\.com|jimdo\.com|duda\.co|dudamobile\.com|secureserver\.net|bluehost\.com|siteground\.com|dreamhost\.com|namecheap\.com|gstatic\.com|googleapis\.com|jquery\.com|getbootstrap\.com|github\.com|gitlab\.com|npmjs\.com|sky\.net|mystore\.com|template\.gift|allsetnow\.com|gist-apps\.com|powerfulform\.com|jotform\.com|typeform\.com|wufoo\.com|formspree\.io|cognitoforms\.com|123formbuilder\.com|paperform\.co|tally\.so|fillout\.com|elfsight\.com|powr\.io|privy\.com|judgeme\.com|yotpo\.com|okendo\.io|stamped\.io|loox\.io|gorgias\.com|zendesk\.com|freshdesk\.com|intercom\.io|drift\.com|crisp\.chat|tawk\.to|tidio\.co|livechatinc\.com|mailinator\.com|guerrillamail\.com|tempmail\.com|10minutemail\.com|yopmail\.com|sharklasers\.com|throwaway\.email|trashmail\.com|dispostable\.com|getnada\.com|maildrop\.cc)$' THEN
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
    'target','currenttarget','clone','node','element','attribute',
    'bold','italic','regular','semibold','extrabold','underline',
    'serif','sans','mono','inherit','initial','unset','important',
    'solid','dashed','dotted','inline','block','flex','grid',
    'static','fixed','relative','absolute','sticky','hidden',
    'visible','hover','focus','visited','disabled','checked',
    'selected','required','readonly'
  ]) THEN
    RETURN false;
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
  IF handle ~* '\.(?:js|mjs|php|asp|aspx|html?|json|xml|css|png|jpe?g|gif|webp|svg|ico|txt|map|woff2?|ttf|com|net|org|io|gov|edu|biz|info|xyz|app|dev|online|site|website)$' THEN
    RETURN false;
  END IF;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_business_enrichment_fingerprints(
  p_business_id uuid,
  p_email text default null,
  p_emails jsonb default '[]'::jsonb,
  p_phone text default null,
  p_phones jsonb default '[]'::jsonb,
  p_instagram text default null,
  p_facebook text default null,
  p_linkedin text default null,
  p_fingerprints text[] default '{}'::text[],
  p_field_provenance jsonb default null,
  p_signals jsonb default null,
  p_website_is_weak boolean default null,
  p_ssl_valid boolean default null,
  p_load_time_ms integer default null,
  p_seo jsonb default null,
  p_blog jsonb default null
)
RETURNS TABLE (
  business_id uuid,
  email text,
  emails jsonb,
  phone text,
  phones jsonb,
  instagram text,
  facebook text,
  linkedin text,
  fingerprints text[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_current_email text;
  v_current_phone text;
  v_current_instagram text;
  v_current_facebook text;
  v_current_linkedin text;
  v_current_emails jsonb;
  v_current_phones jsonb;
  v_current_fingerprints text[];
  v_current_signals jsonb;
  v_current_provenance jsonb;
  v_country_code text;

  v_next_email text;
  v_next_phone text;
  v_next_instagram text;
  v_next_facebook text;
  v_next_linkedin text;
  v_merged_emails jsonb;
  v_merged_phones jsonb;
  v_merged_fingerprints text[];

  v_valid_incoming_email text := null;
  v_valid_incoming_phone text := null;
  v_valid_incoming_instagram text := null;
  v_valid_incoming_facebook text := null;
  v_valid_incoming_linkedin text := null;
  v_raw_val text;
  v_clean_handle text;
  v_prev_ig_status text;
  v_incoming_ig_status text;
  v_incoming_ig_val text;
BEGIN
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'p_business_id is required' USING ERRCODE = '22023';
  END IF;

  SELECT
    b.email, b.phone, b.instagram, b.facebook, b.linkedin,
    b.emails, b.phones, b.fingerprints, b.signals, b.field_provenance, b.country_code
  INTO
    v_current_email, v_current_phone, v_current_instagram, v_current_facebook, v_current_linkedin,
    v_current_emails, v_current_phones, v_current_fingerprints, v_current_signals, v_current_provenance, v_country_code
  FROM public.businesses b
  WHERE b.id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'business_not_found: business with id % does not exist', p_business_id
      USING ERRCODE = 'P0002';
  END IF;

  IF public._is_valid_contact_email(p_email) THEN
    v_valid_incoming_email := lower(trim(p_email));
  END IF;

  IF public._is_valid_contact_phone(p_phone, v_country_code) THEN
    v_valid_incoming_phone := trim(p_phone);
  END IF;

  IF public._is_valid_contact_instagram(p_instagram) THEN
    v_raw_val := trim(p_instagram);
    v_raw_val := split_part(split_part(v_raw_val, '?', 1), '#', 1);
    IF v_raw_val ~* 'instagram\.com/' THEN
      v_clean_handle := substring(lower(v_raw_val) FROM 'instagram\.com/([^/?#]+)');
    ELSE
      v_clean_handle := lower(v_raw_val);
    END IF;
    v_clean_handle := trim(LEADING '@/' FROM trim(TRAILING '/' FROM v_clean_handle));
    v_valid_incoming_instagram := 'https://www.instagram.com/' || v_clean_handle || '/';
  END IF;

  IF p_facebook IS NOT NULL AND trim(p_facebook) <> '' THEN
    v_raw_val := trim(p_facebook);
    v_raw_val := split_part(split_part(v_raw_val, '?', 1), '#', 1);
    IF v_raw_val ~* 'facebook\.com/' THEN
      v_clean_handle := substring(lower(v_raw_val) FROM 'facebook\.com/([^/?#]+)');
    ELSE
      v_clean_handle := lower(v_raw_val);
    END IF;
    v_clean_handle := trim(TRAILING '/' FROM v_clean_handle);
    IF length(v_clean_handle) BETWEEN 1 AND 50
       AND v_clean_handle ~ '^[a-z0-9_.-]{1,50}$'
       AND v_clean_handle !~ '^(profile\.php|pages|groups|events|watch|share|sharer|dialog|plugins|help|policies|login)$'
    THEN
      v_valid_incoming_facebook := trim(p_facebook);
    END IF;
  END IF;

  IF p_linkedin IS NOT NULL AND trim(p_linkedin) <> '' THEN
    v_valid_incoming_linkedin := trim(p_linkedin);
  END IF;

  SELECT coalesce(jsonb_agg(DISTINCT e.val ORDER BY e.val), '[]'::jsonb)
  INTO v_merged_emails
  FROM (
    SELECT lower(trim(jsonb_array_elements_text(coalesce(v_current_emails, '[]'::jsonb)))) AS val
    UNION
    SELECT lower(trim(jsonb_array_elements_text(coalesce(p_emails, '[]'::jsonb)))) AS val
    UNION
    SELECT v_valid_incoming_email AS val
  ) e
  WHERE public._is_valid_contact_email(e.val);

  SELECT coalesce(jsonb_agg(deduped.val ORDER BY deduped.val), '[]'::jsonb)
  INTO v_merged_phones
  FROM (
    SELECT DISTINCT ON (
      CASE
        WHEN length(regexp_replace(p.val, '\D', '', 'g')) >= 10
        THEN right(regexp_replace(p.val, '\D', '', 'g'), 10)
        ELSE regexp_replace(p.val, '\D', '', 'g')
      END
    )
    trim(p.val) AS val
    FROM (
      SELECT jsonb_array_elements_text(coalesce(v_current_phones, '[]'::jsonb)) AS val
      UNION
      SELECT jsonb_array_elements_text(coalesce(p_phones, '[]'::jsonb)) AS val
      UNION
      SELECT v_valid_incoming_phone AS val
    ) p
    WHERE public._is_valid_contact_phone(p.val, v_country_code)
    ORDER BY
      CASE
        WHEN length(regexp_replace(p.val, '\D', '', 'g')) >= 10
        THEN right(regexp_replace(p.val, '\D', '', 'g'), 10)
        ELSE regexp_replace(p.val, '\D', '', 'g')
      END,
      CASE WHEN p.val ~ '[\s().\-+]' THEN 0 ELSE 1 END,
      p.val
  ) deduped;

  -- Email: incoming verified enrichment repairs invalid/missing stored email or updates primary
  v_next_email := coalesce(
    v_valid_incoming_email,
    CASE WHEN public._is_valid_contact_email(v_current_email) THEN v_current_email ELSE NULL END,
    v_merged_emails->>0,
    v_current_email
  );

  -- Phone: PRESERVE an existing valid Google Maps branch phone over website phones.
  -- Only fill/replace when the stored phone is missing or invalid.
  v_next_phone := CASE
    WHEN public._is_valid_contact_phone(v_current_phone, v_country_code) THEN v_current_phone
    ELSE coalesce(v_valid_incoming_phone, v_merged_phones->>0, v_current_phone)
  END;

  -- Instagram: preserve a previously verified stored handle; allow a newly
  -- verified incoming handle to repair invalid, conflicting, or unverified legacy
  -- stored handles (such as legacy rows with empty field_provenance) on pass #1.
  v_prev_ig_status := coalesce(v_current_provenance->'instagram'->>'status', '');
  v_incoming_ig_status := coalesce(p_field_provenance->'instagram'->>'status', '');
  v_incoming_ig_val := lower(trim(coalesce(p_field_provenance->'instagram'->>'value', '')));
  IF public._is_valid_contact_instagram(v_current_instagram)
     AND (
       v_prev_ig_status = 'verified'
       OR (
         v_prev_ig_status NOT IN ('conflicting', 'invalid')
         AND NOT (
           v_valid_incoming_instagram IS NOT NULL
           AND v_incoming_ig_status IN ('verified', 'partially_verified')
           AND v_incoming_ig_val = lower(v_valid_incoming_instagram)
         )
       )
     )
  THEN
    v_next_instagram := v_current_instagram;
  ELSE
    v_next_instagram := coalesce(v_valid_incoming_instagram, v_current_instagram);
  END IF;

  v_next_facebook := coalesce(v_valid_incoming_facebook, v_current_facebook);
  v_next_linkedin := coalesce(v_valid_incoming_linkedin, v_current_linkedin);

  SELECT coalesce(array_agg(DISTINCT trim(f) ORDER BY trim(f)), '{}'::text[])
  INTO v_merged_fingerprints
  FROM (
    SELECT trim(f) AS f
    FROM unnest(coalesce(v_current_fingerprints, '{}'::text[])) f
    WHERE f IS NOT NULL AND length(trim(f)) > 0
    UNION
    SELECT lower(trim(f)) AS f
    FROM unnest(coalesce(p_fingerprints, '{}'::text[])) f
    WHERE f IS NOT NULL
      AND length(trim(f)) > 0
      AND (
        (lower(trim(f)) LIKE 'email:%' AND public._is_valid_contact_email(substring(lower(trim(f)) FROM 7)))
        OR (lower(trim(f)) ~ '^tel:[0-9]{7,10}$' AND lower(trim(f)) !~ '^tel:([0-9])\1{6,9}$')
        OR (lower(trim(f)) LIKE 'ig:%' AND public._is_valid_contact_instagram(substring(lower(trim(f)) FROM 4)))
        OR (
          lower(trim(f)) ~ '^fb:[a-z0-9_.-]{1,50}$'
          AND lower(trim(f)) !~ '^fb:(profile\.php|pages|groups|events|watch|share|sharer|dialog|plugins|help|policies|login)$'
        )
      )
      AND NOT lower(trim(f)) LIKE 'li:%'
      AND NOT lower(trim(f)) LIKE 'linkedin:%'
  ) s
  WHERE s.f IS NOT NULL AND length(s.f) > 0;

  UPDATE public.businesses b
  SET
    email = v_next_email,
    emails = v_merged_emails,
    phone = v_next_phone,
    phones = v_merged_phones,
    instagram = v_next_instagram,
    facebook = v_next_facebook,
    linkedin = v_next_linkedin,
    fingerprints = v_merged_fingerprints,
    signals = coalesce(p_signals, b.signals),
    field_provenance = CASE
      WHEN p_field_provenance IS NOT NULL THEN coalesce(b.field_provenance, '{}'::jsonb) || p_field_provenance
      ELSE b.field_provenance
    END,
    website_is_weak = coalesce(p_website_is_weak, b.website_is_weak),
    ssl_valid = coalesce(p_ssl_valid, b.ssl_valid),
    load_time_ms = coalesce(p_load_time_ms, b.load_time_ms),
    seo = coalesce(p_seo, b.seo),
    blog = coalesce(p_blog, b.blog),
    last_verified_at = now(),
    updated_at = now()
  WHERE b.id = p_business_id;

  RETURN QUERY
  SELECT
    b.id,
    b.email,
    b.emails,
    b.phone,
    b.phones,
    b.instagram,
    b.facebook,
    b.linkedin,
    b.fingerprints
  FROM public.businesses b
  WHERE b.id = p_business_id;
END;
$$;

ALTER FUNCTION public.sync_business_enrichment_fingerprints(
  uuid, text, jsonb, text, jsonb, text, text, text, text[], jsonb, jsonb, boolean, boolean, integer, jsonb, jsonb
) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.sync_business_enrichment_fingerprints(
  uuid, text, jsonb, text, jsonb, text, text, text, text[], jsonb, jsonb, boolean, boolean, integer, jsonb, jsonb
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.sync_business_enrichment_fingerprints(
  uuid, text, jsonb, text, jsonb, text, text, text, text[], jsonb, jsonb, boolean, boolean, integer, jsonb, jsonb
) TO service_role, postgres;
