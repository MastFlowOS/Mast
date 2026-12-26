import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { validateLead, isValidPhone, isValidEmail, sanitizeLeadContacts } from "../lib/leadValidation.js";
import { evaluateNicheRelevance } from "../lib/nicheRelevance.js";
import { evaluateLeadQuality } from "../lib/leadQualityPolicy.js";
import { evaluateEarlyChannelPrune } from "./earlyPrune.js";
import { channelsSatisfied, mergeEnrichedChannels } from "../lib/channelFilter.js";
import { cleanRawAddress } from "../lib/addressValidation.js";
import {
  evaluateUniversalQualityGate,
  extractPersistedBusinessGateContext,
} from "../lib/universalQualityGate.js";
import { deliverLead, upsertBusinessFromEngineLead, type DeliveryResult } from "../scraperBridge/deliverLead.js";
import {
  enqueueBusinessProcessing,
  ensureEnriched,
  ensureIntelligence,
  PidAdmissionUnavailableError,
  type BusinessProcessingEnqueueDeps,
  type EnqueueBusinessProcessingOutcome,
  type EnsureEnrichedOptions,
  type EnsureEnrichedResult,
  type ProcessingKind,
} from "../jobs/businessProcessingJob.js";
import { recordTimeToFirstLead } from "../lib/observability.js";
import {
  publishDiscoveryLiveEvent,
  candidateDiscoveredEvent,
  candidateRejectedEvent,
  leadDeliveredEvent,
} from "./liveDiscoveryEvent.js";
import { getCandidateFunnelTracker, type ContactSource } from "./candidateFunnelTelemetry.js";
import type { EngineLead } from "../scraperBridge/pythonBridge.js";

/**
 * Dependency container for test seam mocking.
 */
export const candidatePipelineDeps = {
  db: supabaseAdmin as any,
  upsertBusinessFromEngineLead,
  enqueueBusinessProcessing: enqueueBusinessProcessing as (
    businessId: string,
    kind: ProcessingKind,
    deps?: BusinessProcessingEnqueueDeps,
  ) => Promise<EnqueueBusinessProcessingOutcome | void>,
  ensureEnriched: ensureEnriched as (
    businessId: string,
    options?: EnsureEnrichedOptions,
  ) => Promise<EnsureEnrichedResult | void>,
  ensureIntelligence,
  deliverLead,
  recordTimeToFirstLead,
  publishDiscoveryLiveEvent,
};

/**
 * Baseline gate used before a lead is visible.
 * It intentionally relies only on independently observed Maps data:
 * identity, location, and a usable Maps contact/presence field.
 * Rich fields are validated later by dedicated jobs.
 */
export function validateDiscoveryCandidate(
  lead: EngineLead,
  options?: { countryCode?: string | null },
): { valid: true } | { valid: false; reason: string } {
  if (!lead.name?.trim()) return { valid: false, reason: "missing_name" };
  if (!lead.address?.trim()) return { valid: false, reason: "missing_address" };
  lead.address = cleanRawAddress(lead.address) || lead.address.trim();

  const rawMapsLink = lead.maps_link || (lead as any).maps_url || (lead as any).url || "";
  const hasMapsProvenance =
    Boolean(rawMapsLink && (rawMapsLink.includes("google.") || rawMapsLink.includes("goo.gl") || rawMapsLink.includes("/maps/"))) ||
    Boolean((lead as any).place_id || (lead as any).maps_place_id);

  if (!hasMapsProvenance) {
    return { valid: false, reason: "missing_maps_provenance" };
  }

  // Ensure normalized maps_link is populated on lead for downstream consumers
  if (!lead.maps_link) {
    if (rawMapsLink) {
      lead.maps_link = rawMapsLink.startsWith("/") ? `https://www.google.com${rawMapsLink}` : rawMapsLink;
    } else if ((lead as any).place_id) {
      lead.maps_link = `https://www.google.com/maps/place/?q=place_id:${(lead as any).place_id}`;
    }
  }

  if (lead.closed || lead.is_disqualified) return { valid: false, reason: "disqualified" };

  // Normalize website: if website is missing protocol (e.g. "example.com" or "instagram.com/biz"), prepend https://
  if (lead.website && typeof lead.website === "string") {
    const trimmedWeb = lead.website.trim();
    if (trimmedWeb && !/^https?:\/\//i.test(trimmedWeb) && trimmedWeb.includes(".")) {
      lead.website = `https://${trimmedWeb}`;
    }
  }

  // If lead.website is an Instagram URL and lead.instagram is not set, set it!
  if (lead.website && !lead.instagram && /instagram\.com/i.test(lead.website)) {
    lead.instagram = lead.website;
  }

  // Sanitize optional contact fields so malformed optional channels don't kill
  // an otherwise valid business that has other valid channels
  const effectiveCountry = options?.countryCode ?? (lead as any).country_code ?? null;
  sanitizeLeadContacts(lead, effectiveCountry);

  return validateLead(lead);
}

