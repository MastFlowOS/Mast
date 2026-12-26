/**
 * src/lib/universalQualityGate.ts
 *
 * Canonical final acceptance gate shared across every MAST lead discovery route:
 *   - Desktop & Candidate Pipeline (src/discovery/candidatePipeline.ts)
 *   - Cloud Discovery Plans        (src/jobs/discoveryPlanJob.ts)
 *   - Instant Pool Lookup          (src/lib/poolLookup.ts)
 *   - Legacy Live Discovery        (src/jobs/discoverJob.ts)
 *   - Pool Expansion               (src/jobs/poolExpandJob.ts)
 *
 * Zero network calls, zero browser launches, zero DB writes.
 * Consolidates Phase 1 (Contact Ownership), Phase 2 (Universal Niche Purity +
 * Secondary Maps Categories + Website Context), strict rating/review policy,
 * cross-source address consistency, and website reachability preservation.
 */

import { cleanRawAddress, verifyAddressConsistency } from "./addressValidation.js";
import {
  evaluateCandidateChannelGate,
  type ChannelGateFailure,
  type ChannelMatchMode,
} from "./channelFilter.js";
import { evaluateLeadQuality } from "./leadQualityPolicy.js";
import { evaluateNicheRelevance, type NicheRelevanceEvaluation } from "./nicheRelevance.js";
import { expandPlaceIdForms } from "./placeId.js";

export type UniversalGateRejectionCategory =
  | "disqualified"
  | "niche_mismatch"
  | "niche_review_required"
  | "low_viability"
  | "address_conflict"
  | "channel_gate";

export interface UniversalQualityGateInput {
  requestedNiche?: string | null;
  name?: string | null;
  category?: string | null;
  secondaryCategories?: readonly string[] | null;
  websiteTitle?: string | null;
  websiteDescription?: string | null;
  websiteText?: string | null;
  rating?: unknown;
  reviews?: unknown;
  reviewCountStatus?: "known" | "unknown";
  mapsAddress?: string | null;
  storedAddress?: string | null;
  websiteAddresses?: readonly string[] | null;
  addressProvenanceStatus?: string | null;
  isMultiLocationHint?: boolean;
  countryCode?: string | null;
  email?: string | null;
  phone?: string | null;
  instagram?: string | null;
  website?: string | null;
  websiteReachable?: boolean | null;
  fieldProvenance?: Record<string, unknown> | null;
  requestedChannels?: string[];
  channelMatchMode?: ChannelMatchMode;
  isDisqualified?: boolean;
  closed?: boolean;
  /**
   * Under strict discovery policy (default: true), reject ambiguous niche
   * evaluations when `reviewRequired === true` (e.g. conflicting vertical in
   * website title with weak mention, or generic/missing category with zero
   * niche evidence) rather than silently delivering uncertain businesses.
   */
  rejectReviewRequiredNiche?: boolean;
  /** Skip rating/review check only when a caller already enforced it earlier. */
  skipQualityCheck?: boolean;
}

export type UniversalQualityGateResult =
  | {
      accepted: true;
      nicheEvaluation?: NicheRelevanceEvaluation;
    }
  | {
      accepted: false;
      category: UniversalGateRejectionCategory;
      reason: string;
      missingChannels?: string[];
      channelFailures?: ChannelGateFailure[];
      nicheEvaluation?: NicheRelevanceEvaluation;
    };

