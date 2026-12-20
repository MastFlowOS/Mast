-- =============================================================================
-- Migration 059: Opportunity Intelligence Engine (Council of Critics)
-- =============================================================================
-- Safe, idempotent schema additions for:
--   1. Baseline explanation persistence on `business_opportunity_scores`
--   2. Denormalized authoritative score/audit read fields on `leads`
--   3. Structured freelancer service profiles (`user_service_profiles`)
--   4. Shared business evidence snapshots (`business_evidence_snapshots`)
--   5. Versioned Council audit records (`opportunity_audits`) keyed by
--      (business_id, service_profile_hash, rubric_version) so multiple
--      freelancers receive independent, non-overwriting assessments.
-- =============================================================================

-- 1. Persist deterministic baseline explanations alongside baseline scores
ALTER TABLE public.business_opportunity_scores
  ADD COLUMN IF NOT EXISTS explanation_summary TEXT,
  ADD COLUMN IF NOT EXISTS explanation_reasons JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. Denormalized authoritative read fields on `leads` (for fast CRM & CSV export)
ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS opportunity_reason TEXT,
  ADD COLUMN IF NOT EXISTS opportunity_audit_status TEXT,
  ADD COLUMN IF NOT EXISTS opportunity_score_source TEXT,
  ADD COLUMN IF NOT EXISTS opportunity_audit_id UUID,
  ADD COLUMN IF NOT EXISTS service_profile_hash TEXT,
  ADD COLUMN IF NOT EXISTS recommended_services JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_leads_business_score_source
  ON public.leads (business_id, opportunity_score_source);

-- 3. Structured Freelancer Service Profiles
CREATE TABLE IF NOT EXISTS public.user_service_profiles (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  profession_slug TEXT NOT NULL REFERENCES public.professions(slug),
  services JSONB NOT NULL DEFAULT '[]'::jsonb,
  specializations JSONB NOT NULL DEFAULT '[]'::jsonb,
  custom_description TEXT,
  profile_version INTEGER NOT NULL DEFAULT 1,
  service_profile_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_service_profiles_hash
  ON public.user_service_profiles (service_profile_hash);

ALTER TABLE public.user_service_profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_service_profiles_owner_select ON public.user_service_profiles;
CREATE POLICY user_service_profiles_owner_select
  ON public.user_service_profiles
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS user_service_profiles_owner_upsert ON public.user_service_profiles;
CREATE POLICY user_service_profiles_owner_upsert
  ON public.user_service_profiles
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE ON public.user_service_profiles TO authenticated;
GRANT ALL ON public.user_service_profiles TO service_role;

-- 4. Shared Business Evidence Snapshots (website-level cache independent of freelancer profile)
CREATE TABLE IF NOT EXISTS public.business_evidence_snapshots (
  business_id UUID PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  evidence_hash TEXT NOT NULL,
  website_access TEXT NOT NULL DEFAULT 'unknown',
  instagram_access TEXT NOT NULL DEFAULT 'unknown',
  snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  collected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '14 days'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_business_evidence_expires
  ON public.business_evidence_snapshots (expires_at);

ALTER TABLE public.business_evidence_snapshots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS business_evidence_snapshots_lead_owner_select ON public.business_evidence_snapshots;
CREATE POLICY business_evidence_snapshots_lead_owner_select
  ON public.business_evidence_snapshots
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.leads l
      WHERE l.business_id = business_evidence_snapshots.business_id
        AND l.user_id = auth.uid()
    )
  );

GRANT SELECT ON public.business_evidence_snapshots TO authenticated;
GRANT ALL ON public.business_evidence_snapshots TO service_role;

-- 5. Versioned Opportunity Audits (Council of Critics results & durable job state)
CREATE TABLE IF NOT EXISTS public.opportunity_audits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  profession_slug TEXT NOT NULL REFERENCES public.professions(slug),
  service_profile_hash TEXT NOT NULL,
  rubric_version TEXT NOT NULL DEFAULT 'council_rubric_v1',
  audit_version TEXT NOT NULL DEFAULT 'council_engine_v1',
  evidence_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'analyzing', 'scored', 'no_opportunity', 'insufficient_evidence', 'failed')),
  opportunity_score NUMERIC(5,2),
  score_breakdown JSONB,
  opportunity_type_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
  opportunity_reason TEXT,
  recommended_services JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence NUMERIC(4,3),
  findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  rejected_findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  contradictions JSONB NOT NULL DEFAULT '[]'::jsonb,
  critics_run JSONB NOT NULL DEFAULT '[]'::jsonb,
  failure_reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_heartbeat_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  audited_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_opportunity_audits_biz_profile_rubric
    UNIQUE (business_id, service_profile_hash, rubric_version)
);

CREATE INDEX IF NOT EXISTS idx_opportunity_audits_status_heartbeat
  ON public.opportunity_audits (status, last_heartbeat_at)
  WHERE status IN ('pending', 'analyzing');

CREATE INDEX IF NOT EXISTS idx_opportunity_audits_business
  ON public.opportunity_audits (business_id, service_profile_hash);

ALTER TABLE public.opportunity_audits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS opportunity_audits_lead_owner_select ON public.opportunity_audits;
CREATE POLICY opportunity_audits_lead_owner_select
  ON public.opportunity_audits
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.leads l
      WHERE l.business_id = opportunity_audits.business_id
        AND l.user_id = auth.uid()
    )
  );

GRANT SELECT ON public.opportunity_audits TO authenticated;
GRANT ALL ON public.opportunity_audits TO service_role;
