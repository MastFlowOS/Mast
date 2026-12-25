import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { countryCodeFrom, parseGeoScope } from "../lib/geo/scope.js";
import type { EngineLead } from "./pythonBridge.js";
import { normalizeDiscoveryNiche, resolveLeadNiche } from "../lib/niches.js";
import { normalizeBusinessCategory } from "../lib/nicheRelevance.js";
import { cleanRawAddress } from "../lib/addressValidation.js";
import { applyRediscoverySuccess, CONFIDENCE_DEFAULT, VERIFICATION_INTERVAL_MS } from "../scoring/confidenceModel.js";
import { buildFieldTrust } from "../scoring/fieldTrust.js";
import { buildContactUpdate } from "./contactMerge.js";
import {
  isValidEmail,
  isValidPhone,
  isValidPhoneForCountry,
  isValidWebsite,
  sanitizeLeadContacts,
} from "../lib/leadValidation.js";
import { normalizeInstagram } from "../lib/instagram.js";
import type { Json } from "../types/database.types.js";
import { buildDedupWasteLogFields, logDedupWasteDecision } from "../lib/dedupWasteAudit.js";
import { recordServiceNeedGateObservation } from "../discovery/serviceNeedGate.js";

export type DeliveryContext = {
  /** null for background pool.expand jobs that aren't attached to a user */
  userId: string | null;
  professionSlug: string | null;
  discoveryMode: "live" | "instant_pool" | "instant_pool_ranked";
  scrapeJobId: string;
  /** snapshot from business_opportunity_scores, set only for instant_pool_ranked deliveries */
  opportunityScore?: number | null;
  /**
   * Plan limits, needed by insertLeadForUser to atomically reserve usage
   * (see migrations/005_usage_hardening.sql::try_increment_lead_usage).
   * Required whenever userId is set — a delivery attached to a user must
   * always know what it's allowed to charge against.
   */
  dailyLimit?: number;
  monthlyLimit?: number;
  discoveryPlanId?: string;
  countryCode?: string | null;
};

export type DeliveryResult = {
  businessId: string;
  /** false when this business already existed for this user (no credit charged) */
  wasNewForUser: boolean;
  /** true when this business WOULD have been new, but the user is out of daily/monthly credit */
  limitReached?: boolean;
};

/**
 * Optional per-delivery extras for insertLeadForUser()/toLeadRow().
 * `discoveryNiche` is the single niche the discovery request selected that
 * produced this business for this user. It takes precedence over
 * `business.niche` (which can be null or another niche's tag) when the CRM
 * row is written.
 */
export type LeadRowExtra = {
  igFollowers?: string | null;
  igBio?: string | null;
  igLastPost?: string | null;
  discoveryNiche?: string | null;
  category?: string | null;
  opportunityReason?: string | null;
  opportunityAuditStatus?: string | null;
  opportunityScoreSource?: string | null;
  countryCode?: string | null;
};

export type PoolBusiness = {
  id: string;
  name: string;
  niche: string | null;
  category?: string | null;
  address: string | null;
  website: string | null;
  email: string | null;
  phone: string | null;
  instagram: string | null;
  linkedin?: string | null;
  country_code?: string | null;
};

function extractSignals(lead: EngineLead) {
  // Everything scoring needs that doesn't have its own column — kept as a
  // jsonb bag rather than growing the businesses table schema every time a
  // new signal matters to the Opportunity Score.
  //
  // A2 fix: this used to mix genuinely-populated fields with structurally
  // dead ones (`growth_signals` was always null/undefined — see audit C3 —
  // and `legacy_lead_score`/`legacy_tier` duplicated Part 1's own generic
  // score for a "comparison" that was never actually read anywhere). Now:
  //  - `growth_signals` is real (site_crawler.py's cheap hiring/new-location
  //    detection) and only present when actually detected.
  //  - `legacy_lead_score`/`legacy_tier` are still captured (Part 1's score
  //    still runs on every scrape and dropping the read silently would lose
  //    debugging signal), but explicitly labeled below as deprecated/
  //    comparison-only — see audit Q3. Removing Part 1's own scoring pass
  //    entirely is flagged as future work in the deliverables doc, since
  //    other Part 1 internals (viability gating, chain/cannabis gating)
  //    still depend on it running.
  return {
    tech_stack: lead.tech_stack,
    linkedin: lead.linkedin || null, // superseded by businesses.linkedin column (C4) — kept here too for signals-shaped readers
    ig_activity: lead.ig_activity,
    ig_legitimacy: lead.ig_legitimacy,
    ig_last_post_days: lead.ig_last_post_days,
    owner_responds_to_reviews: lead.owner_responds_to_reviews,
    // Other channels the engine extracted that have no column of their own.
    ...(lead.whatsapp || lead.messenger || lead.telegram || lead.contact_form_url
      ? {
          contact_channels: {
            whatsapp: lead.whatsapp || null,
            messenger: lead.messenger || null,
            telegram: lead.telegram || null,
            contact_form_url: lead.contact_form_url || null,
          },
        }
      : {}),
    growth_signals: lead.growth_signals && Object.keys(lead.growth_signals).length > 0 ? lead.growth_signals : null,
    seo: lead.seo ?? null,
    blog: lead.blog ?? null,
    is_google_verified: lead.is_google_verified,
    multi_location: lead.multi_location,
    has_popular_times: lead.has_popular_times,
    price_range: lead.price_range,
    _deprecated_legacy_lead_score: lead.score, // Q3: Part 1's non-Opportunity score, comparison-only, never surfaced to users
    _deprecated_legacy_tier: lead.tier,
  };
}

