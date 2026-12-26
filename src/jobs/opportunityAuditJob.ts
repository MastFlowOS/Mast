/**
 * src/jobs/opportunityAuditJob.ts
 *
 * Phase 9 — Asynchronous, Isolated Opportunity Intelligence (Council of Critics)
 * Job Scheduler & Executor.
 *
 * NON-NEGOTIABLE ARCHITECTURAL GUARANTEE:
 *   - NEVER imported or called by discover.ts, candidatePipeline.ts,
 *     discoveryPlanJob.ts, desktop.ts, or deliverLead.ts.
 *   - Scheduled ONLY from the background `scoreBusiness()` worker (or on-demand
 *     from an explicit user-triggered audit endpoint / profile change).
 *   - Adds strictly 0 ms to the synchronous discovery path.
 *   - Uses its own dedicated queue (`opportunity.audit`), its own concurrency
 *     budget (`OPPORTUNITY_AUDIT_CONCURRENCY`), its own AI semaphore
 *     (`OPPORTUNITY_AUDIT_AI_CONCURRENCY`), and NEVER touches browserSlotPool,
 *     resourceWorkerSlotPool, or trySharedPidAdmission.
 */

import { env } from "../config/env.js";
import { SKIPPED_NO_PROFILE_AUDIT_STATUS } from "../lib/businessTaskRecovery.js";
import { getBoss, QUEUES } from "../lib/queue.js";
import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { inspectWebsiteSnapshot, type WebsiteSnapshot } from "../lib/leadInvestigate.js";
import { aiEnabled, generateJSON } from "../lib/ai.js";
import {
  buildEvidenceBundle,
  isEvidenceSnapshotReusable,
  MAX_EVIDENCE_FRESHNESS_MS,
  type HttpWebsiteSnapshotInput,
} from "../opportunityIntelligence/evidenceCollector.js";
import {
  buildFreelancerServiceProfile,
  interpretFreelancerProfile,
  parseFreelancerServiceProfile,
  resolveEffectiveServiceProfile,
} from "../opportunityIntelligence/serviceCatalog.js";
import { runCouncilAudit, type OptionalAiCriticRunner } from "../opportunityIntelligence/runner.js";
import {
  OPPORTUNITY_RUBRIC_VERSION,
  type CriticFinding,
  type CriticResult,
  type EvidenceBundle,
  type FreelancerServiceProfile,
  type OpportunityAuditResult,
} from "../opportunityIntelligence/types.js";

const AUDIT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const EVIDENCE_TTL_MS = MAX_EVIDENCE_FRESHNESS_MS; // 24 hours max freshness policy
const STALE_AUDIT_HEARTBEAT_MS = 5 * 60 * 1000; // 5 minutes
const HEARTBEAT_INTERVAL_MS = 15_000;
/** Matches pg-boss retryLimit: 2 (1 initial attempt + 2 retries = 3 total attempts). */
export const MAX_AUDIT_ATTEMPTS = 3;

function isTerminalAuditError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Business not found for opportunity audit/i.test(msg);
}

const DEEP_LOCATION_PATH_RE =
  /^\/(?:locations?|pages|store-locations?|stores?|branches?)\/[^/]+/i;
const NAV_CHROME_ONLY_CTA_RE =
  /^(?:open\s+menu\s+close\s+menu|open\s+menu|close\s+menu|toggle\s+menu|toggle\s+navigation|menu\s+toggle|open\s+navigation|close\s+navigation|view\s+fullsize|view\s+full\s+size|skip\s+to\s+content|get|back\s+to\s+top|read\s+more|learn\s+more|view\s+all)$/i;

/**
 * Extracts the root origin (e.g. `https://presscoffee.com`) ONLY when the
 * supplied URL is a deep location/store subpage (`/location/...`, `/locations/...`,
 * `/pages/...`, `/store-location/...`). Returns null for root URLs or non-location paths.
 *
 * Used EXCLUSIVELY inside the standalone asynchronous audit worker (`collectOrLoadSharedEvidence`).
 */
