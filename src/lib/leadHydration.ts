/**
 * src/lib/leadHydration.ts
 *
 * Canonical business-to-lead projection and hydration helpers shared between
 * the authoritative backend read API (`GET /v1/leads`, `GET /v1/leads/:leadId`)
 * and frontend consumers (`src/lib/api.ts`).
 *
 * Security & Integrity Guarantees:
 * - Strictly allowlists sanitized provenance fields (status, confidence, reason,
 *   verifiedAt) — never exposes raw `field_provenance`, `signals`, or `raw_data`.
 * - Preserves `businesses` as authoritative for business identity, branch
 *   metadata (Place ID, address, city, region, countryCode, rating, reviewsCount,
 *   secondaryCategories), current contacts, website reachability, address status,
 *   and disqualification/archive state.
 * - Preserves `leads` as authoritative for user-specific CRM relationship state
 *   (status, notes, tags, priority, followUpAt, lastContactedAt, assignedTo,
 *   estimatedValue, opportunity score/audit snapshot, ownerProfile, timestamps).
 * - Missing values always remain `null` (never fabricated or inferred).
 */

export type PersistedChannelStatus =
  | "verified"
  | "partially_verified"
  | "unverified"
  | "conflicting"
  | "invalid"
  | "missing";

const VALID_CHANNEL_STATUSES = new Set<PersistedChannelStatus>([
  "verified",
  "partially_verified",
  "unverified",
  "conflicting",
  "invalid",
  "missing",
]);

export interface SanitizedChannelProvenance {
  status: PersistedChannelStatus | null;
  confidence: number | null;
  reason: string | null;
  verifiedAt: string | null;
}

export interface LeadContactProvenance {
  email: SanitizedChannelProvenance | null;
  phone: SanitizedChannelProvenance | null;
  instagram: SanitizedChannelProvenance | null;
  website: SanitizedChannelProvenance | null;
  address: SanitizedChannelProvenance | null;
}

export interface HydratedBusinessFields {
  /** Google Maps canonical branch Place ID from `businesses.place_id`. */
  placeId: string | null;
  /** Deduplicated list of categories from `businesses.raw_data.categories`. */
  secondaryCategories: string[] | null;
  /** Authoritative street/branch address (`businesses.address` fallback `leads.location`). */
  address: string | null;
  /** Structured city from `businesses.raw_data.city` only — never guessed from incomplete addresses. */
  city: string | null;
  /** Structured region from `businesses.region`. */
  region: string | null;
  /** ISO country code from `businesses.country_code`. */
  countryCode: string | null;
  /** Authoritative Google Maps star rating (0 < r <= 5) from `businesses.reviews_rating`, else null. */
  rating: number | null;
  /** Authoritative positive Google Maps review count from `businesses.reviews_count`, else null. */
  reviewsCount: number | null;
  /** Authoritative business disqualification flag (`businesses.is_disqualified`). */
  isDisqualified: boolean | null;
  /** Authoritative disqualification reason (`businesses.disqualify_reason`). */
  disqualifyReason: string | null;
  /** Authoritative archive timestamp (`businesses.archived_at`). */
  archivedAt: string | null;
  /** Authoritative archive reason (`businesses.archived_reason`). */
  archivedReason: string | null;
  /** Canonical Instagram URL/handle alias synchronized with `instagramHandle`. */
  instagram: string | null;
  /** Strictly allowlisted per-channel persisted verification provenance. */
  contactProvenance: LeadContactProvenance | null;
  /** Persisted website reachability from `signals`/`field_provenance` — never inferred true from URL presence. */
  websiteReachable: boolean | null;
  /** Persisted address verification/conflict status from `field_provenance.address.status`. */
  addressStatus: PersistedChannelStatus | null;
}

export interface BusinessHydrationRow {
  id: string;
  place_id?: string | null;
  name?: string | null;
  category?: string | null;
  niche?: string | null;
  address?: string | null;
  region?: string | null;
  country_code?: string | null;
  website?: string | null;
  email?: string | null;
  phone?: string | null;
  instagram?: string | null;
  reviews_rating?: unknown;
  reviews_count?: unknown;
  is_disqualified?: boolean | null;
  disqualify_reason?: string | null;
  archived_at?: string | null;
  archived_reason?: string | null;
  field_provenance?: unknown;
  signals?: unknown;
  raw_data?: unknown;
}