/**
 * Finds an existing business by fingerprint overlap, using the exact
 * fingerprint set the engine itself computed (storage/dedup.py). No
 * normalization is reimplemented here — we only ever compare fingerprint
 * strings the engine produced.
 */
/**
 * The ISO country to store on a business row. Order: the country the
 * provider was asked to search (stamped on the lead by runEngineQuery), then
 * the engine's own echo, then — only when the request named exactly one
 * country and nothing else — that country. Otherwise null (unknown): a
 * continent-wide request must never fabricate a country.
 */
/**
 * Strict fail-closed policy:
 * Offline/legacy test fallback is permitted ONLY when NODE_ENV is explicitly "development" or "test".
 * For "production", missing (unset), empty, "staging", or any unexpected environment,
 * atomic RPC failure must produce a hard failure.
 */
export function isLegacyFallbackPermitted(): boolean {
  const env = process.env.NODE_ENV;
  return env === "test" || env === "development";
}

export function resolveLeadCooldownDays(): number {
  const raw = Number(process.env.LEAD_COOLDOWN_DAYS);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 15;
}

export function resolveLeadCooldownMaxUsers(): number {
  const raw = Number(process.env.LEAD_COOLDOWN_MAX_USERS);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 5;
}

export function normalizeCooldownProfessionSlug(professionSlug: string | null | undefined): string {
  const trimmed = typeof professionSlug === "string" ? professionSlug.trim() : "";
  return trimmed.length > 0 ? trimmed : "__global__";
}

export function resolveBusinessCountryCode(lead: EngineLead, region: string): string | null {
  const direct = countryCodeFrom(lead.country_code) ?? countryCodeFrom(lead.country);
  if (direct) return direct;
  const scope = parseGeoScope(region);
  if (!scope.global && scope.continents.length === 0 && scope.countries.length === 1) {
    return scope.countries[0].code;
  }
  return null;
}

async function findExistingBusiness(fingerprints: string[]) {
  if (fingerprints.length === 0) return null;

  const { data, error } = await supabaseAdmin
    .from("businesses")
    .select("id, confidence, niche, country_code, website, email, phone, instagram, facebook, emails, phones")
    .overlaps("fingerprints", fingerprints)
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data;
}

/**
 * Phase S1 — pure observability hook. Fires right after the corresponding
 * database write actually succeeds; never changes what gets written or
 * whether it's written. Callers that don't care (existing call sites) just
 * omit it — see src/lib/pipelineTrace.ts for what consumes this.
 */
export type DeliveryStage = "BUSINESS_UPSERTED" | "LEAD_INSERTED";