/**
 * Lightweight read-only pre-check for user-owned leads BEFORE calling
 * `upsertBusinessFromEngineLead()`. Uses the indexed `businesses.place_id`
 * lookup + `leads(user_id, business_id)` unique index so already-owned leads
 * never pay an unnecessary business upsert or enrichment cost, while still
 * allowing different users to discover the same globally shared business.
 */
export type UserOwnershipCheckResult =
  | { owned: true; businessId: string }
  | { owned: false };

export async function checkUserAlreadyOwnsCandidate(params: {
  db: any;
  userId?: string | null;
  placeId?: string | null;
}): Promise<UserOwnershipCheckResult> {
  if (!params.userId || !params.placeId) return { owned: false };
  try {
    const { data: biz } = await params.db
      .from("businesses")
      .select("id")
      .eq("place_id", params.placeId)
      .maybeSingle();
    if (typeof biz?.id !== "string" || !biz.id) return { owned: false };

    const { data: existingLead } = await params.db
      .from("leads")
      .select("id")
      .eq("user_id", params.userId)
      .eq("business_id", biz.id)
      .maybeSingle();

    if (existingLead?.id) {
      return { owned: true, businessId: biz.id };
    }
  } catch {
    // Non-fatal pre-check: fall back to post-upsert check
  }
  return { owned: false };
}

export interface ProcessCandidateParams {
  lead: EngineLead;
  planId: string;
  effectiveScoutId: number;
  areaLabel?: string;
  pipelineId?: string;
  attemptId?: string | number;
  requestedChannels: string[];
  userId: string;
  professionSlug?: string | null;
  region: string;
  scrapeJobId: string;
  dailyLimit?: number;
  monthlyLimit?: number;
  startedAt?: number;
  signal?: AbortSignal;
}

export type ProcessCandidateResult =
  | { outcome: "accepted"; businessId: string; lead: EngineLead }
  | { outcome: "rejected"; reason: string; missingChannels?: string[] }
  | { outcome: "duplicate"; businessId: string }
  | { outcome: "limit_reached" };

/**
 * Builds a deterministic correlation ID for candidate tracing.
 *
 * Rules:
 * 1. If placeId is present, returns `place:${placeId}` (canonical business identity
 *    shared across all attempts, areas, and retries).
 * 2. If placeId is absent, returns an attempt-scoped correlation ID:
 *    `scout_${effectiveScoutId}_att${attemptId}:${rawPid}`
 *    guaranteeing that different sequential area attempts or retries within
 *    the same pool worker slot never collide on raw subprocess IDs (e.g. #1).
 */
export function buildCandidateCorrelationId(params: {
  placeId?: string | null;
  effectiveScoutId?: number;
  attemptId?: string | number;
  rawPid?: string | null;
  discoveredSeq?: number;
}): string {
  if (params.placeId) {
    return `place:${params.placeId}`;
  }
  const raw = params.rawPid ?? `local:${params.discoveredSeq ?? 1}`;
  const scout = params.effectiveScoutId ?? 1;
  let attemptPart = "";
  if (params.attemptId != null && params.attemptId !== "") {
    const rawAtt = String(params.attemptId);
    attemptPart = rawAtt.startsWith("att") ? `_${rawAtt}` : `_att${rawAtt}`;
  }
  return `scout_${scout}${attemptPart}:${raw}`;
}