export interface LeadsCursorPayload {
  createdAt: string;
  id: number;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function cleanString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cleanCountryCode(v: unknown): string | null {
  const s = cleanString(v);
  return s ? s.toUpperCase() : null;
}

function cleanRating(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 5) return null;
  return Number(n.toFixed(2));
}

function cleanReviewsCount(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

/**
 * Projects a single channel entry from `businesses.field_provenance` into the
 * strict 4-field allowlist (`status`, `confidence`, `reason`, `verifiedAt`).
 */
export function projectChannelProvenance(rawEntry: unknown): SanitizedChannelProvenance | null {
  const rec = asRecord(rawEntry);
  if (!rec) return null;

  const rawStatus = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : null;
  const status: PersistedChannelStatus | null =
    rawStatus && VALID_CHANNEL_STATUSES.has(rawStatus as PersistedChannelStatus)
      ? (rawStatus as PersistedChannelStatus)
      : null;

  const rawConf = rec.confidence;
  const confNum = typeof rawConf === "number" ? rawConf : rawConf !== null && rawConf !== undefined && rawConf !== "" ? Number(rawConf) : NaN;
  const confidence = Number.isFinite(confNum) ? confNum : null;

  const reason = cleanString(rec.reason);
  const verifiedAt = cleanString(rec.verifiedAt ?? rec.verified_at);

  if (status === null && confidence === null && reason === null && verifiedAt === null) {
    return null;
  }

  return { status, confidence, reason, verifiedAt };
}

/**
 * Strictly projects ONLY the 5 canonical channels (`email`, `phone`, `instagram`,
 * `website`, `address`) from `businesses.field_provenance`. Never leaks raw
 * `details`, internal source blobs, or arbitrary keys.
 */
export function projectBusinessProvenance(rawProvenance: unknown): LeadContactProvenance | null {
  const rec = asRecord(rawProvenance);
  if (!rec) return null;

  const projected: LeadContactProvenance = {
    email: projectChannelProvenance(rec.email),
    phone: projectChannelProvenance(rec.phone),
    instagram: projectChannelProvenance(rec.instagram),
    website: projectChannelProvenance(rec.website),
    address: projectChannelProvenance(rec.address),
  };

  if (
    !projected.email &&
    !projected.phone &&
    !projected.instagram &&
    !projected.website &&
    !projected.address
  ) {
    return null;
  }

  return projected;
}

/**
 * Derives persisted website reachability from `businesses.signals` and
 * `businesses.field_provenance`. Never infers `true` merely from URL presence.
 */
export function projectWebsiteReachable(rawSignals: unknown, rawProvenance: unknown): boolean | null {
  const signals = asRecord(rawSignals);
  const contactAudit = asRecord(signals?.contact_audit);
  const provenance = asRecord(rawProvenance);
  const webProv = asRecord(provenance?.website);

  if (typeof signals?.website_reachable === "boolean") {
    return signals.website_reachable;
  }
  if (typeof contactAudit?.homepage_fetch_failed === "boolean") {
    return !contactAudit.homepage_fetch_failed;
  }
  if (webProv?.status === "unverified" && webProv?.reason === "owned_domain_unreachable") {
    return false;
  }
  return null;
}

/**
 * Extracts ONLY the clean category array from `businesses.raw_data.categories`.
 * Never exposes any other `raw_data` fields. Returns `null` when absent.
 */
export function projectSecondaryCategories(rawData: unknown): string[] | null {
  const raw = asRecord(rawData);
  const cats = raw?.categories;
  if (!Array.isArray(cats) || cats.length === 0) return null;

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of cats) {
    const cleaned = cleanString(item);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out.length > 0 ? out : null;
}

/**
 * Reads structured `city` strictly from `businesses.raw_data.city`.
 * Never guesses or fabricates a city from an incomplete address string.
 */
export function projectStructuredCity(rawData: unknown): string | null {
  const raw = asRecord(rawData);
  return cleanString(raw?.city);
}

/**
 * Creates a default unhydrated business-field block (all nullable fields set
 * explicitly to `null` while preserving `address` / `instagram` mirrors).
 */
export function buildDefaultHydratedFields(leadRow: Record<string, unknown>): HydratedBusinessFields {
  const address = cleanString(leadRow.location);
  const ig = cleanString(leadRow.instagram_handle);
  return {
    placeId: null,
    secondaryCategories: null,
    address,
    city: null,
    region: null,
    countryCode: null,
    rating: null,
    reviewsCount: null,
    isDisqualified: null,
    disqualifyReason: null,
    archivedAt: null,
    archivedReason: null,
    instagram: ig,
    contactProvenance: null,
    websiteReachable: null,
    addressStatus: null,
  };
}

/**
 * Authoritatively hydrates a `public.leads` row with its linked
 * `public.businesses` row (if any), producing the canonical JSON lead object
 * returned by `GET /v1/leads` and `GET /v1/leads/:leadId`.
 *
 * - `businesses` is authoritative for identity, branch info, current contacts,
 *   quality metrics, reachability, provenance, and disqualification/archive.
 * - `leads` remains authoritative for CRM status, notes, tags, priority,
 *   follow-up, assignment, estimatedValue, opportunity audit/score, ownerProfile,
 *   and timestamps.
 * - Never includes raw `signals`, `raw_data`, or unprojected `field_provenance`.
 */
export function hydrateLeadRowWithBusiness(
  leadRow: Record<string, unknown>,
  businessRow?: BusinessHydrationRow | null,
): Record<string, unknown> {
  const hasBiz = Boolean(businessRow && typeof businessRow === "object");

  const contactProvenance = hasBiz ? projectBusinessProvenance(businessRow!.field_provenance) : null;
  const websiteReachable = hasBiz
    ? projectWebsiteReachable(businessRow!.signals, businessRow!.field_provenance)
    : null;
  const secondaryCategories = hasBiz ? projectSecondaryCategories(businessRow!.raw_data) : null;
  const city = hasBiz ? projectStructuredCity(businessRow!.raw_data) : null;
  const region = hasBiz ? cleanString(businessRow!.region) : null;
  const countryCode = hasBiz ? cleanCountryCode(businessRow!.country_code) : null;

  const resolveAuthoritativeContact = (
    bizFieldPresent: boolean,
    bizVal: string | null | undefined,
    leadVal: unknown,
  ): string | null => {
    if (hasBiz && bizFieldPresent) {
      return cleanString(bizVal);
    }
    return cleanString(leadVal);
  };

  const authoritativeName =
    (hasBiz ? cleanString(businessRow!.name) : null) ?? cleanString(leadRow.business_name) ?? "";
  const authoritativeCategory =
    (hasBiz && businessRow!.category !== undefined ? cleanString(businessRow!.category) : null) ??
    cleanString(leadRow.category);
  // Preserve the user's discovery-requested niche on `leads.niche` first so
  // shared businesses never lose user-specific niche attribution.
  const authoritativeNiche =
    cleanString(leadRow.niche) ?? (hasBiz ? cleanString(businessRow!.niche) : null);

  const authoritativeAddress =
    (hasBiz && businessRow!.address !== undefined ? cleanString(businessRow!.address) : null) ??
    cleanString(leadRow.location);

  const authoritativeWebsite = resolveAuthoritativeContact(
    Boolean(hasBiz && businessRow!.website !== undefined),
    businessRow?.website,
    leadRow.website,
  );
  const authoritativeEmail = resolveAuthoritativeContact(
    Boolean(hasBiz && businessRow!.email !== undefined),
    businessRow?.email,
    leadRow.email,
  );
  const authoritativePhone = resolveAuthoritativeContact(
    Boolean(hasBiz && businessRow!.phone !== undefined),
    businessRow?.phone,
    leadRow.phone,
  );
  const authoritativeInstagram = resolveAuthoritativeContact(
    Boolean(hasBiz && businessRow!.instagram !== undefined),
    businessRow?.instagram,
    leadRow.instagram_handle,
  );

  return {
    // ── CRM relationship fields (strictly authoritative from `leads`) ──
    id: leadRow.id as number,
    userId: (leadRow.user_id as string | number | null) ?? null,
    status: (leadRow.status as string) ?? "discovered",
    igFollowers: cleanString(leadRow.ig_followers),
    igBio: cleanString(leadRow.ig_bio),
    igLastPost: cleanString(leadRow.ig_last_post),
    igPostDescription: cleanString(leadRow.ig_post_description),
    brandingNotes: cleanString(leadRow.branding_notes),
    websiteNotes: cleanString(leadRow.website_notes),
    priority: cleanString(leadRow.priority),
    tags: cleanString(leadRow.tags),
    notes: cleanString(leadRow.notes),
    source: cleanString(leadRow.source),
    createdAt: (leadRow.created_at as string) ?? new Date().toISOString(),
    updatedAt: (leadRow.updated_at as string) ?? new Date().toISOString(),
    lastContactedAt: cleanString(leadRow.last_contacted_at),
    followUpAt: cleanString(leadRow.follow_up_at),
    opportunityScore: leadRow.opportunity_score == null ? null : Number(leadRow.opportunity_score),
    opportunityReason: cleanString(leadRow.opportunity_reason),
    opportunityAuditStatus: cleanString(leadRow.opportunity_audit_status),
    opportunityScoreSource: cleanString(leadRow.opportunity_score_source),
    opportunityAuditId: cleanString(leadRow.opportunity_audit_id),
    serviceProfileHash: cleanString(leadRow.service_profile_hash),
    recommendedServices: Array.isArray(leadRow.recommended_services)
      ? (leadRow.recommended_services as string[])
      : null,
    professionSlug: cleanString(leadRow.profession_slug),
    estimatedValue: leadRow.estimated_value == null ? null : Number(leadRow.estimated_value),
    assignedTo: cleanString(leadRow.assigned_to),
    ownerProfile: (leadRow.owner_profile as Record<string, unknown> | null) ?? null,
    ownerEnrichedAt: cleanString(leadRow.owner_enriched_at),

    // ── Authoritative business identity ──
    businessId: cleanString(leadRow.business_id) ?? (hasBiz ? cleanString(businessRow!.id) : null),
    placeId: hasBiz ? cleanString(businessRow!.place_id) : null,
    businessName: authoritativeName,
    category: authoritativeCategory,
    secondaryCategories,
    niche: authoritativeNiche,

    // ── Authoritative location ──
    address: authoritativeAddress,
    location: authoritativeAddress,
    city,
    region,
    countryCode,

    // ── Authoritative business quality ──
    rating: hasBiz ? cleanRating(businessRow!.reviews_rating) : null,
    reviewsCount: hasBiz ? cleanReviewsCount(businessRow!.reviews_count) : null,
    isDisqualified: hasBiz && typeof businessRow!.is_disqualified === "boolean" ? businessRow!.is_disqualified : null,
    disqualifyReason: hasBiz ? cleanString(businessRow!.disqualify_reason) : null,
    archivedAt: hasBiz ? cleanString(businessRow!.archived_at) : null,
    archivedReason: hasBiz ? cleanString(businessRow!.archived_reason) : null,

    // ── Authoritative contact channels ──
    website: authoritativeWebsite,
    email: authoritativeEmail,
    phone: authoritativePhone,
    instagram: authoritativeInstagram,
    instagramHandle: authoritativeInstagram,

    // ── Sanitized trust & provenance projection ──
    contactProvenance,
    websiteReachable,
    addressStatus: contactProvenance?.address?.status ?? null,
  };
}

/**
 * Encodes a deterministic keyset cursor `(createdAt, id)` for `GET /v1/leads`.
 * Uses URL-safe base64 without Node-only Buffer dependency so both server and
 * browser runtimes can handle cursor strings safely.
 */
export function encodeLeadsCursor(payload: LeadsCursorPayload): string {
  const json = JSON.stringify({ c: payload.createdAt, i: payload.id });
  if (typeof Buffer !== "undefined") {
    return Buffer.from(json, "utf8").toString("base64url");
  }
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeLeadsCursor(cursor: string | null | undefined): LeadsCursorPayload | null {
  if (!cursor || typeof cursor !== "string") return null;
  const trimmed = cursor.trim();
  if (!trimmed || trimmed.length > 256) return null;
  try {
    let json: string;
    if (typeof Buffer !== "undefined") {
      json = Buffer.from(trimmed, "base64url").toString("utf8");
    } else {
      const b64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
      json = atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "="));
    }
    const parsed = JSON.parse(json) as { c?: unknown; i?: unknown };
    if (typeof parsed.c !== "string" || !parsed.c.trim()) return null;
    const id = Number(parsed.i);
    if (!Number.isInteger(id) || id <= 0) return null;
    // Validate timestamp is parseable ISO date so it cannot inject PostgREST syntax
    const ts = Date.parse(parsed.c);
    if (Number.isNaN(ts)) return null;
    return { createdAt: parsed.c, id };
  } catch {
    return null;
  }
}