export async function upsertBusinessFromEngineLead(
  lead: EngineLead,
  region: string,
  onStage?: (stage: DeliveryStage) => void,
  /**
   * Phase 3C-4A — instrumentation only, see src/lib/dedupWasteAudit.ts.
   * Optional so every existing call site keeps compiling unchanged; when
   * omitted the log line simply carries scrapeJobId=null.
   */
  scrapeJobId?: string | null,
) {
  // Phase 7.1: Try atomic database-backed identity resolution first
  const placeId = lead.place_id || (lead.fingerprints?.find((fp: string) => fp.startsWith("place:"))?.slice("place:".length)) || null;
  const fingerprints = lead.fingerprints ?? [];

  try {
    const { data: rpcData, error: rpcError } = await (supabaseAdmin as any).rpc("upsert_business_from_fingerprints", {
      p_name: lead.name || "Unnamed Business",
      p_category: lead.category || null,
      p_niche: normalizeDiscoveryNiche(lead.niche),
      p_query_used: lead.query || null,
      p_region: region || lead.region || null,
      p_country_code: resolveBusinessCountryCode(lead, region),
      p_address: lead.address || null,
      p_website: lead.website || null,
      p_email: lead.email || null,
      p_phone: lead.phone || null,
      p_instagram: lead.instagram || null,
      p_facebook: lead.facebook || null,
      p_linkedin: lead.linkedin || null,
      p_emails: lead.emails ?? [],
      p_phones: lead.phones ?? [],
      p_field_provenance: buildFieldTrust(lead),
      p_website_is_weak: lead.website_is_weak ?? null,
      p_ssl_valid: lead.ssl_valid ?? null,
      p_load_time_ms: lead.load_time_ms ?? null,
      p_seo: lead.seo ?? {},
      p_blog: lead.blog ?? {},
      p_reviews_count:
        typeof lead.reviews === "number" && lead.reviews > 0
          ? lead.reviews
          : typeof lead.review_count === "number" && lead.review_count > 0
            ? lead.review_count
            : null,
      p_reviews_rating: lead.rating ?? null,
      p_has_photos: Boolean(lead.has_photos),
      p_is_disqualified: Boolean(lead.is_disqualified),
      p_signals: extractSignals(lead) as Json,
      p_raw_data: lead as unknown as Json,
      p_fingerprints: fingerprints,
      p_place_id: placeId,
    });

    if (!rpcError && rpcData && rpcData.length > 0) {
      const outcome = rpcData[0];
      if (outcome.action === "ambiguous") {
        const idList = outcome.ambiguous_ids?.join(", ") || "unknown";
        console.warn(`[deliverLead] ambiguous business match for candidate "${lead.name}" (IDs: ${idList})`);
        throw new Error(`Ambiguous business match for candidate "${lead.name}": uncertain branch identity or matched multiple business IDs (${idList})`);
      }

      const isExisting = outcome.action === "updated";
      logDedupWasteDecision(
        buildDedupWasteLogFields({
          scrapeJobId,
          pipelineId: lead._pipeline_id ?? null,
          fingerprints: lead.fingerprints,
          existingBusiness: isExisting,
          isGlobalBusinessMatch: isExisting,
          rejectionReason: isExisting ? "existing_business_match" : null,
          website: lead.website,
          instagram: lead.instagram,
          email: lead.email,
          phone: lead.phone,
          emails: lead.emails,
          phones: lead.phones,
        }),
      );

      onStage?.("BUSINESS_UPSERTED");
      return outcome.business_id as string;
    }

    if (rpcError) {
      const errMsg = rpcError.message || String(rpcError);
      // In production, unset, empty, staging, or unexpected environments, never fall back.
      if (!isLegacyFallbackPermitted()) {
        throw new Error(`[deliverLead] Fail-closed atomic upsert RPC failed (NODE_ENV=${process.env.NODE_ENV ?? "unset"}): ${errMsg} (code: ${rpcError.code || "unknown"})`);
      }
      if (!errMsg.includes("does not exist") && !errMsg.includes("function") && !errMsg.includes("unsupported rpc") && rpcError.code !== "42883") {
        throw rpcError;
      }
    }
  } catch (rpcErr) {
    if (!isLegacyFallbackPermitted()) {
      throw rpcErr instanceof Error ? rpcErr : new Error(String(rpcErr));
    }
    const errMsg = rpcErr instanceof Error ? rpcErr.message : String(rpcErr);
    if (!errMsg.includes("does not exist") && !errMsg.includes("function") && !errMsg.includes("unsupported rpc") && (rpcErr as any)?.code !== "42883") {
      throw rpcErr;
    }
  }

  // Strict fail-closed guard: never proceed to legacy fallback outside of explicit development/test.
  if (!isLegacyFallbackPermitted()) {
    throw new Error(`[deliverLead] Atomic upsert failed: empty response from upsert_business_from_fingerprints (NODE_ENV=${process.env.NODE_ENV ?? "unset"})`);
  }

  // Fallback for environments where migration 047 is not yet active (e.g. offline unit test harnesses):
  const existing = await findExistingBusiness(lead.fingerprints);

  // Phase 3C-4A — pure observability: logs the final duplicate decision
  // exactly as it already stands. Never moves the check, never changes
  // acceptance. See src/lib/dedupWasteAudit.ts for field definitions and
  // the enrichment-completion proxy's known limitation.
  logDedupWasteDecision(
    buildDedupWasteLogFields({
      scrapeJobId,
      pipelineId: lead._pipeline_id ?? null,
      fingerprints: lead.fingerprints,
      existingBusiness: Boolean(existing),
      isGlobalBusinessMatch: Boolean(existing),
      rejectionReason: existing ? "existing_business_match" : null,
      website: lead.website,
      instagram: lead.instagram,
      email: lead.email,
      phone: lead.phone,
      emails: lead.emails,
      phones: lead.phones,
    }),
  );

  if (existing) {
    // Phase 7: naturally turning up again in a normal search IS a
    // successful lightweight verification — per the product requirement,
    // this should extend the verification window exactly like a real
    // verification job would, so businesses under constant organic
    // search traffic never need a full re-crawl at all.
    const nextConfidence = applyRediscoverySuccess(existing.confidence ?? CONFIDENCE_DEFAULT);
    await supabaseAdmin
      .from("businesses")
      .update({
        last_verified_at: new Date().toISOString(),
        verification_due_at: new Date(Date.now() + VERIFICATION_INTERVAL_MS).toISOString(),
        last_verification_kind: "rediscovery",
        confidence: nextConfidence,
        // Fill-only: a business first stored without a niche (before the
        // engine result was stamped with the requested niche) gets the tag
        // it was just rediscovered under, so pool_lookup's niche filter can
        // find it. An existing niche is never overwritten.
        ...(!normalizeDiscoveryNiche(existing.niche) && normalizeDiscoveryNiche(lead.niche)
          ? { niche: normalizeDiscoveryNiche(lead.niche) }
          : {}),
        // Same fill-only rule for the country: a business stored before
        // country_code existed gets its country the first time it is
        // rediscovered under a known one, so country-scoped pool lookups can
        // find it. A known country is never overwritten.
        ...(!existing.country_code && resolveBusinessCountryCode(lead, region)
          ? { country_code: resolveBusinessCountryCode(lead, region) }
          : {}),
        // C4/C5 fix: a rediscovery is a fresh crawl too — refresh these
        // fields rather than leaving them stuck at whatever the first
        // discovery happened to find, exactly like refreshedFields does in
        // verificationJob.ts's success path.
        ...(lead.linkedin ? { linkedin: lead.linkedin } : {}),
        // Contact fields: fill-only for the singular columns and MERGE for the
        // arrays (see contactMerge.ts) — previously the arrays were replaced
        // wholesale and email/phone/instagram/website were never refreshed.
        ...buildContactUpdate(existing, lead, { countryCode: resolveBusinessCountryCode(lead, region) }),
        ...(((existing as any).reviews_count == null || (existing as any).reviews_count <= 0) &&
        typeof lead.reviews === "number" &&
        lead.reviews > 0
          ? { reviews_count: lead.reviews }
          : {}),
        ...(lead.field_provenance ? { field_provenance: buildFieldTrust(lead) } : {}),
        ...(lead.website_is_weak != null ? { website_is_weak: lead.website_is_weak } : {}),
        ...(lead.ssl_valid !== undefined ? { ssl_valid: lead.ssl_valid } : {}),
        ...(lead.load_time_ms != null ? { load_time_ms: lead.load_time_ms } : {}),
        ...(lead.seo ? { seo: lead.seo } : {}),
        ...(lead.blog ? { blog: lead.blog } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id);

    onStage?.("BUSINESS_UPSERTED");
    return existing.id as string;
  }

  const { data: inserted, error } = await supabaseAdmin
    .from("businesses")
    .insert({
      name: lead.name,
      category: lead.category,
      niche: normalizeDiscoveryNiche(lead.niche),
      query_used: lead.query,
      region: region || lead.region,
      country_code: resolveBusinessCountryCode(lead, region),
      address: lead.address,
      website: lead.website || null,
      email: lead.email || null,
      phone: lead.phone || null,
      instagram: lead.instagram || null,
      facebook: lead.facebook || null,
      // C4 fix: LinkedIn now gets a real column instead of living only in
      // the `signals` jsonb bag where nothing ever read it.
      linkedin: lead.linkedin || null,
      // C5 fix: preserve every contact found, not just the single "best" pick.
      emails: lead.emails ?? [],
      phones: lead.phones ?? [],
      // Priority 2/3 fix: per-field source attribution + confidence.
      field_provenance: buildFieldTrust(lead),
      // O2 fix: single source of truth for "weak site" comes from the
      // engine (utils/parsing.py::is_weak_site), not a re-implemented list.
      website_is_weak: lead.website_is_weak ?? null,
      ssl_valid: lead.ssl_valid ?? null,
      load_time_ms: lead.load_time_ms ?? null,
      seo: lead.seo ?? {},
      blog: lead.blog ?? {},
      reviews_count:
        typeof lead.reviews === "number" && lead.reviews > 0
          ? lead.reviews
          : typeof lead.review_count === "number" && lead.review_count > 0
            ? lead.review_count
            : null,
      reviews_rating: lead.rating,
      has_photos: lead.has_photos,
      is_disqualified: Boolean(lead.is_disqualified),
      last_verification_kind: "full",
      signals: extractSignals(lead) as Json,
      raw_data: lead as unknown as Json,
      fingerprints: lead.fingerprints,
    })
    .select("id")
    .single();

  if (error) throw error;

  onStage?.("BUSINESS_UPSERTED");
  return inserted.id as string;
}

export function toLeadRow(
  business: PoolBusiness,
  ctx: DeliveryContext,
  extra: LeadRowExtra = {},
) {
  const effectiveCountry = extra.countryCode ?? ctx.countryCode ?? business.country_code ?? null;
  const cleanIg = normalizeInstagram(business.instagram)?.profileUrl ?? null;
  const cleanEmail = isValidEmail(business.email) ? business.email!.trim().toLowerCase() : null;
  const cleanPhone = (effectiveCountry ? isValidPhoneForCountry(business.phone, effectiveCountry) : isValidPhone(business.phone))
    ? business.phone!.trim()
    : null;
  const cleanWebsite = isValidWebsite(business.website) ? business.website!.trim() : null;

  return {
    user_id: ctx.userId,
    business_id: business.id,
    profession_slug: ctx.professionSlug,
    opportunity_score: ctx.opportunityScore ?? null,
    ...(extra.opportunityReason ? { opportunity_reason: extra.opportunityReason } : {}),
    ...(extra.opportunityAuditStatus ? { opportunity_audit_status: extra.opportunityAuditStatus } : {}),
    ...(extra.opportunityScoreSource
      ? { opportunity_score_source: extra.opportunityScoreSource }
      : ctx.opportunityScore != null
        ? { opportunity_score_source: "baseline_v2" }
        : {}),
    discovery_mode: ctx.discoveryMode,
    scrape_job_id: ctx.scrapeJobId || null,
    credit_charged: true,

    business_name: business.name,
    instagram_handle: cleanIg,
    linkedin_handle: business.linkedin || null,
    email: cleanEmail,
    website: cleanWebsite,
    phone: cleanPhone,
    niche: resolveLeadNiche(extra.discoveryNiche, business.niche),
    category: normalizeBusinessCategory(extra.category ?? business.category),
    location: cleanRawAddress(business.address) || business.address || null,
    status: "new",
    ig_followers: extra.igFollowers ?? null,
    ig_bio: extra.igBio ?? null,
    ig_last_post: extra.igLastPost ?? null,
    source: `discover_${ctx.discoveryMode}`,
  };
}

export type CreditRefundReason = "insert_failed" | "insert_threw" | "duplicate_race";

/**
 * Releases the credit reserved for a lead that was NOT actually delivered.
 * Every refund carries a reason and is logged, and the RPC's `{ error }`
 * result is checked (it used to be ignored, so a failed refund silently kept
 * the user's credit). One retry, then a loud error line naming the user and
 * reason so the leak is auditable instead of invisible.
 */
export async function refundLeadUsage(
  ctx: Pick<DeliveryContext, "userId" | "dailyLimit" | "monthlyLimit">,
  reason: CreditRefundReason,
): Promise<boolean> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { error } = await supabaseAdmin.rpc("try_increment_lead_usage", {
        p_user_id: ctx.userId as string,
        p_daily_limit: ctx.dailyLimit as number,
        p_monthly_limit: ctx.monthlyLimit as number,
        p_count: -1,
      });
      if (!error) {
        console.info(`[credits] refund user=${ctx.userId} count=1 reason=${reason}`);
        return true;
      }
      lastError = error;
    } catch (err) {
      lastError = err;
    }
  }
  console.error(
    `[credits] REFUND FAILED user=${ctx.userId} count=1 reason=${reason} — credit may be over-counted:`,
    lastError,
  );
  return false;
}