export function extractDeepLocationRootOrigin(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!DEEP_LOCATION_PATH_RE.test(parsed.pathname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Mirrors evidenceCollector's inspectability gate to determine whether a deep
 * location snapshot returned empty/blocked/JS-shell/uninspectable HTML.
 */
export function isWebsiteSnapshotUninspectable(snap: WebsiteSnapshot | null | undefined): boolean {
  if (!snap) return true;
  if (snap.wafBlocked === true || snap.isJsShell === true) return true;
  if (snap.reachable === false || Boolean(snap.error)) return true;
  if (typeof snap.statusCode === "number" && (snap.statusCode < 200 || snap.statusCode >= 400)) {
    return true;
  }
  const hasRawCounts =
    snap.checked === true ||
    typeof snap.imageCount === "number" ||
    typeof snap.htmlTextLength === "number";
  if (!hasRawCounts) return false;

  const rawCtas = Array.isArray(snap.ctaLabels) ? snap.ctaLabels : [];
  const meaningfulCtas = rawCtas
    .map((c) => (typeof c === "string" ? c.trim() : ""))
    .filter((c) => c.length > 0 && !NAV_CHROME_ONLY_CTA_RE.test(c));
  const hasHero = typeof snap.heroHeadline === "string" && snap.heroHeadline.trim().length > 0;
  const subCount = Array.isArray(snap.subHeadlines) ? snap.subHeadlines.length : 0;
  const imgCount = typeof snap.imageCount === "number" ? snap.imageCount : null;
  const textLen = typeof snap.htmlTextLength === "number" ? snap.htmlTextLength : null;
  const hasForms = snap.hasContactForm === true || snap.hasContactLink === true;
  const hasCommerceOrBooking =
    (Array.isArray(snap.ecommerceTools) && snap.ecommerceTools.length > 0) ||
    (Array.isArray(snap.bookingTools) && snap.bookingTools.length > 0);
  const hasBrokenOrNoViewport =
    (Array.isArray(snap.brokenLinks) && snap.brokenLinks.length > 0) ||
    snap.hasMobileViewport === false;

  const emptyShell =
    (imgCount === null || imgCount === 0) &&
    meaningfulCtas.length === 0 &&
    !hasHero &&
    subCount === 0 &&
    !hasForms &&
    !hasCommerceOrBooking &&
    !hasBrokenOrNoViewport &&
    (textLen === null || textLen < 150 || imgCount === 0);

  const navChromeOnly =
    rawCtas.length > 0 &&
    meaningfulCtas.length === 0 &&
    !hasHero &&
    subCount === 0 &&
    !hasForms &&
    !hasCommerceOrBooking &&
    !hasBrokenOrNoViewport;

  return emptyShell || navChromeOnly;
}

export interface OpportunityAuditPayload {
  auditId: string;
  businessId: string;
  serviceProfileHash: string;
  profile: FreelancerServiceProfile;
  forceRefresh?: boolean;
}

/**
 * Simple in-process bounded semaphore for AI critic calls so even if
 * OPPORTUNITY_AUDIT_CONCURRENCY > OPPORTUNITY_AUDIT_AI_CONCURRENCY, LLM
 * concurrency stays strictly bounded without ever touching discovery pools.
 */
class BoundedSemaphore {
  private active = 0;
  private queue: Array<() => void> = [];
  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const aiCriticSemaphore = new BoundedSemaphore(env.OPPORTUNITY_AUDIT_AI_CONCURRENCY);

/**
 * Dependency container for clean unit testing without live Supabase or pg-boss.
 */
export const opportunityAuditDeps = {
  db: supabaseAdmin as any,
  getBoss,
  inspectWebsiteSnapshot,
  isEnabled: () => env.ENABLE_OPPORTUNITY_INTELLIGENCE,
  useAi: () => env.OPPORTUNITY_AUDIT_USE_AI && aiEnabled(),
  timeoutMs: () => env.OPPORTUNITY_AUDIT_TIMEOUT_MS,
};

/**
 * Resolves the active FreelancerServiceProfile for a given userId, checking
 * `user_service_profiles` first, then `profiles.settings`, with legacy fallback
 * to `fallbackProfessionSlug`.
 */
export async function loadUserServiceProfile(
  userId: string,
  fallbackProfessionSlug?: string | null,
  db: any = opportunityAuditDeps.db,
): Promise<FreelancerServiceProfile | null> {
  // 1. Check dedicated user_service_profiles table if available
  const uspRes = await db
    .from("user_service_profiles")
    .select("profession_slug, services, specializations, custom_description, profile_version")
    .eq("user_id", userId)
    .maybeSingle();

  if (!uspRes.error && uspRes.data?.profession_slug) {
    return buildFreelancerServiceProfile({
      professionSlug: uspRes.data.profession_slug,
      services: Array.isArray(uspRes.data.services) ? uspRes.data.services : [],
      specializations: Array.isArray(uspRes.data.specializations) ? uspRes.data.specializations : [],
      customDescription: uspRes.data.custom_description ?? null,
      profileVersion: uspRes.data.profile_version ?? 1,
    });
  }

  // 2. Fall back to profiles.settings JSONB (and team workspace owner resolution)
  const { data: profileRow } = await db
    .from("profiles")
    .select("settings")
    .eq("id", userId)
    .maybeSingle();

  const parsed = parseFreelancerServiceProfile(
    profileRow?.settings as Record<string, unknown> | null,
    fallbackProfessionSlug,
  );
  return resolveEffectiveServiceProfile({
    workspaceOwnerProfile: parsed,
    leadProfessionSlug: fallbackProfessionSlug,
  });
}

/**
 * Schedules deduplicated asynchronous Council audits for every distinct active
 * freelancer service profile attached to leads for `businessId`.
 *
 * Called ONLY from the background `scoreBusiness()` job after baseline scoring
 * finishes. Completely non-fatal if Opportunity Intelligence is disabled or if
 * pg-boss / migration 059 is unavailable.
 */
export async function enqueueOpportunityAuditForBusiness(
  businessId: string,
  deps = opportunityAuditDeps,
): Promise<{ scheduled: number; reused: number; skippedReason?: string }> {
  if (!deps.isEnabled()) {
    return { scheduled: 0, reused: 0, skippedReason: "feature_disabled" };
  }

  try {
    const { data: leads, error: leadsError } = await deps.db
      .from("leads")
      .select("id, user_id, profession_slug")
      .eq("business_id", businessId);

    if (leadsError || !Array.isArray(leads) || leads.length === 0) {
      return { scheduled: 0, reused: 0, skippedReason: "no_leads" };
    }

    // Group distinct user profiles (multiple freelancers can have different
    // profiles for the SAME business — each gets its own audit keyed by
    // (business_id, service_profile_hash, rubric_version)).
    const profilesByHash = new Map<string, FreelancerServiceProfile>();
    const leadIdsByHash = new Map<string, number[]>();
    const ineligibleLeadIds: number[] = [];

    for (const lead of leads as Array<{ id: number; user_id: string | null; profession_slug: string | null }>) {
      if (!lead.user_id) {
        ineligibleLeadIds.push(lead.id);
        continue;
      }
      const profile = await loadUserServiceProfile(lead.user_id, lead.profession_slug, deps.db);
      if (!profile) {
        ineligibleLeadIds.push(lead.id);
        continue;
      }
      profilesByHash.set(profile.serviceProfileHash, profile);
      const list = leadIdsByHash.get(profile.serviceProfileHash) ?? [];
      list.push(lead.id);
      leadIdsByHash.set(profile.serviceProfileHash, list);
    }

    // Gate 4: Explicitly stamp terminal status on leads that cannot be audited
    // (no user_id or no resolvable freelancer service profile) so they do not
    // remain permanently NULL and pollute post-delivery reconciliation scans.
    if (ineligibleLeadIds.length > 0) {
      await deps.db
        .from("leads")
        .update({ opportunity_audit_status: SKIPPED_NO_PROFILE_AUDIT_STATUS })
        .in("id", ineligibleLeadIds)
        .is("opportunity_audit_status", null);
    }

    let scheduled = 0;
    let reused = 0;

    for (const [profileHash, profile] of profilesByHash) {
      const outcome = await scheduleSingleAudit({
        businessId,
        profile,
        leadIdsToBackfill: leadIdsByHash.get(profileHash) ?? [],
        deps,
      });
      if (outcome === "scheduled") scheduled += 1;
      else if (outcome === "reused") reused += 1;
    }

    return { scheduled, reused };
  } catch (err) {
    console.warn(`[opportunityAudit] non-fatal schedule error for businessId=${businessId}:`, err);
    return { scheduled: 0, reused: 0, skippedReason: "error" };
  }
}

export async function scheduleSingleAudit(params: {
  businessId: string;
  profile: FreelancerServiceProfile;
  leadIdsToBackfill?: number[];
  forceRefresh?: boolean;
  deps?: typeof opportunityAuditDeps;
}): Promise<"scheduled" | "reused" | "skipped"> {
  const deps = params.deps ?? opportunityAuditDeps;
  if (!deps.isEnabled()) return "skipped";

  const { businessId, profile, forceRefresh = false } = params;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  // Check existing durable audit record for (business_id, service_profile_hash, rubric_version)
  const existingRes = await deps.db
    .from("opportunity_audits")
    .select(
      "id, status, opportunity_score, opportunity_reason, recommended_services, last_heartbeat_at, expires_at",
    )
    .eq("business_id", businessId)
    .eq("service_profile_hash", profile.serviceProfileHash)
    .eq("rubric_version", OPPORTUNITY_RUBRIC_VERSION)
    .maybeSingle();

  // If table doesn't exist yet (migration 059 not applied), degrade cleanly
  if (existingRes.error) {
    const msg = String(existingRes.error?.message ?? "");
    if (msg.includes("opportunity_audits")) return "skipped";
    throw existingRes.error;
  }

  const existing = existingRes.data;
  let auditId: string;

  if (existing) {
    const isFreshCompleted =
      !forceRefresh &&
      (existing.status === "scored" ||
        existing.status === "no_opportunity" ||
        existing.status === "insufficient_evidence") &&
      existing.expires_at &&
      new Date(existing.expires_at).getTime() > now;

    if (isFreshCompleted) {
      // Cache hit! Immediately copy persisted audit result onto matching leads
      // without re-enqueuing or re-running critics.
      if (params.leadIdsToBackfill && params.leadIdsToBackfill.length > 0) {
        await backfillLeadRowsFromAudit(
          params.leadIdsToBackfill,
          {
            auditId: existing.id,
            status: existing.status,
            opportunityScore: existing.opportunity_score,
            opportunityReason: existing.opportunity_reason,
            recommendedServices: Array.isArray(existing.recommended_services)
              ? existing.recommended_services
              : [],
            serviceProfileHash: profile.serviceProfileHash,
          },
          deps.db,
        );
      }
      return "reused";
    }

    const isFreshInFlight =
      !forceRefresh &&
      (existing.status === "pending" ||
        (existing.status === "analyzing" &&
          existing.last_heartbeat_at &&
          now - new Date(existing.last_heartbeat_at).getTime() < STALE_AUDIT_HEARTBEAT_MS));

    if (isFreshInFlight) {
      // Attach in-flight audit metadata onto newly delivered leads whose status
      // is still NULL so they are not left permanently NULL while the audit runs.
      if (params.leadIdsToBackfill && params.leadIdsToBackfill.length > 0) {
        await deps.db
          .from("leads")
          .update({
            opportunity_audit_status: existing.status,
            opportunity_audit_id: existing.id,
            service_profile_hash: profile.serviceProfileHash,
          })
          .in("id", params.leadIdsToBackfill)
          .is("opportunity_audit_status", null);
      }
      return "skipped"; // Duplicate audit prevention
    }

    // Reopen stale/expired/failed audit record atomically
    auditId = existing.id;
    await deps.db
      .from("opportunity_audits")
      .update({
        status: "pending",
        failure_reason: null,
        last_heartbeat_at: null,
        updated_at: nowIso,
      })
      .eq("id", auditId);
  } else {
    const insertRes = await deps.db
      .from("opportunity_audits")
      .insert({
        business_id: businessId,
        profession_slug: profile.professionSlug,
        service_profile_hash: profile.serviceProfileHash,
        rubric_version: OPPORTUNITY_RUBRIC_VERSION,
        status: "pending",
        updated_at: nowIso,
      })
      .select("id")
      .single();

    if (insertRes.error) {
      // Concurrent insert race on UNIQUE (business_id, service_profile_hash, rubric_version)
      if (String(insertRes.error?.code) === "23505") {
        return "skipped";
      }
      throw insertRes.error;
    }
    auditId = insertRes.data.id;
  }

  // Mark matching leads as pending only if they don't already have a council score
  if (params.leadIdsToBackfill && params.leadIdsToBackfill.length > 0) {
    await deps.db
      .from("leads")
      .update({
        opportunity_audit_status: "pending",
        opportunity_audit_id: auditId,
        service_profile_hash: profile.serviceProfileHash,
      })
      .in("id", params.leadIdsToBackfill)
      .is("opportunity_audit_status", null);
  }

  // Publish to dedicated pg-boss queue (fail-open: durable row stays 'pending' if pg-boss is down)
  try {
    const boss = await deps.getBoss();
    await boss.send(
      QUEUES.opportunityAudit,
      {
        auditId,
        businessId,
        serviceProfileHash: profile.serviceProfileHash,
        profile,
        forceRefresh,
      } satisfies OpportunityAuditPayload,
      { retryLimit: 2, retryBackoff: true },
    );
  } catch (queueErr) {
    console.warn(`[opportunityAudit] pg-boss send failed for auditId=${auditId}; row kept pending:`, queueErr);
    return "skipped";
  }

  return "scheduled";
}

async function backfillLeadRowsFromAudit(
  leadIds: number[],
  audit: {
    auditId: string;
    status: string;
    opportunityScore: number | null;
    opportunityReason: string | null;
    recommendedServices: string[];
    serviceProfileHash: string;
  },
  db: any,
): Promise<void> {
  if (leadIds.length === 0) return;

  const updatePayload: Record<string, unknown> = {
    opportunity_audit_id: audit.auditId,
    opportunity_audit_status: audit.status,
    opportunity_score_source: "council_v1",
    service_profile_hash: audit.serviceProfileHash,
    opportunity_reason: audit.opportunityReason,
    recommended_services: audit.recommendedServices,
    // For insufficient_evidence / failed, explicitly clear numeric score so UI/CSV never show a fake number
    opportunity_score:
      audit.status === "scored" || audit.status === "no_opportunity"
        ? audit.opportunityScore
        : null,
  };

  await db.from("leads").update(updatePayload).in("id", leadIds);
}

/**
 * Optional bounded AI critic pass (runs ONLY when OPPORTUNITY_AUDIT_USE_AI=true).
 * Output is strictly validated and passed through the deterministic Adjudicator:
 * any finding lacking valid evidenceRefs or matching no declared service is dropped.
 */
function buildBoundedAiCriticRunner(signal: AbortSignal): OptionalAiCriticRunner {
  return async ({ evidence, profile, deterministicFindings }) => {
    if (signal.aborted) return [];
    const interpreted = interpretFreelancerProfile(profile);
    const allowedEvidenceIds = Object.keys(evidence.byId);
    const allowedProblemKeys = Object.keys(interpreted.solvableProblemMap);
    if (allowedEvidenceIds.length === 0 || allowedProblemKeys.length === 0) return [];

    return aiCriticSemaphore.run(async () => {
      if (signal.aborted) return [];
      const systemPrompt =
        "You are a conservative Opportunity Intelligence specialist critic. " +
        "Identify ONLY additional evidence-backed business opportunities NOT already listed. " +
        "Every finding MUST cite exact IDs from allowedEvidenceIds and use a problemKey from allowedProblemKeys. " +
        "NEVER invent missing data as a weakness. NEVER output numeric final opportunity scores. " +
        'Return JSON: { "findings": [{ "criticDomain": string, "opportunityType": "visible_deficiency"|"growth_opportunity"|"operational_opportunity", "problemKey": string, "claim": string, "evidenceRefs": string[], "status": "observed"|"inferred", "severity": number, "confidence": number, "businessImpact": number, "recommendedSolution": string }] }';

      const userPrompt = JSON.stringify({
        business: {
          name: evidence.facts.name,
          category: evidence.facts.category,
          websiteAccess: evidence.websiteAccess,
          instagramAccess: evidence.instagramAccess,
        },
        freelancer: {
          professionSlug: profile.professionSlug,
          services: profile.services,
          specializations: profile.specializations,
          customDescription: profile.customDescription,
        },
        allowedEvidenceIds,
        evidenceItems: evidence.items.map((i) => ({ id: i.id, source: i.source, summary: i.summary })),
        allowedProblemKeys,
        alreadyFoundProblemKeys: deterministicFindings.map((f) => f.problemKey),
      });

      const response = await generateJSON<{ findings?: CriticFinding[] }>({
        system: systemPrompt,
        user: userPrompt,
        tier: "fast",
        maxTokens: 700,
      });

      const rawFindings: CriticFinding[] = Array.isArray(response?.findings)
        ? response.findings
        : [];
      const sanitized: CriticFinding[] = rawFindings
        .filter((f: CriticFinding) => Boolean(f && typeof f.problemKey === "string" && typeof f.claim === "string"))
        .map((f: CriticFinding, idx: number) => ({
          id: `ai:${f.problemKey}:${idx}`,
          criticDomain: interpreted.activeCritics.includes(f.criticDomain)
            ? f.criticDomain
            : interpreted.activeCritics[0] ?? "website_ux_conversion",
          opportunityType:
            f.opportunityType === "visible_deficiency" ||
            f.opportunityType === "growth_opportunity" ||
            f.opportunityType === "operational_opportunity"
              ? f.opportunityType
              : "growth_opportunity",
          problemKey: f.problemKey,
          claim: f.claim.slice(0, 260),
          evidenceRefs: Array.isArray(f.evidenceRefs) ? f.evidenceRefs : [],
          status: f.status === "observed" ? "observed" : "inferred",
          severity: Number.isFinite(f.severity) ? Math.max(0.1, Math.min(1, f.severity)) : 0.5,
          confidence: Number.isFinite(f.confidence) ? Math.max(0.1, Math.min(0.85, f.confidence)) : 0.6,
          businessImpact: Number.isFinite(f.businessImpact) ? Math.max(0.1, Math.min(1, f.businessImpact)) : 0.5,
          matchedServices: [],
          recommendedSolution:
            typeof f.recommendedSolution === "string" ? f.recommendedSolution.slice(0, 220) : "",
        }));

      if (sanitized.length === 0) return [];
      const result: CriticResult = {
        criticDomain: interpreted.activeCritics[0] ?? "website_ux_conversion",
        outcome: "findings",
        findings: sanitized,
        notes: "Bounded AI critic pass (subject to strict Adjudicator evidence-ref & scope validation).",
      };
      return [result];
    });
  };
}

/**
 * Loads or builds the shared Layer-1 Business Evidence Snapshot.
 * Uses cached snapshot when fresh; otherwise builds from `businesses` +
 * lightweight HTTP-only `inspectWebsiteSnapshot` (NO Playwright/Chromium!).
 */
export async function collectOrLoadSharedEvidence(
  businessId: string,
  options?: { forceRefresh?: boolean; signal?: AbortSignal; deps?: typeof opportunityAuditDeps },
): Promise<EvidenceBundle> {
  const deps = options?.deps ?? opportunityAuditDeps;
  const now = Date.now();

  const { data: business, error: bizErr } = await deps.db
    .from("businesses")
    .select(
      "id, name, category, niche, address, website, website_is_weak, ssl_valid, load_time_ms, seo, blog, signals, raw_data, reviews_rating, reviews_count, has_photos, instagram, facebook, linkedin, email, phone, owner_profile, is_disqualified",
    )
    .eq("id", businessId)
    .single();
  if (bizErr) {
    // Preserve transient DB/network errors as retryable; only treat explicit
    // missing-row (PGRST116) or empty data without error as terminal not-found.
    if (String((bizErr as any)?.code) === "PGRST116") {
      throw new Error(`Business not found for opportunity audit: ${businessId}`);
    }
    throw bizErr;
  }
  if (!business) {
    throw new Error(`Business not found for opportunity audit: ${businessId}`);
  }

  if (!options?.forceRefresh) {
    const cachedRes = await deps.db
      .from("business_evidence_snapshots")
      .select("snapshot, collected_at, expires_at")
      .eq("business_id", businessId)
      .maybeSingle();

    const cachedSnap = (cachedRes.data?.snapshot as EvidenceBundle | undefined) ?? null;
    if (
      !cachedRes.error &&
      isEvidenceSnapshotReusable({
        businessId,
        snapshot: cachedSnap,
        collectedAt: (cachedRes.data as any)?.collected_at ?? null,
        expiresAt: cachedRes.data?.expires_at ?? null,
        nowMs: now,
        currentWebsite: business.website ?? null,
        currentCategory: business.category ?? null,
        currentNiche: business.niche ?? null,
        currentIsDisqualified: Boolean(business.is_disqualified),
      })
    ) {
      return cachedSnap!;
    }
  }

  // Optional lightweight HTTP snapshot (plain fetch, 4.5s cap, zero Chromium).
  // Asynchronous root-domain fallback (ONLY in the standalone audit worker):
  // When a deep location subpage (`/location/...`, `/locations/...`, `/pages/...`)
  // returns empty or uninspectable HTML, attempt EXACTLY ONE fallback fetch to
  // the root origin while preserving `business.website` untouched and recording
  // which URL ultimately supplied the evidence.
  let httpSnapshot: HttpWebsiteSnapshotInput | null = null;
  if (business.website && !options?.signal?.aborted) {
    let primarySnap: WebsiteSnapshot | null = null;
    try {
      primarySnap = await deps.inspectWebsiteSnapshot(business.website);
    } catch {
      primarySnap = null;
    }

    const primaryRootCandidate = extractDeepLocationRootOrigin(business.website);
    const primaryMissingDeepContent =
      Boolean(primaryRootCandidate) &&
      Boolean(primarySnap) &&
      (primarySnap!.ctaLabels ?? []).filter((c) => !NAV_CHROME_ONLY_CTA_RE.test(c.trim())).length === 0 &&
      !(primarySnap!.heroHeadline && primarySnap!.heroHeadline.trim().length > 0);

    if (!isWebsiteSnapshotUninspectable(primarySnap) && !primaryMissingDeepContent && primarySnap) {
      httpSnapshot = {
        ...primarySnap,
        evidenceSourceUrl: primarySnap.finalUrl ?? business.website,
        usedRootDomainFallback: false,
      };
    } else {
      const rootOrigin = primaryRootCandidate;
      let resolvedViaRoot = false;
      if (rootOrigin && !options?.signal?.aborted) {
        let rootSnap: WebsiteSnapshot | null = null;
        try {
          rootSnap = await deps.inspectWebsiteSnapshot(rootOrigin);
        } catch {
          rootSnap = null;
        }
        const rootHasContent =
          !isWebsiteSnapshotUninspectable(rootSnap) &&
          Boolean(rootSnap) &&
          ((rootSnap!.ctaLabels ?? []).filter((c) => !NAV_CHROME_ONLY_CTA_RE.test(c.trim())).length > 0 ||
            Boolean(rootSnap!.heroHeadline && rootSnap!.heroHeadline.trim().length > 0));

        if (rootHasContent && rootSnap) {
          httpSnapshot = {
            ...rootSnap,
            evidenceSourceUrl: rootSnap.finalUrl ?? rootOrigin,
            usedRootDomainFallback: true,
          };
          resolvedViaRoot = true;
        }
      }
      if (!resolvedViaRoot) {
        const forceUnverifiable =
          isWebsiteSnapshotUninspectable(primarySnap) || primaryMissingDeepContent;
        httpSnapshot = primarySnap
          ? {
              ...primarySnap,
              isJsShell: forceUnverifiable ? true : primarySnap.isJsShell,
              evidenceSourceUrl: null,
              usedRootDomainFallback: false,
            }
          : null;
      }
    }
  }

  const bundle = buildEvidenceBundle(business, { httpSnapshot });

  // Cache shared evidence snapshot (best-effort if migration 059 applied)
  try {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + EVIDENCE_TTL_MS).toISOString();
    await deps.db.from("business_evidence_snapshots").upsert(
      {
        business_id: businessId,
        evidence_hash: bundle.evidenceHash,
        website_access: bundle.websiteAccess,
        instagram_access: bundle.instagramAccess,
        snapshot: bundle,
        collected_at: nowIso,
        expires_at: expiresIso,
        updated_at: nowIso,
      },
      { onConflict: "business_id" },
    );
  } catch {
    // Non-fatal cache write failure
  }

  return bundle;
}

/**
 * Isolated worker handler for `QUEUES.opportunityAudit`.
 * Atomic CAS claim, 15s heartbeats, hard timeout via AbortController,
 * deterministic-first Council execution, full persistence & per-freelancer lead backfill.
 */
export async function handleOpportunityAuditJob(
  payload: OpportunityAuditPayload,
  deps = opportunityAuditDeps,
): Promise<OpportunityAuditResult | null> {
  if (!deps.isEnabled()) return null;

  const { auditId, businessId, profile, forceRefresh } = payload;
  const nowIso = new Date().toISOString();
  const staleCutoff = new Date(Date.now() - STALE_AUDIT_HEARTBEAT_MS).toISOString();

  // Atomic CAS claim: claim if pending or stale analyzing
  const { data: claimed, error: claimErr } = await deps.db
    .from("opportunity_audits")
    .update({
      status: "analyzing",
      started_at: nowIso,
      last_heartbeat_at: nowIso,
      updated_at: nowIso,
    })
    .eq("id", auditId)
    .or(`status.eq.pending,and(status.eq.analyzing,last_heartbeat_at.lt.${staleCutoff})`)
    .select("id, attempts")
    .maybeSingle();

  if (claimErr) throw claimErr;
  if (!claimed) {
    return null; // Already claimed by another worker or already finished
  }

  const attempts = (typeof claimed.attempts === "number" ? claimed.attempts : 0) + 1;
  await deps.db.from("opportunity_audits").update({ attempts }).eq("id", auditId);

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), deps.timeoutMs());
  const heartbeatHandle = setInterval(() => {
    void deps.db
      .from("opportunity_audits")
      .update({ last_heartbeat_at: new Date().toISOString() })
      .eq("id", auditId);
  }, HEARTBEAT_INTERVAL_MS);

  try {
    const evidence = await collectOrLoadSharedEvidence(businessId, {
      forceRefresh,
      signal: controller.signal,
      deps,
    });

    if (controller.signal.aborted) {
      throw new Error(`Opportunity audit timed out after ${deps.timeoutMs()}ms`);
    }

    const aiRunner = deps.useAi() ? buildBoundedAiCriticRunner(controller.signal) : null;
    const result = await runCouncilAudit(evidence, profile, { aiCriticRunner: aiRunner });

    const completedIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + AUDIT_TTL_MS).toISOString();

    await deps.db
      .from("opportunity_audits")
      .update({
        status: result.auditStatus,
        evidence_hash: result.evidenceHash,
        audit_version: result.auditVersion,
        rubric_version: result.rubricVersion,
        opportunity_score: result.opportunityScore,
        score_breakdown: result.scoreBreakdown,
        opportunity_type_breakdown: result.opportunityTypeBreakdown,
        opportunity_reason: result.opportunityReason,
        recommended_services: result.recommendedServices,
        confidence: result.confidence,
        findings: result.findings,
        rejected_findings: result.rejectedFindings,
        contradictions: result.contradictions,
        critics_run: result.criticsRun,
        failure_reason: result.failureReason,
        last_heartbeat_at: null,
        audited_at: completedIso,
        expires_at: expiresIso,
        updated_at: completedIso,
      })
      .eq("id", auditId);

    // Backfill ONLY leads for this business whose freelancer profile matches
    // `profile.serviceProfileHash` (never overwriting another freelancer's assessment!)
    const { data: matchingLeads } = await deps.db
      .from("leads")
      .select("id, user_id, profession_slug, service_profile_hash")
      .eq("business_id", businessId);

    const leadIdsToUpdate: number[] = [];
    for (const lead of (matchingLeads ?? []) as Array<{
      id: number;
      user_id: string | null;
      profession_slug: string | null;
      service_profile_hash?: string | null;
    }>) {
      if (lead.service_profile_hash === profile.serviceProfileHash) {
        leadIdsToUpdate.push(lead.id);
      } else if (lead.user_id) {
        const leadProfile = await loadUserServiceProfile(lead.user_id, lead.profession_slug, deps.db);
        if (leadProfile?.serviceProfileHash === profile.serviceProfileHash) {
          leadIdsToUpdate.push(lead.id);
        }
      }
    }

    await backfillLeadRowsFromAudit(
      leadIdsToUpdate,
      {
        auditId,
        status: result.auditStatus,
        opportunityScore: result.opportunityScore,
        opportunityReason: result.opportunityReason,
        recommendedServices: result.recommendedServices,
        serviceProfileHash: profile.serviceProfileHash,
      },
      deps.db,
    );

    return result;
  } catch (err) {
    const failureReason = err instanceof Error ? err.message : String(err);
    const failedIso = new Date().toISOString();
    const terminal = isTerminalAuditError(err) || attempts >= MAX_AUDIT_ATTEMPTS;

    // Retry state machine:
    //   - Retryable error & attempts < MAX_AUDIT_ATTEMPTS: return row to 'pending'
    //     so pg-boss retry attempts 2..MAX cleanly reclaim via atomic CAS and re-run.
    //   - Terminal error OR retry budget exhausted: mark permanently 'failed' and
    //     reflect 'failed' on linked leads (SQL NULL-safe filter so fresh leads
    //     with opportunity_score_source IS NULL are updated, while existing
    //     council_v1 scores are never overwritten).
    await deps.db
      .from("opportunity_audits")
      .update({
        status: terminal ? "failed" : "pending",
        failure_reason: failureReason.slice(0, 500),
        last_heartbeat_at: null,
        updated_at: failedIso,
      })
      .eq("id", auditId);

    if (terminal) {
      await deps.db
        .from("leads")
        .update({
          opportunity_audit_status: "failed",
        })
        .eq("opportunity_audit_id", auditId)
        .or("opportunity_score_source.is.null,opportunity_score_source.neq.council_v1");
    }

    throw err; // Rethrow so pg-boss applies retryLimit + retryBackoff
  } finally {
    clearTimeout(timeoutHandle);
    clearInterval(heartbeatHandle);
  }
}
