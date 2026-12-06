-- =============================================================================
-- Migration 057: Nested Business Owner Profile Enrichment
-- =============================================================================
-- Stores discovered owner/decision-maker details directly inside each business
-- and lead record (nested JSONB `owner_profile`) rather than in a separate
-- disconnected table, keeping every owner 1-to-1 with their business.
--
-- Columns added to `public.businesses` (shared 30-day pool cache) and
-- `public.leads` (user's CRM record):
--   - owner_profile     jsonb        (nested owner identity + direct channels)
--   - owner_enriched_at timestamptz  (timestamp of last owner scrape, for TTL)
--
-- Safe to re-run (idempotent).
-- =============================================================================

-- ─── 1. Add nested owner_profile to public.businesses (shared cache) ──────────

ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS owner_profile jsonb;

ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS owner_enriched_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_businesses_owner_enriched_at
  ON public.businesses (owner_enriched_at)
  WHERE owner_enriched_at IS NOT NULL;

COMMENT ON COLUMN public.businesses.owner_profile IS
  'Nested JSONB object containing discovered business owner/founder identity, direct channels (email, phone, instagram, linkedin), verification status, sources, and confidence.';

COMMENT ON COLUMN public.businesses.owner_enriched_at IS
  'Timestamp of the most recent on-demand owner scrape for this business (used for 30-day cache TTL).';

-- Extend Migration 043 column-level SELECT grant on public.businesses
GRANT SELECT (owner_profile, owner_enriched_at)
  ON TABLE public.businesses
  TO authenticated;

-- ─── 2. Add nested owner_profile to public.leads (user CRM record) ────────────

ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS owner_profile jsonb;

ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS owner_enriched_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_leads_owner_name
  ON public.leads ((owner_profile->>'name'))
  WHERE owner_profile IS NOT NULL;

COMMENT ON COLUMN public.leads.owner_profile IS
  'Nested JSONB object storing the business owner profile directly inside the lead record.';

COMMENT ON COLUMN public.leads.owner_enriched_at IS
  'Timestamp when owner_profile was last enriched or synced for this lead.';