/**
 * Inserts the CRM row (`leads`) linking a user to a business already in the
 * Global Lead Pool, charging a credit only if this is genuinely new for
 * this user. Shared by:
 *  - deliverLead() below, right after a fresh scrape upserts the business
 *  - poolLookup.ts (Phase 3), which finds an existing business and never
 *    touches the scraper at all
 * so "what it means to deliver an opportunity to a user" is defined once.
 *
 * PHASE 5 hardening: credit is reserved atomically (row-locked, see
 * migrations/005_usage_hardening.sql) BEFORE the CRM row is inserted, so a
 * long-running Live Discovery job — or two concurrent requests — can never
 * jointly deliver more than the plan actually allows. The unique
 * (user_id, business_id) index remains a second line of defense for the
 * rare race between the pre-check and the insert; if it fires, the
 * reservation is refunded so the user isn't charged for a duplicate.
 */
export async function insertLeadForUser(
  business: PoolBusiness,
  ctx: DeliveryContext,
  extra?: LeadRowExtra,
  onStage?: (stage: DeliveryStage) => void,
): Promise<DeliveryResult> {
  if (!ctx.userId) {
    return { businessId: business.id, wasNewForUser: false };
  }
  if (ctx.dailyLimit == null || ctx.monthlyLimit == null) {
    throw new Error("insertLeadForUser: dailyLimit/monthlyLimit are required when userId is set");
  }

  // Phase 7.1: Try atomic database delivery & billing RPC first
  try {
    const leadRow = toLeadRow(business, ctx, extra);
    const { data, error } = await (supabaseAdmin as any).rpc("deliver_lead_for_user", {
      p_user_id: ctx.userId,
      p_business_id: business.id,
      p_lead_row: {
        ...leadRow,
        cooldown_days: resolveLeadCooldownDays(),
        cooldown_max_users: resolveLeadCooldownMaxUsers(),
      },
      p_daily_limit: ctx.dailyLimit,
      p_monthly_limit: ctx.monthlyLimit,
      p_discovery_plan_id: ctx.discoveryPlanId ?? null,
    });

    if (!error && data && data.length > 0) {
      const res = data[0];
      if (res.status === "delivered") {
        const sourceLabel =
          ctx.discoveryMode === "live"
            ? "Live Discovery"
            : ctx.discoveryMode === "instant_pool_ranked"
              ? "Instant Discovery (Opportunity-ranked)"
              : "Instant Discovery";

        if (res.lead_id) {
          const { error: activityError } = await supabaseAdmin.from("lead_activities").insert({
            lead_id: res.lead_id,
            user_id: ctx.userId,
            type: "opportunity_discovered",
            timestamp: new Date().toISOString(),
            content: `Opportunity discovered via ${sourceLabel}.`,
          });
          if (activityError) {
            console.error("[deliverLead] failed to seed lead_activities:", activityError.message);
          }
        }

        onStage?.("LEAD_INSERTED");
        return { businessId: business.id, wasNewForUser: true };
      }
      if (res.status === "duplicate") {
        return { businessId: business.id, wasNewForUser: false };
      }
      if (res.status === "plan_limit_reached" || res.status === "credit_limit_reached") {
        return { businessId: business.id, wasNewForUser: false, limitReached: true };
      }
    }

    if (error) {
      const errMsg = error.message || String(error);
      // In production, unset, empty, staging, or unexpected environments, never fall back.
      if (!isLegacyFallbackPermitted()) {
        throw new Error(`[deliverLead] Fail-closed atomic lead delivery RPC failed (NODE_ENV=${process.env.NODE_ENV ?? "unset"}): ${errMsg} (code: ${error.code || "unknown"})`);
      }
      if (!errMsg.includes("does not exist") && !errMsg.includes("function") && !errMsg.includes("unsupported rpc") && error.code !== "42883") {
        throw error;
      }
    }
  } catch (rpcErr) {
    if (!isLegacyFallbackPermitted()) {
      throw rpcErr instanceof Error ? rpcErr : new Error(String(rpcErr));
    }
    const errMsg = rpcErr instanceof Error ? rpcErr.message : String(rpcErr);
    if (!errMsg.includes("does not exist") && !errMsg.includes("function") && !errMsg.includes("unsupported rpc") && (rpcErr as any)?.code !== "42883") {
      throw rpcErr;
    }
  }

  // Strict fail-closed guard: never proceed to legacy fallback outside of explicit development/test.
  if (!isLegacyFallbackPermitted()) {
    throw new Error(`[deliverLead] Atomic lead delivery failed: empty response from deliver_lead_for_user (NODE_ENV=${process.env.NODE_ENV ?? "unset"})`);
  }

  // Fallback for environments without migration 047 (e.g. offline unit test harnesses):
  // Skip the reservation entirely for a business this user already has —
  // avoids charging-then-refunding on the common case (re-discovering the
  // same business across requests), not just the rare race.
  const { data: existing, error: existingErr } = await supabaseAdmin
    .from("leads")
    .select("id")
    .eq("user_id", ctx.userId)
    .eq("business_id", business.id)
    .maybeSingle();
  if (existingErr) throw existingErr;
  if (existing) {
    return { businessId: business.id, wasNewForUser: false };
  }

  const professionKey = normalizeCooldownProfessionSlug(ctx.professionSlug);
  try {
    const { data: activeCooldown } = await (supabaseAdmin as any)
      .from("business_profession_cooldowns")
      .select("cooldown_until")
      .eq("business_id", business.id)
      .eq("profession_slug", professionKey)
      .maybeSingle();
    if (activeCooldown?.cooldown_until && Date.parse(activeCooldown.cooldown_until) > Date.now()) {
      return { businessId: business.id, wasNewForUser: false };
    }
  } catch {
    // Non-fatal in minimal test doubles
  }

  // The request cap must be atomic too: many independent city workers can
  // discover at once, but together they cannot exceed the requested count.
  let planSlotReserved = false;
  if (ctx.discoveryPlanId) {
    const { data: claimed, error: claimError } = await (supabaseAdmin as any)
      .rpc("claim_discovery_delivery", { p_plan_id: ctx.discoveryPlanId });
    if (claimError) throw claimError;
    if (!claimed) return { businessId: business.id, wasNewForUser: false, limitReached: true };
    planSlotReserved = true;
  }

  const { data: reservation, error: reserveError } = await supabaseAdmin
    .rpc("try_increment_lead_usage", {
      p_user_id: ctx.userId,
      p_daily_limit: ctx.dailyLimit,
      p_monthly_limit: ctx.monthlyLimit,
      p_count: 1,
    })
    .single();
  if (reserveError) throw reserveError;
  if (!(reservation as { allowed: boolean }).allowed) {
    if (planSlotReserved) await (supabaseAdmin as any).rpc("release_discovery_delivery", { p_plan_id: ctx.discoveryPlanId });
    return { businessId: business.id, wasNewForUser: false, limitReached: true };
  }

  let insertedLead: { id: any } | null = null;
  let error: { message: string } | null = null;
  try {
    const res = await supabaseAdmin
      .from("leads")
      .insert(toLeadRow(business, ctx, extra))
      .select("id")
      .maybeSingle(); // null (not an error) if the unique (user_id, business_id) index rejected a dup
    insertedLead = (res.data as { id: any } | null) ?? null;
    error = res.error as { message: string } | null;
  } catch (thrown) {
    // The insert itself threw (network/driver). The reservation was already
    // made, so it must be released before the error propagates.
    await refundLeadUsage(ctx, "insert_threw");
    if (planSlotReserved) await (supabaseAdmin as any).rpc("release_discovery_delivery", { p_plan_id: ctx.discoveryPlanId });
    throw thrown;
  }

  if (error && !error.message.includes("duplicate key")) {
    // Insert failed for a real reason — refund the reservation, we didn't
    // actually deliver anything.
    await refundLeadUsage(ctx, "insert_failed");
    if (planSlotReserved) await (supabaseAdmin as any).rpc("release_discovery_delivery", { p_plan_id: ctx.discoveryPlanId });
    throw error;
  }

  const wasNewForUser = Boolean(insertedLead);

  if (!wasNewForUser) {
    // Lost the race between the existence check above and this insert —
    // someone else delivered this exact business to this user in between.
    // Refund the reservation we just made; it was never actually used.
    await refundLeadUsage(ctx, "duplicate_race");
    if (planSlotReserved) await (supabaseAdmin as any).rpc("release_discovery_delivery", { p_plan_id: ctx.discoveryPlanId });
    return { businessId: business.id, wasNewForUser: false };
  }

  try {
    const cooldownDays = resolveLeadCooldownDays();
    const maxUsers = resolveLeadCooldownMaxUsers();
    const windowMs = cooldownDays * 24 * 60 * 60 * 1000;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const { data: existingBpc } = await (supabaseAdmin as any)
      .from("business_profession_cooldowns")
      .select("delivery_count, window_started_at, cooldown_until")
      .eq("business_id", business.id)
      .eq("profession_slug", professionKey)
      .maybeSingle();

    if (!existingBpc) {
      await (supabaseAdmin as any).from("business_profession_cooldowns").insert({
        business_id: business.id,
        profession_slug: professionKey,
        delivery_count: 1,
        window_started_at: nowIso,
        cooldown_until: 1 >= maxUsers ? new Date(nowMs + windowMs).toISOString() : null,
        updated_at: nowIso,
      });
    } else {
      const windowExpired =
        (existingBpc.cooldown_until && Date.parse(existingBpc.cooldown_until) <= nowMs) ||
        (existingBpc.window_started_at && Date.parse(existingBpc.window_started_at) <= nowMs - windowMs);
      const nextCount = windowExpired ? 1 : (Number(existingBpc.delivery_count) || 0) + 1;
      const nextCooldownUntil = nextCount >= maxUsers ? new Date(nowMs + windowMs).toISOString() : null;
      await (supabaseAdmin as any)
        .from("business_profession_cooldowns")
        .update({
          delivery_count: nextCount,
          window_started_at: windowExpired ? nowIso : existingBpc.window_started_at,
          cooldown_until: nextCooldownUntil,
          updated_at: nowIso,
        })
        .eq("business_id", business.id)
        .eq("profession_slug", professionKey);
    }
  } catch {
    // Non-fatal in minimal test doubles
  }

  // Seed one timeline event so the CRM/Relationships view isn't empty the
  // moment a real opportunity lands — the existing UI already reads
  // `lead_activities` for this. This states what actually happened
  // (how/when it was found), not a fabricated AI analysis — that's
  // Phase 8's job, on top of this same table.
  const sourceLabel =
    ctx.discoveryMode === "live"
      ? "Live Discovery"
      : ctx.discoveryMode === "instant_pool_ranked"
        ? "Instant Discovery (Opportunity-ranked)"
        : "Instant Discovery";

  const { error: activityError } = await supabaseAdmin.from("lead_activities").insert({
    lead_id: insertedLead!.id,
    user_id: ctx.userId,
    type: "opportunity_discovered",
    timestamp: new Date().toISOString(),
    content: `Opportunity discovered via ${sourceLabel}.`,
  });
  if (activityError) {
    // Non-fatal — the lead itself was already delivered and charged
    // correctly; a missing timeline entry shouldn't fail the delivery.
    console.error("[deliverLead] failed to seed lead_activities:", activityError.message);
  }

  onStage?.("LEAD_INSERTED");
  return { businessId: business.id, wasNewForUser };
}