/**
 * Canonical candidate processing pipeline shared between Cloud Workers
 * (discoveryPlanJob.ts) and Local Desktop Workers (desktop.ts).
 *
 * Implements the authoritative sequence:
 * 1. Publish candidateDiscoveredEvent (Realtime live stream & Funnel Telemetry).
 * 2. Validate candidate (provenance, name, address, closed status).
 * 3. Evaluate lead quality (minimum rating, review thresholds).
 * 4. Evaluate early channel prune (do NOT reject if missing channel can be discovered via website).
 * 5. Persist business row (upsert).
 * 5a. Early user duplicate check: skip before expensive enrichment if already owned by this user.
 * 6. Synchronously ensure enrichment & intelligence if needed to decide requested channels.
 * 7. Post-enrichment channel satisfaction check & merge.
 * 8. Authoritative deliverLead (deduplication, limits, credit accounting).
 * 9. Publish live events (candidateRejectedEvent or leadDeliveredEvent).
 */
export async function processDiscoveredCandidate(
  params: ProcessCandidateParams,
  customDeps?: Partial<typeof candidatePipelineDeps>,
): Promise<ProcessCandidateResult> {
  const deps = { ...candidatePipelineDeps, ...customDeps };
  const placeId = (typeof params.lead.place_id === "string" ? params.lead.place_id : undefined) ||
    params.lead.fingerprints?.find((fp: string) => fp.startsWith("place:"))?.slice("place:".length) || null;
  const rawPid = params.lead._pipeline_id;
  const pid = params.pipelineId ?? buildCandidateCorrelationId({
    placeId,
    effectiveScoutId: params.effectiveScoutId,
    attemptId: params.attemptId,
    rawPid: rawPid || String(Date.now()),
  });
  const funnel = getCandidateFunnelTracker(params.planId);

  // 1. Candidate discovery
  funnel.recordDiscovered(pid);
  deps.publishDiscoveryLiveEvent(
    candidateDiscoveredEvent(params.planId, params.effectiveScoutId, pid, params.lead.name, params.areaLabel),
  );

  // 2. Baseline Maps validation
  const validation = validateDiscoveryCandidate(params.lead, { countryCode: (params.lead as any).country_code });
  if (!validation.valid) {
    const reason = `validateDiscoveryCandidate:${validation.reason}`;
    funnel.recordQualityRejection(reason, pid);
    deps.publishDiscoveryLiveEvent(
      candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, reason, params.areaLabel, params.lead.name, "invalid_business"),
    );
    return { outcome: "rejected", reason };
  }

  // 2b. Category / niche relevance gate (rejects clearly unrelated businesses
  // before expensive enrichment and DB upsert, across both Cloud & Desktop paths)
  if (params.lead.niche) {
    const relevance = evaluateNicheRelevance(
      params.lead.niche,
      params.lead.category,
      params.lead.name,
      params.lead.categories && params.lead.categories.length > 0
        ? { secondaryCategories: params.lead.categories }
        : undefined,
    );
    if (relevance.status === "mismatch") {
      const reason = `niche_mismatch:${relevance.reason}`;
      funnel.recordQualityRejection(reason, pid);
      deps.publishDiscoveryLiveEvent(
        candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, reason, params.areaLabel, params.lead.name, "invalid_business"),
      );
      return { outcome: "rejected", reason };
    }
  }

  // 3. Lead quality policy gate (rating / reviews — strict fail-closed on unknown reviews)
  const quality = evaluateLeadQuality(
    { rating: params.lead.rating, reviews: params.lead.reviews },
    undefined,
    { strictReviews: true },
  );
  if (quality.reject) {
    funnel.recordQualityRejection(quality.reason, pid);
    deps.publishDiscoveryLiveEvent(
      candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, quality.reason, params.areaLabel, params.lead.name, "low_viability"),
    );
    return { outcome: "rejected", reason: quality.reason };
  }

  // 4. Early channel prune
  // If a requested channel is missing from Maps but can still be discovered from an available website,
  // do NOT reject the candidate before giving enrichment an opportunity to find it.
  const requestedChannels = params.requestedChannels;
  const earlyPrune = evaluateEarlyChannelPrune(params.lead, requestedChannels);
  if (earlyPrune.prune) {
    const cat = earlyPrune.reason.includes("website") ? "missing_website" : "missing_contact";
    funnel.recordMissingChannelRejection(earlyPrune.missing, pid);
    deps.publishDiscoveryLiveEvent(
      candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, earlyPrune.reason, params.areaLabel, params.lead.name, cat),
    );
    return { outcome: "rejected", reason: earlyPrune.reason, missingChannels: earlyPrune.missing };
  }

  // 4b. Pre-upsert user-owned lead check (indexed read-only lookup, preserves cross-user sharing)
  if (params.userId && placeId) {
    const preOwned = await checkUserAlreadyOwnsCandidate({ db: deps.db, userId: params.userId, placeId });
    if (preOwned.owned) {
      funnel.recordDuplicateSkipped("pre_upsert_owned_lead", pid);
      deps.publishDiscoveryLiveEvent(
        candidateRejectedEvent(
          params.planId,
          params.effectiveScoutId,
          pid,
          "duplicate_already_owned_by_user",
          params.areaLabel,
          params.lead.name,
          "duplicate",
        ),
      );
      return { outcome: "duplicate", businessId: preOwned.businessId };
    }
  }

  // 5. Persist business row
  let businessId: string;
  try {
    businessId = await deps.upsertBusinessFromEngineLead(
      params.lead,
      params.region,
      undefined,
      params.scrapeJobId,
    );
  } catch (upsertErr: any) {
    if (upsertErr?.message?.includes("Ambiguous business match")) {
      funnel.recordDuplicateSkipped("ambiguous_business_match", pid);
      deps.publishDiscoveryLiveEvent(
        candidateRejectedEvent(
          params.planId,
          params.effectiveScoutId,
          pid,
          "ambiguous_business_match",
          params.areaLabel,
          params.lead.name,
          "duplicate",
        ),
      );
      return { outcome: "rejected", reason: "ambiguous_business_match" };
    }
    throw upsertErr;
  }

  // 5a. Early user duplicate check: skip before expensive enrichment if already owned by this user.
  // When `placeId` is present, Step 4b already performed this indexed check before upsert.
  if (params.userId && !placeId) {
    const { data: existingUserLead } = await deps.db
      .from("leads")
      .select("id")
      .eq("user_id", params.userId)
      .eq("business_id", businessId)
      .maybeSingle();

    if (existingUserLead) {
      funnel.recordDuplicateSkipped("post_upsert_owned_lead", pid);
      deps.publishDiscoveryLiveEvent(
        candidateRejectedEvent(
          params.planId,
          params.effectiveScoutId,
          pid,
          "duplicate_already_owned_by_user",
          params.areaLabel,
          params.lead.name,
          "duplicate",
        ),
      );
      return { outcome: "duplicate", businessId };
    }
  }

  // Candidate is new for this user and eligible for enrichment
  funnel.recordEligibleForEnrichment(pid);

  let deliverable = params.lead;
  let inlineEnrichmentCompleted = false;
  let inlineEnrichmentRecoveryQueued = false;
  const effectiveCountry = (params.lead as any).country_code ?? null;
  const alreadySatisfiedOnMaps = channelsSatisfied(params.lead, requestedChannels, "all", {
    countryCode: effectiveCountry,
  });
  // Needs enrichment only when requested channels are not yet satisfied on the Maps lead
  // and enrichment can still recover missing fields (email/instagram or via website).
  const needsEnrichmentToDecide =
    !alreadySatisfiedOnMaps &&
    (requestedChannels.some((c) => c === "email" || c === "instagram") || Boolean(params.lead.website));

  // 6. Enrich inline if required by requested channels (deferring `business.score`
  //    until post-enrichment channel gates & delivery succeed — Phase A1/A2).
  if (needsEnrichmentToDecide) {
    const admissionDeadlineMs = 5000;
    const pollIntervalMs = 250;
    const startTime = Date.now();
    let enrichmentSucceeded = false;

    while (Date.now() - startTime < admissionDeadlineMs) {
      if (params.signal?.aborted) {
        return { outcome: "rejected", reason: "pipeline_aborted" };
      }
      try {
        const enrichOutcome = await deps.ensureEnriched(businessId, {
          requiredChannels: params.requestedChannels,
          deferScoreEnqueue: true,
        });
        if (enrichOutcome && typeof enrichOutcome === "object") {
          inlineEnrichmentCompleted = Boolean(enrichOutcome.enrichmentCompleted);
          inlineEnrichmentRecoveryQueued = Boolean(enrichOutcome.recoveryEnqueued);
        } else {
          // Legacy/mock void return indicates inline completion
          inlineEnrichmentCompleted = true;
        }
        enrichmentSucceeded = true;
        break;
      } catch (enrichErr) {
        const isAdmissionErr =
          enrichErr instanceof PidAdmissionUnavailableError ||
          (enrichErr instanceof Error &&
            (enrichErr.name === "PidAdmissionUnavailableError" ||
              enrichErr.message.includes("admission unavailable") ||
              enrichErr.message.includes("ADMISSION_BLOCKED"))) ||
          String(enrichErr).includes("admission unavailable");

        if (isAdmissionErr) {
          const elapsed = Date.now() - startTime;
          const remaining = admissionDeadlineMs - elapsed;
          if (remaining <= 0) break;
          await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
          continue;
        }

        console.warn(
          `[candidatePipeline] ensureEnriched/ensureIntelligence failed for businessId=${businessId}:`,
          enrichErr,
        );
        funnel.recordEnrichmentFailure("ensureEnriched_threw", pid);
        deps.publishDiscoveryLiveEvent(
          candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, "ensureEnriched_threw", params.areaLabel, params.lead.name, "enrichment_failure"),
        );
        return { outcome: "rejected", reason: "ensureEnriched_threw" };
      }
    }

    if (!enrichmentSucceeded) {
      const reason = "enrichment_failure:admission_timeout";
      console.warn(
        `[candidatePipeline] enrichment admission timed out after ${Date.now() - startTime}ms for businessId=${businessId}`,
      );
      // Preserve async enrichment recovery for the Global Pool on admission timeout
      try {
        await deps.enqueueBusinessProcessing(businessId, "enrich", { reopenCompleted: false });
      } catch {
        // Non-fatal
      }
      funnel.recordEnrichmentFailure(reason, pid);
      deps.publishDiscoveryLiveEvent(
        candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, reason, params.areaLabel, params.lead.name, "enrichment_failure"),
      );
      return { outcome: "rejected", reason };
    }

    const { data: enriched } = await deps.db
      .from("businesses")
      .select("name, category, address, email, phone, instagram, website, field_provenance, signals, raw_data")
      .eq("id", businessId)
      .maybeSingle();

    const candidateCountry = (params.lead as any).country_code ?? null;
    const persistedCtx = extractPersistedBusinessGateContext(
      enriched as Record<string, unknown> | null,
      params.lead.categories,
    );

    deliverable = mergeEnrichedChannels(
      params.lead,
      enriched
        ? {
            ...enriched,
            website_reachable: persistedCtx.websiteReachable,
          }
        : enriched,
      { countryCode: candidateCountry },
    );

    const universalVerdict = evaluateUniversalQualityGate({
      requestedNiche: params.lead.niche,
      name: enriched?.name ?? params.lead.name,
      category: enriched?.category ?? params.lead.category,
      secondaryCategories: persistedCtx.secondaryCategories,
      websiteTitle: persistedCtx.websiteTitle,
      websiteDescription: persistedCtx.websiteDescription,
      rating: params.lead.rating,
      reviews: params.lead.reviews,
      mapsAddress: params.lead.address,
      storedAddress: enriched?.address ?? null,
      websiteAddresses: persistedCtx.websiteAddresses,
      addressProvenanceStatus: persistedCtx.addressProvenanceStatus,
      isMultiLocationHint: persistedCtx.isMultiLocationHint,
      countryCode: candidateCountry,
      email: deliverable.email,
      phone: deliverable.phone,
      instagram: deliverable.instagram,
      website: deliverable.website,
      websiteReachable: persistedCtx.websiteReachable,
      fieldProvenance: (deliverable.field_provenance as Record<string, unknown> | null | undefined) ?? null,
      requestedChannels,
      channelMatchMode: "all",
      isDisqualified: Boolean(params.lead.is_disqualified),
      closed: Boolean(params.lead.closed),
      rejectReviewRequiredNiche: true,
      skipQualityCheck: true,
    });

    if (!universalVerdict.accepted) {
      if (universalVerdict.category === "niche_mismatch" || universalVerdict.category === "niche_review_required") {
        const suffix = universalVerdict.nicheEvaluation?.reason ?? universalVerdict.reason;
        const reason = `post_enrichment_niche_mismatch:${suffix}`;
        funnel.recordQualityRejection(reason, pid);
        deps.publishDiscoveryLiveEvent(
          candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, reason, params.areaLabel, params.lead.name, "invalid_business"),
        );
        return { outcome: "rejected", reason };
      }
      if (universalVerdict.category === "address_conflict") {
        funnel.recordQualityRejection(universalVerdict.reason, pid);
        deps.publishDiscoveryLiveEvent(
          candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, universalVerdict.reason, params.areaLabel, params.lead.name, "invalid_business"),
        );
        return { outcome: "rejected", reason: universalVerdict.reason };
      }
      if (universalVerdict.category === "channel_gate") {
        const reason = `post_enrichment_channel_gate:requested=${JSON.stringify(requestedChannels)}`;
        const cat = reason.includes("website") ? "missing_website" : "missing_contact";
        const missingNow = universalVerdict.missingChannels ?? [];
        const failureSummary = (universalVerdict.channelFailures ?? [])
          .map((f) => `${f.channel}:${f.status}(${f.reason})`)
          .join(",");
        funnel.recordMissingChannelRejection(missingNow, pid);
        console.log(`[candidate-audit][${pid}] stage=post_enrichment_channel_gate decision=rejected failures=${failureSummary}`);
        deps.publishDiscoveryLiveEvent(
          candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, reason, params.areaLabel, params.lead.name, cat),
        );
        return { outcome: "rejected", reason };
      }
      funnel.recordQualityRejection(universalVerdict.reason, pid);
      deps.publishDiscoveryLiveEvent(
        candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, universalVerdict.reason, params.areaLabel, params.lead.name, "invalid_business"),
      );
      return { outcome: "rejected", reason: universalVerdict.reason };
    }

    // Record contact extraction attribution
    const sources: ContactSource[] = [];
    if (params.lead.phone && isValidPhone(params.lead.phone)) {
      sources.push("google_maps");
    }
    if (enriched?.phone && isValidPhone(enriched.phone) && enriched.phone !== params.lead.phone) {
      sources.push("website_homepage");
    }
    if (enriched?.email && isValidEmail(enriched.email)) {
      sources.push("website_homepage");
    }
    if (sources.length === 0) {
      sources.push(params.lead.maps_link ? "google_maps" : "website_homepage");
    }
    funnel.recordContactExtracted(sources, pid);
  } else {
    // Even when inline enrichment was skipped because Maps already carried all
    // requested channels, enforce the identical final universal quality gate
    // (strict niche reviewRequired rejection, address consistency, reachability).
    const leadCtx = extractPersistedBusinessGateContext(
      deliverable as unknown as Record<string, unknown>,
      params.lead.categories,
    );
    const directVerdict = evaluateUniversalQualityGate({
      requestedNiche: params.lead.niche,
      name: deliverable.name,
      category: deliverable.category,
      secondaryCategories: leadCtx.secondaryCategories,
      websiteTitle: leadCtx.websiteTitle,
      websiteDescription: leadCtx.websiteDescription,
      rating: deliverable.rating,
      reviews: deliverable.reviews,
      mapsAddress: deliverable.address,
      websiteAddresses: leadCtx.websiteAddresses,
      addressProvenanceStatus: leadCtx.addressProvenanceStatus,
      isMultiLocationHint: leadCtx.isMultiLocationHint,
      countryCode: effectiveCountry,
      email: deliverable.email,
      phone: deliverable.phone,
      instagram: deliverable.instagram,
      website: deliverable.website,
      websiteReachable: leadCtx.websiteReachable,
      fieldProvenance: (deliverable.field_provenance as Record<string, unknown> | null | undefined) ?? null,
      requestedChannels,
      channelMatchMode: "all",
      isDisqualified: Boolean(deliverable.is_disqualified),
      closed: Boolean(deliverable.closed),
      rejectReviewRequiredNiche: true,
      skipQualityCheck: true,
    });
    if (!directVerdict.accepted) {
      funnel.recordQualityRejection(directVerdict.reason, pid);
      deps.publishDiscoveryLiveEvent(
        candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, directVerdict.reason, params.areaLabel, params.lead.name, "invalid_business"),
      );
      return { outcome: "rejected", reason: directVerdict.reason };
    }
  }

  // Cost Optimization Phase A / A.1 (A1 / F2): Only enqueue background `business.enrich`
  // when inline enrichment did NOT already complete (and did not already queue recovery).
  // CRITICAL (F2): Only treat `backgroundEnrichChainedToScore = true` when THIS invocation
  // explicitly queued a background `business.enrich` job (`"enqueued"` or timeout recovery).
  // Never rely on `"already_in_flight"` — another user's inline `ensureEnriched` may have
  // `deferScoreEnqueue: true` and reject its candidate.
  let backgroundEnrichChainedToScore = inlineEnrichmentRecoveryQueued;
  if (!inlineEnrichmentCompleted && !inlineEnrichmentRecoveryQueued) {
    const enrichEnqueueOutcome = await deps.enqueueBusinessProcessing(businessId, "enrich", { reopenCompleted: false });
    backgroundEnrichChainedToScore = enrichEnqueueOutcome === "enqueued";
  }

  // 7. Deliver lead (authoritative deduplication, user limits, and credit accounting)
  funnel.recordReachingDelivery(pid);
  let delivery: DeliveryResult;
  try {
    delivery = await deps.deliverLead(
      deliverable,
      {
        userId: params.userId,
        professionSlug: params.professionSlug ?? null,
        discoveryMode: "live",
        scrapeJobId: params.scrapeJobId,
        dailyLimit: params.dailyLimit ?? 0,
        monthlyLimit: params.monthlyLimit ?? 0,
        discoveryPlanId: params.planId,
      },
      params.region,
      businessId,
    );
  } catch (deliveryErr: any) {
    if (deliveryErr?.message?.includes("Ambiguous business match")) {
      console.warn(`[candidatePipeline] ambiguous business match for candidate "${params.lead.name}": rejected cleanly`);
      funnel.recordDuplicateSkipped("ambiguous_business_match", pid);
      deps.publishDiscoveryLiveEvent(
        candidateRejectedEvent(
          params.planId,
          params.effectiveScoutId,
          pid,
          "ambiguous_business_match",
          params.areaLabel,
          params.lead.name,
          "duplicate",
        ),
      );
      return { outcome: "rejected", reason: "ambiguous_business_match" };
    }
    throw deliveryErr;
  }

  if (delivery.limitReached) {
    deps.publishDiscoveryLiveEvent(
      candidateRejectedEvent(params.planId, params.effectiveScoutId, pid, "plan_limit_reached", params.areaLabel, params.lead.name),
    );
    return { outcome: "limit_reached" };
  }

  if (!delivery.wasNewForUser) {
    funnel.recordDuplicateSkipped("authoritative_delivery_dedup", pid);
    deps.publishDiscoveryLiveEvent(
      candidateRejectedEvent(
        params.planId,
        params.effectiveScoutId,
        pid,
        "duplicate_already_owned_by_user",
        params.areaLabel,
        params.lead.name,
        "duplicate",
      ),
    );
    return { outcome: "duplicate", businessId };
  }

  // 8. Lead accepted and delivered
  // Cost Optimization Phase A / A.1 (A2 / F2): Schedule downstream `business.score`
  // (baseline lead backfill + Opportunity Intelligence audit) ONLY after
  // authoritative delivery succeeds, whenever THIS invocation did not freshly
  // enqueue a background `business.enrich` job guaranteed to chain into `score`.
  if (!backgroundEnrichChainedToScore) {
    try {
      await deps.enqueueBusinessProcessing(businessId, "score");
    } catch (scoreEnqErr) {
      console.warn(`[candidatePipeline] non-fatal post-delivery score enqueue failed for businessId=${businessId}:`, scoreEnqErr);
    }
  }

  if (params.startedAt) {
    const elapsedMs = Date.now() - params.startedAt;
    deps.recordTimeToFirstLead(params.planId, elapsedMs);
  }

  funnel.recordDelivered(pid);
  deps.publishDiscoveryLiveEvent(
    leadDeliveredEvent(params.planId, params.effectiveScoutId, pid, params.lead.name, params.areaLabel),
  );

  return { outcome: "accepted", businessId, lead: deliverable };
}