export interface ExtractedPersistedGateContext {
  websiteTitle: string | null;
  websiteDescription: string | null;
  websiteAddresses: string[] | undefined;
  isMultiLocationHint: boolean;
  websiteReachable: boolean | null;
  secondaryCategories: string[] | undefined;
  addressProvenanceStatus: string | null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Extracts persisted enrichment & discovery context from a `businesses` DB row
 * (or an enriched `EngineLead`) without extra queries or mutations.
 */
export function extractPersistedBusinessGateContext(
  row: Record<string, unknown> | null | undefined,
  fallbackCategories?: readonly string[] | null,
): ExtractedPersistedGateContext {
  const rec = asRecord(row);
  const signals = asRecord(rec?.signals);
  const contactAudit = asRecord(signals?.contact_audit);
  const rawData = asRecord(rec?.raw_data);
  const provenance = asRecord(rec?.field_provenance);
  const addrProv = asRecord(provenance?.address);
  const webProv = asRecord(provenance?.website);

  const websiteTitle =
    typeof contactAudit?.website_title === "string" && contactAudit.website_title.trim().length > 0
      ? contactAudit.website_title
      : typeof rec?.website_title === "string" && rec.website_title.trim().length > 0
        ? rec.website_title
        : null;

  const websiteDescription =
    typeof contactAudit?.website_description === "string" && contactAudit.website_description.trim().length > 0
      ? contactAudit.website_description
      : typeof rec?.website_description === "string" && rec.website_description.trim().length > 0
        ? rec.website_description
        : null;

  const rawWebAddrs = Array.isArray(contactAudit?.website_addresses)
    ? contactAudit!.website_addresses
    : Array.isArray(rec?.website_addresses)
      ? (rec!.website_addresses as unknown[])
      : null;
  const websiteAddresses = rawWebAddrs
    ? rawWebAddrs.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
    : undefined;

  const isMultiLocationHint = Boolean(
    contactAudit?.contact_page_hint === "locations" ||
      signals?.multi_location === true ||
      rec?.multi_location === true ||
      (websiteAddresses && websiteAddresses.length >= 2),
  );

  let websiteReachable: boolean | null = null;
  if (typeof rec?.website_reachable === "boolean") {
    websiteReachable = rec.website_reachable;
  } else if (typeof signals?.website_reachable === "boolean") {
    websiteReachable = signals.website_reachable;
  } else if (contactAudit?.homepage_fetch_failed === true) {
    websiteReachable = false;
  } else if (
    webProv?.status === "unverified" &&
    webProv?.reason === "owned_domain_unreachable"
  ) {
    websiteReachable = false;
  }

  const rawCatsSource =
    fallbackCategories && fallbackCategories.length > 0
      ? fallbackCategories
      : Array.isArray(rec?.categories) && (rec!.categories as unknown[]).length > 0
        ? (rec!.categories as unknown[])
        : Array.isArray(rawData?.categories) && (rawData!.categories as unknown[]).length > 0
          ? (rawData!.categories as unknown[])
          : null;
  const secondaryCategories = rawCatsSource
    ? rawCatsSource
        .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        .map((c) => c.trim())
    : undefined;

  const addressProvenanceStatus =
    typeof addrProv?.status === "string" ? addrProv.status : null;

  return {
    websiteTitle,
    websiteDescription,
    websiteAddresses: websiteAddresses && websiteAddresses.length > 0 ? websiteAddresses : undefined,
    isMultiLocationHint,
    websiteReachable,
    secondaryCategories: secondaryCategories && secondaryCategories.length > 0 ? secondaryCategories : undefined,
    addressProvenanceStatus,
  };
}

/**
 * Evaluates all final lead acceptance conditions consistently across every
 * discovery route.
 */
export function evaluateUniversalQualityGate(
  input: UniversalQualityGateInput,
): UniversalQualityGateResult {
  // 1. Explicit closed / disqualified business guard
  if (input.closed || input.isDisqualified) {
    return {
      accepted: false,
      category: "disqualified",
      reason: input.closed ? "closed_business" : "disqualified",
    };
  }

  // 2. Phase 2 universal niche relevance gate (primary + secondary Maps categories + website context)
  let nicheEvaluation: NicheRelevanceEvaluation | undefined;
  const requestedNiche = (input.requestedNiche ?? "").trim();
  if (requestedNiche) {
    const hasContext = Boolean(
      input.websiteTitle ||
        input.websiteDescription ||
        input.websiteText ||
        (input.secondaryCategories && input.secondaryCategories.length > 0),
    );
    nicheEvaluation = evaluateNicheRelevance(
      requestedNiche,
      input.category,
      input.name,
      hasContext
        ? {
            websiteTitle: input.websiteTitle ?? null,
            websiteDescription: input.websiteDescription ?? null,
            websiteText: input.websiteText ?? null,
            secondaryCategories: input.secondaryCategories ?? null,
          }
        : undefined,
    );

    if (nicheEvaluation.status === "mismatch") {
      return {
        accepted: false,
        category: "niche_mismatch",
        reason: `niche_mismatch:${nicheEvaluation.reason}`,
        nicheEvaluation,
      };
    }

    const rejectReviewRequired = input.rejectReviewRequiredNiche !== false;
    if (
      rejectReviewRequired &&
      nicheEvaluation.status === "ambiguous" &&
      nicheEvaluation.reviewRequired === true
    ) {
      return {
        accepted: false,
        category: "niche_review_required",
        reason: `niche_ambiguous_review_required:${nicheEvaluation.reason}`,
        nicheEvaluation,
      };
    }
  }

  // 3. Strict rating & review-count policy (rating >= 4.0, confirmed reviews >= 20, fail-closed on unknown/0)
  if (!input.skipQualityCheck) {
    const quality = evaluateLeadQuality(
      {
        rating: input.rating,
        reviews: input.reviews,
        ...(input.reviewCountStatus ? { reviewCountStatus: input.reviewCountStatus } : {}),
      },
      undefined,
      { strictReviews: true },
    );
    if (quality.reject) {
      return {
        accepted: false,
        category: "low_viability",
        reason: quality.reason,
        nicheEvaluation,
      };
    }
  }

  // 4. Cross-source address consistency (preserves legitimate multi-location branches)
  if (input.addressProvenanceStatus === "conflicting") {
    return {
      accepted: false,
      category: "address_conflict",
      reason: "address_conflict:persisted_address_conflict",
      nicheEvaluation,
    };
  }
  const cleanMapsAddr = input.mapsAddress ? (cleanRawAddress(input.mapsAddress) || input.mapsAddress) : null;
  const cleanStoredAddr = input.storedAddress ? (cleanRawAddress(input.storedAddress) || input.storedAddress) : null;
  const primaryBranchAddr = cleanMapsAddr ?? cleanStoredAddr;
  if (primaryBranchAddr || (input.websiteAddresses && input.websiteAddresses.length > 0)) {
    const addrCheck = verifyAddressConsistency({
      mapsAddress: primaryBranchAddr,
      storedAddress: cleanMapsAddr && cleanStoredAddr ? cleanStoredAddr : null,
      websiteAddresses: input.websiteAddresses ? [...input.websiteAddresses] : undefined,
      countryCode: input.countryCode ?? null,
      isMultiLocationHint: Boolean(input.isMultiLocationHint),
    });
    if (addrCheck.status === "conflicting") {
      return {
        accepted: false,
        category: "address_conflict",
        reason: `address_conflict:${addrCheck.reason}`,
        nicheEvaluation,
      };
    }
  }

  // 5. Phase 1 + reachability-aware channel ownership gate
  const requestedChannels = input.requestedChannels ?? [];
  if (requestedChannels.length > 0) {
    const gateEval = evaluateCandidateChannelGate(
      {
        name: input.name,
        email: input.email,
        phone: input.phone,
        instagram: input.instagram,
        website: input.website,
        country_code: input.countryCode ?? null,
        address: cleanMapsAddr ?? cleanStoredAddr,
        field_provenance: input.fieldProvenance ?? null,
        website_reachable: input.websiteReachable ?? null,
      },
      requestedChannels,
      input.channelMatchMode ?? "all",
      { countryCode: input.countryCode ?? null },
    );
    if (!gateEval.satisfied) {
      return {
        accepted: false,
        category: "channel_gate",
        reason: `channel_gate_failed:${gateEval.failures.map((f) => `${f.channel}:${f.status}(${f.reason})`).join(",")}`,
        missingChannels: gateEval.failures.map((f) => f.channel),
        channelFailures: gateEval.failures,
        nicheEvaluation,
      };
    }
  }

  return { accepted: true, nicheEvaluation };
}

export interface PersistedBusinessGateRow {
  id?: string | null;
  name?: string | null;
  category?: string | null;
  address?: string | null;
  email?: string | null;
  phone?: string | null;
  instagram?: string | null;
  website?: string | null;
  signals?: Record<string, unknown> | null;
  field_provenance?: Record<string, unknown> | null;
  raw_data?: Record<string, unknown> | null;
}

export interface PersistedBusinessContextResolver {
  resolve(lead: { place_id?: string | null; fingerprints?: readonly string[] | null }): Promise<PersistedBusinessGateRow | null>;
}

/**
 * Extracts a canonical Google Maps Place ID from a streamed EngineLead
 * (either `lead.place_id` or a `place:` fingerprint). Never guesses from
 * weaker fields like name, website, or phone.
 */
export function extractPlaceIdFromEngineLead(lead: {
  place_id?: string | null;
  fingerprints?: readonly string[] | null;
}): string | null {
  if (typeof lead.place_id === "string" && lead.place_id.trim().length > 0) {
    return lead.place_id.trim();
  }
  if (Array.isArray(lead.fingerprints)) {
    for (const fp of lead.fingerprints) {
      if (typeof fp === "string" && fp.startsWith("place:") && fp.length > "place:".length) {
        return fp.slice("place:".length).trim();
      }
    }
  }
  return null;
}

/**
 * Merges streamed EngineLead gate context with an existing persisted
 * `businesses` row (if found by exact Place ID).
 *
 * - Reuses persisted `signals.contact_audit` website title, description,
 *   website addresses, multi-location hint, and website reachability.
 * - Unions persisted `raw_data.categories` with streamed `lead.categories`.
 * - Preserves persisted `field_provenance` (website ownership/unreachable,
 *   email/IG ownership, address conflict) as base while allowing explicit
 *   streamed provenance entries to overlay.
 * - Never invents evidence when `persistedRow` is null or lacks website data.
 */
export function mergeLeadAndPersistedGateContext(
  lead: Record<string, unknown>,
  persistedRow: PersistedBusinessGateRow | null | undefined,
  leadCategories?: readonly string[] | null,
): ExtractedPersistedGateContext & {
  storedAddress: string | null;
  mergedFieldProvenance: Record<string, unknown> | null;
  effectiveCategory: string | null;
} {
  const leadCtx = extractPersistedBusinessGateContext(lead, leadCategories);
  if (!persistedRow) {
    const rawLeadProv = asRecord(lead.field_provenance);
    return {
      ...leadCtx,
      storedAddress: null,
      mergedFieldProvenance: rawLeadProv,
      effectiveCategory: typeof lead.category === "string" && lead.category.trim() ? lead.category : null,
    };
  }

  const persistedCtx = extractPersistedBusinessGateContext(persistedRow as Record<string, unknown>, null);

  const catSet = new Set<string>();
  for (const c of leadCtx.secondaryCategories ?? []) catSet.add(c);
  for (const c of persistedCtx.secondaryCategories ?? []) catSet.add(c);
  const secondaryCategories = catSet.size > 0 ? Array.from(catSet) : undefined;

  const persistedProv = asRecord(persistedRow.field_provenance);
  const leadProv = asRecord(lead.field_provenance);
  const mergedFieldProvenance =
    persistedProv || leadProv
      ? {
          ...(persistedProv ?? {}),
          ...(leadProv ?? {}),
        }
      : null;

  const storedAddress =
    typeof persistedRow.address === "string" && persistedRow.address.trim().length > 0
      ? persistedRow.address
      : null;

  const effectiveCategory =
    (typeof lead.category === "string" && lead.category.trim().length > 0 ? lead.category : null) ??
    (typeof persistedRow.category === "string" && persistedRow.category.trim().length > 0
      ? persistedRow.category
      : null);

  return {
    websiteTitle: leadCtx.websiteTitle ?? persistedCtx.websiteTitle,
    websiteDescription: leadCtx.websiteDescription ?? persistedCtx.websiteDescription,
    websiteAddresses: leadCtx.websiteAddresses ?? persistedCtx.websiteAddresses,
    isMultiLocationHint: leadCtx.isMultiLocationHint || persistedCtx.isMultiLocationHint,
    websiteReachable:
      leadCtx.websiteReachable !== null ? leadCtx.websiteReachable : persistedCtx.websiteReachable,
    secondaryCategories,
    addressProvenanceStatus: leadCtx.addressProvenanceStatus ?? persistedCtx.addressProvenanceStatus,
    storedAddress,
    mergedFieldProvenance,
    effectiveCategory,
  };
}

const PERSISTED_GATE_SELECT =
  "id, name, category, address, email, phone, instagram, website, signals, field_provenance, raw_data";

/**
 * Per-job cached resolver that looks up existing `businesses` rows by exact
 * indexed `place_id` forms (`businesses_place_id_idx`).
 *
 * - 0 DB queries when the lead has no Place ID.
 * - 0 duplicate DB queries when the same Place ID recurs within the job.
 * - Non-fatal on transient DB error (logs warning and returns null without
 *   caching the transient error).
 */
export function createPersistedBusinessContextResolver(db: {
  from: (table: string) => any;
}): PersistedBusinessContextResolver {
  const cache = new Map<string, PersistedBusinessGateRow | null>();

  return {
    async resolve(lead): Promise<PersistedBusinessGateRow | null> {
      const placeId = extractPlaceIdFromEngineLead(lead);
      if (!placeId) return null;

      const forms = Array.from(expandPlaceIdForms(placeId));
      if (forms.length === 0) return null;

      for (const f of forms) {
        if (cache.has(f)) {
          return cache.get(f) ?? null;
        }
      }

      try {
        const { data, error } = await db
          .from("businesses")
          .select(PERSISTED_GATE_SELECT)
          .in("place_id", forms)
          .limit(1);

        if (error) {
          console.warn(`[universalQualityGate] persisted context lookup error for placeId=${placeId}:`, error.message ?? error);
          return null;
        }

        const row: PersistedBusinessGateRow | null =
          Array.isArray(data) && data.length > 0 ? (data[0] as PersistedBusinessGateRow) : null;
        for (const f of forms) {
          cache.set(f, row);
        }
        return row;
      } catch (err) {
        console.warn(`[universalQualityGate] persisted context lookup threw for placeId=${placeId}:`, err);
        return null;
      }
    },
  };
}

export interface LegacyRouteQualityGateParams {
  lead: {
    name: string;
    category?: string | null;
    categories?: readonly string[] | null;
    rating?: unknown;
    reviews?: unknown;
    address?: string | null;
    email?: string | null;
    phone?: string | null;
    instagram?: string | null;
    website?: string | null;
    place_id?: string | null;
    fingerprints?: readonly string[] | null;
    field_provenance?: Record<string, unknown> | null;
    is_disqualified?: boolean;
    closed?: boolean;
    [key: string]: unknown;
  };
  requestedNiche?: string | null;
  countryCode?: string | null;
  requestedChannels?: string[];
  channelMatchMode?: ChannelMatchMode;
  rejectReviewRequiredNiche?: boolean;
  skipQualityCheck?: boolean;
  persistedContextResolver?: PersistedBusinessContextResolver | null;
}

/**
 * Two-stage universal gate for legacy streaming routes (`discoverJob.ts` and
 * `poolExpandJob.ts`):
 *
 *  Stage 1 (0 DB queries): evaluates `evaluateUniversalQualityGate()` on the
 *    streamed `EngineLead` alone. Rejected candidates exit immediately with
 *    zero DB overhead.
 *  Stage 2 (cached indexed `place_id` lookup): ONLY for candidates that pass
 *    Stage 1 and are about to reach `deliverLead()`, checks whether an
 *    existing `businesses` row already holds persisted website evidence
 *    (`signals.contact_audit`, `raw_data.categories`, `field_provenance`,
 *    `address`) and re-evaluates `evaluateUniversalQualityGate()` with that
 *    merged context. If no persisted row exists, missing website evidence is
 *    treated neutrally and never invents a mismatch.
 */
export async function evaluateLegacyRouteQualityGate(
  params: LegacyRouteQualityGateParams,
): Promise<UniversalQualityGateResult> {
  const { lead } = params;
  const leadRecord = lead as Record<string, unknown>;
  const initialCtx = mergeLeadAndPersistedGateContext(leadRecord, null, lead.categories);

  const stage1 = evaluateUniversalQualityGate({
    requestedNiche: params.requestedNiche,
    name: lead.name,
    category: initialCtx.effectiveCategory,
    secondaryCategories: initialCtx.secondaryCategories,
    websiteTitle: initialCtx.websiteTitle,
    websiteDescription: initialCtx.websiteDescription,
    rating: lead.rating,
    reviews: lead.reviews,
    mapsAddress: lead.address,
    websiteAddresses: initialCtx.websiteAddresses,
    addressProvenanceStatus: initialCtx.addressProvenanceStatus,
    isMultiLocationHint: initialCtx.isMultiLocationHint,
    countryCode: params.countryCode,
    email: lead.email,
    phone: lead.phone,
    instagram: lead.instagram,
    website: lead.website,
    websiteReachable: initialCtx.websiteReachable,
    fieldProvenance: initialCtx.mergedFieldProvenance,
    requestedChannels: params.requestedChannels,
    channelMatchMode: params.channelMatchMode,
    isDisqualified: Boolean(lead.is_disqualified),
    closed: Boolean(lead.closed),
    rejectReviewRequiredNiche: params.rejectReviewRequiredNiche ?? true,
    skipQualityCheck: params.skipQualityCheck,
  });

  if (!stage1.accepted || !params.persistedContextResolver) {
    return stage1;
  }

  const persistedRow = await params.persistedContextResolver.resolve(lead);
  if (!persistedRow) {
    return stage1;
  }

  const mergedCtx = mergeLeadAndPersistedGateContext(leadRecord, persistedRow, lead.categories);
  return evaluateUniversalQualityGate({
    requestedNiche: params.requestedNiche,
    name: lead.name,
    category: mergedCtx.effectiveCategory,
    secondaryCategories: mergedCtx.secondaryCategories,
    websiteTitle: mergedCtx.websiteTitle,
    websiteDescription: mergedCtx.websiteDescription,
    rating: lead.rating,
    reviews: lead.reviews,
    mapsAddress: lead.address,
    storedAddress: mergedCtx.storedAddress,
    websiteAddresses: mergedCtx.websiteAddresses,
    addressProvenanceStatus: mergedCtx.addressProvenanceStatus,
    isMultiLocationHint: mergedCtx.isMultiLocationHint,
    countryCode: params.countryCode,
    email: lead.email,
    phone: lead.phone,
    instagram: lead.instagram,
    website: lead.website,
    websiteReachable: mergedCtx.websiteReachable,
    fieldProvenance: mergedCtx.mergedFieldProvenance,
    requestedChannels: params.requestedChannels,
    channelMatchMode: params.channelMatchMode,
    isDisqualified: Boolean(lead.is_disqualified),
    closed: Boolean(lead.closed),
    rejectReviewRequiredNiche: params.rejectReviewRequiredNiche ?? true,
    skipQualityCheck: params.skipQualityCheck,
  });
}