/**
 * Writes one engine lead into the Global Lead Pool, and — if this delivery
 * is attached to a user (i.e. not a background pool.expand job) — into that
 * user's CRM (`leads`), charging a credit only if they haven't already
 * received this exact business (enforced by the DB-level unique index from
 * migration 001, not just this check — this is belt-and-suspenders against
 * races between concurrent deliveries).
 *
 * `businessId`, if provided, is used as-is instead of re-upserting the lead
 * into `businesses`. Audit Broken #4 fix: a caller that already resolved
 * the business earlier in the same request (e.g. handleDiscoveryTask,
 * which upserts up front so it has an id to enqueue enrichment/scoring
 * against before the delivery decision is even made) used to have this
 * function upsert the SAME lead again unconditionally. For a
 * freshly-inserted business, that second upsert's findExistingBusiness()
 * would find the row the first upsert just created and take the "already
 * exists" branch — applying a +confidence "rediscovery" bump meant for a
 * business turning up again in a later, independent search, on every
 * single freshly-discovered business, plus one wasted DB round-trip per
 * delivered lead.
 */
export async function deliverLead(
  lead: EngineLead,
  ctx: DeliveryContext,
  region: string,
  businessId?: string,
  onStage?: (stage: DeliveryStage) => void,
): Promise<DeliveryResult> {
  const countryCode = resolveBusinessCountryCode(lead, region);
  sanitizeLeadContacts(lead, countryCode);
  const resolvedBusinessId = businessId ?? (await upsertBusinessFromEngineLead(lead, region, onStage, ctx.scrapeJobId));

  try {
    recordServiceNeedGateObservation(lead, ctx, resolvedBusinessId);
  } catch {
    // Non-fatal — telemetry failure must never interrupt delivery
  }

  return insertLeadForUser(
    {
      id: resolvedBusinessId,
      name: lead.name,
      niche: lead.niche || null,
      category: normalizeBusinessCategory(lead.category),
      address: lead.address || null,
      website: lead.website || null,
      email: lead.email || null,
      phone: lead.phone || null,
      instagram: lead.instagram || null,
      linkedin: lead.linkedin || null,
      country_code: countryCode,
    },
    ctx,
    {
      igFollowers: lead.ig_followers != null ? String(lead.ig_followers) : null,
      igBio: lead.ig_bio || null,
      igLastPost: lead.ig_last_post_days != null ? `${lead.ig_last_post_days}d ago` : null,
      // The lead's niche is the request-attributed one (stamped by
      // runEngineQuery); passed explicitly so it outranks the business tag.
      discoveryNiche: normalizeDiscoveryNiche(lead.niche),
      category: normalizeBusinessCategory(lead.category),
      countryCode,
    },
    onStage,
  );
}
