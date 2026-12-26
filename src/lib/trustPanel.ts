import type {
  FieldTrustEntry,
  Lead,
  LeadContactProvenance,
  LeadTrust,
  PersistedChannelStatus,
  SanitizedChannelProvenance,
} from "./api";
import { COUNTRIES } from "./geo/countries.js";

/**
 * Pure rendering-decision helpers for the Trust & Health panel, Lead Workspace,
 * Pipeline cards, CRM rows, and Lead Details drawer.
 *
 * Kept free of `supabase.ts` / `import.meta.env` runtime imports so plain
 * `tsx --test` and Vitest can both test every display contract directly.
 */

export type TrustPanelState = "loading" | "error" | "empty" | "data";

/** Which of the four states the Trust panel should render, in priority order. */
export function resolveTrustPanelState(args: { isLoading: boolean; isError: boolean; data: LeadTrust | null | undefined }): TrustPanelState {
  if (args.isLoading) return "loading";
  if (args.isError) return "error";
  if (!args.data) return "empty";
  return "data";
}

/** Looks up one field's trust entry by key, never fabricating a value when absent. */
export function getFieldTrustEntry(fieldTrust: Record<string, FieldTrustEntry> | null | undefined, key: string): FieldTrustEntry | undefined {
  return fieldTrust?.[key];
}

/**
 * Resolves the authoritative provenance entry for a channel by preferring
 * Phase 4.1's hydrated `lead.contactProvenance[channel]` and falling back to
 * `trust.fieldTrust[channel]` only when hydrated provenance is absent.
 */
export function resolveChannelProvenanceEntry(
  lead: Pick<Lead, "contactProvenance"> | null | undefined,
  trust: Pick<LeadTrust, "fieldTrust"> | null | undefined,
  channel: keyof LeadContactProvenance,
): FieldTrustEntry | SanitizedChannelProvenance | undefined {
  const hydrated = lead?.contactProvenance?.[channel];
  if (hydrated) return hydrated;
  return trust?.fieldTrust?.[channel];
}

/** Human-readable "last verified" line, or null when there's nothing to show (never guessed). */
export function formatVerificationLine(lastVerifiedAt: string | null | undefined, lastVerificationKind: string | null | undefined): string | null {
  if (!lastVerifiedAt && !lastVerificationKind) return null;
  const datePart = lastVerifiedAt ? new Date(lastVerifiedAt).toLocaleDateString() : "Unknown date";
  return lastVerificationKind ? `${datePart} · ${lastVerificationKind}` : datePart;
}

/**
 * Disqualification transparency (supports both `/trust/:leadId` and hydrated `Lead`).
 * Never fabricates a reason when none was stored.
 */
export type DisqualificationDisplay = { label: string; reason: string };

export function resolveDisqualificationDisplay(
  trust: Pick<LeadTrust, "isDisqualified" | "disqualifyReason"> | null | undefined,
  lead?: Pick<Lead, "isDisqualified" | "disqualifyReason"> | null,
): DisqualificationDisplay | null {
  const isDisqualified = Boolean(lead?.isDisqualified ?? trust?.isDisqualified);
  if (!isDisqualified) return null;
  const stored = (lead?.disqualifyReason ?? trust?.disqualifyReason)?.trim();
  return {
    label: "Disqualified",
    reason: stored ? stored : "Reason unavailable",
  };
}

export type ArchiveDisplay = { label: string; archivedAt: string; reason: string | null };

export function resolveArchiveDisplay(
  lead: Pick<Lead, "archivedAt" | "archivedReason"> | null | undefined,
): ArchiveDisplay | null {
  const at = lead?.archivedAt?.trim();
  if (!at) return null;
  const reason = lead?.archivedReason?.trim() || null;
  return {
    label: "Archived",
    archivedAt: at,
    reason,
  };
}

export type ScoreDisplayStatus =
  | "council_strong"
  | "council_moderate"
  | "council_low"
  | "baseline"
  | "pending"
  | "analyzing"
  | "no_opportunity"
  | "insufficient_evidence"
  | "failed"
  | "unscored";

export type ScoreDisplay = {
  isScored: boolean;
  score: number | null;
  level: string;
  label: string;
  sourceLabel: "Council" | "Baseline" | null;
  status: ScoreDisplayStatus;
};

export type ScoreDisplayMeta = {
  auditStatus?: string | null;
  scoreSource?: string | null;
};

/**
 * Pure display resolver for opportunity score & audit status.
 *
 * Explicitly distinguishes:
 *   - Council verdict (`council_v1`: Strong / Moderate / Low Opportunity)
 *   - Baseline deterministic score (`baseline_v2`)
 *   - Pending / Analyzing audit
 *   - No opportunity
 *   - Insufficient evidence (NEVER displays a numeric score)
 *   - Failed audit (NEVER displays a numeric score)
 *
 * Never invents a numerical score from priority or missing data.
 */
export function resolveScoreDisplay(
  opportunityScore: number | null | undefined,
  meta?: ScoreDisplayMeta,
): ScoreDisplay {
  const auditStatus = (meta?.auditStatus ?? "").trim().toLowerCase();
  const scoreSource = (meta?.scoreSource ?? "").trim().toLowerCase();

  if (auditStatus === "insufficient_evidence") {
    return {
      isScored: false,
      score: null,
      level: "Insufficient Evidence",
      label: "—",
      sourceLabel: "Council",
      status: "insufficient_evidence",
    };
  }

  if (auditStatus === "failed") {
    return {
      isScored: false,
      score: null,
      level: "Audit Failed",
      label: "—",
      sourceLabel: "Council",
      status: "failed",
    };
  }

  if (auditStatus === "no_opportunity") {
    return {
      isScored: true,
      score: 0,
      level: "No Opportunity",
      label: "0",
      sourceLabel: "Council",
      status: "no_opportunity",
    };
  }

  if (auditStatus === "analyzing") {
    if (opportunityScore != null && Number.isFinite(opportunityScore) && scoreSource === "baseline_v2") {
      const rounded = Math.round(opportunityScore);
      return {
        isScored: true,
        score: rounded,
        level: "Analyzing (Baseline)",
        label: String(rounded),
        sourceLabel: "Baseline",
        status: "analyzing",
      };
    }
    return {
      isScored: false,
      score: null,
      level: "Analyzing",
      label: "—",
      sourceLabel: null,
      status: "analyzing",
    };
  }

  if (opportunityScore != null && Number.isFinite(opportunityScore)) {
    const rounded = Math.round(opportunityScore);
    if (scoreSource === "council_v1" || auditStatus === "scored") {
      const level =
        rounded >= 70
          ? "Strong Opportunity"
          : rounded >= 45
            ? "Moderate Opportunity"
            : "Low Opportunity";
      const status: ScoreDisplayStatus =
        rounded >= 70 ? "council_strong" : rounded >= 45 ? "council_moderate" : "council_low";
      return {
        isScored: true,
        score: rounded,
        level,
        label: String(rounded),
        sourceLabel: "Council",
        status,
      };
    }

    const level =
      rounded >= 80 ? "High Opportunity" : rounded >= 60 ? "Medium Opportunity" : "Opportunity";
    return {
      isScored: true,
      score: rounded,
      level,
      label: String(rounded),
      sourceLabel: scoreSource === "baseline_v2" ? "Baseline" : null,
      status: "baseline",
    };
  }

  if (auditStatus === "pending") {
    return {
      isScored: false,
      score: null,
      level: "Pending Audit",
      label: "—",
      sourceLabel: null,
      status: "pending",
    };
  }

  return {
    isScored: false,
    score: null,
    level: "Unscored",
    label: "—",
    sourceLabel: null,
    status: "unscored",
  };
}

/**
 * Normalizes confidence values from either the backend 0–100 integer scale
 * (e.g., 35, 45, 50, 75, 95) or the legacy 0–1 float scale (e.g., 0.3, 0.95)
 * onto a unified 0–100 percentage scale. Returns null for missing/invalid input.
 */
export function normalizeVerificationConfidence(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw) || raw < 0) {
    return null;
  }
  if (raw <= 1) {
    return Math.round(raw * 100);
  }
  return Math.min(100, Math.round(raw));
}

export type ContactBadgeStatus =
  | "verified"
  | "partially_verified"
  | "unverified"
  | "conflicting"
  | "invalid"
  | "available"
  | "missing";

export type ContactBadgeDisplay = {
  label:
    | "Verified"
    | "Partially Verified"
    | "Unverified"
    | "Conflicting"
    | "Invalid"
    | "Available"
    | "Missing";
  status: ContactBadgeStatus;
  reason?: string | null;
  confidencePct?: number | null;
};

export type VerificationBadgeInput = Pick<
  FieldTrustEntry,
  "status" | "confidence" | "reason" | "verifiedAt"
>;

/**
 * Resolves contact verification badge semantics truthfully:
 * 1. Empty value -> "Missing".
 * 2. Explicit persisted `entry.status` is ALWAYS authoritative (confidence
 *    never overrides a negative or partial status):
 *      - "verified"           -> "Verified" (downgraded to "Unverified" if websiteReachable === false)
 *      - "partially_verified" -> "Partially Verified" (downgraded to "Unverified" if websiteReachable === false)
 *      - "unverified"         -> "Unverified"
 *      - "conflicting"        -> "Conflicting"
 *      - "invalid"            -> "Invalid"
 *      - "missing"            -> "Missing"
 * 3. Explicit `websiteReachable === false` -> "Unverified" (never "Verified" or "Available").
 * 4. Safe legacy fallback ONLY when `entry.status` is absent:
 *      - Requires `entry.verifiedAt` AND normalized confidence >= 70 (handles
 *        both 0–100 backend values and legacy 0–1 floats).
 *      - Otherwise returns "Available" (never promotes mere presence to "Verified").
 */
export function resolveContactVerificationBadge(
  value: string | null | undefined,
  entry?: VerificationBadgeInput | null,
  options?: { websiteReachable?: boolean | null },
): ContactBadgeDisplay {
  if (!value || !value.trim()) {
    return { label: "Missing", status: "missing" };
  }

  const confidencePct = normalizeVerificationConfidence(entry?.confidence);
  const reason = entry?.reason?.trim() || null;
  const rawStatus = typeof entry?.status === "string" ? entry.status.trim().toLowerCase() : "";

  if (options?.websiteReachable === false) {
    if (rawStatus === "conflicting") {
      return { label: "Conflicting", status: "conflicting", reason: reason ?? "website_unreachable", confidencePct };
    }
    if (rawStatus === "invalid") {
      return { label: "Invalid", status: "invalid", reason: reason ?? "website_unreachable", confidencePct };
    }
    return {
      label: "Unverified",
      status: "unverified",
      reason: reason ?? "owned_domain_unreachable",
      confidencePct,
    };
  }

  if (rawStatus === "verified") {
    return { label: "Verified", status: "verified", reason, confidencePct };
  }
  if (rawStatus === "partially_verified") {
    return { label: "Partially Verified", status: "partially_verified", reason, confidencePct };
  }
  if (rawStatus === "unverified") {
    return { label: "Unverified", status: "unverified", reason, confidencePct };
  }
  if (rawStatus === "conflicting") {
    return { label: "Conflicting", status: "conflicting", reason, confidencePct };
  }
  if (rawStatus === "invalid") {
    return { label: "Invalid", status: "invalid", reason, confidencePct };
  }
  if (rawStatus === "missing") {
    return { label: "Missing", status: "missing", reason, confidencePct };
  }

  // Documented legacy fallback: pre-Phase-1 entries carried verifiedAt + confidence
  // without an explicit `status` field. Require normalized confidence >= 70.
  if (entry?.verifiedAt && confidencePct !== null && confidencePct >= 70) {
    return { label: "Verified", status: "verified", reason, confidencePct };
  }

  return { label: "Available", status: "available", reason, confidencePct };
}

export type CountryBadge = {
  code: string;
  name: string;
  flag: string;
};

const COUNTRY_BY_CODE = new Map<string, string>(
  COUNTRIES.map((c) => [c.code.toUpperCase(), c.name]),
);

function isoCodeToFlag(code: string): string {
  const upper = code.toUpperCase();
  return String.fromCodePoint(
    0x1f1e6 + (upper.charCodeAt(0) - 65),
    0x1f1e6 + (upper.charCodeAt(1) - 65),
  );
}

/**
 * Formats a known ISO 3166-1 alpha-2 `countryCode` into `{ code, name, flag }`.
 * Returns `null` when unknown — NEVER guesses or defaults to US / 🇺🇸.
 */
export function formatCountryBadge(countryCode: string | null | undefined): CountryBadge | null {
  const code = (countryCode ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return null;
  const name = COUNTRY_BY_CODE.get(code);
  if (!name) return null;
  return { code, name, flag: isoCodeToFlag(code) };
}

/**
 * Formats valid rating & review count strictly from authoritative numeric values.
 * Returns `null` when both are absent or invalid (never fabricates 0.0 / 0 reviews).
 */
export function formatBusinessRatingSummary(
  rating: number | null | undefined,
  reviewsCount: number | null | undefined,
): { ratingText: string | null; reviewsText: string | null } | null {
  const validRating =
    typeof rating === "number" && Number.isFinite(rating) && rating > 0 && rating <= 5
      ? rating.toFixed(1)
      : null;
  const validReviews =
    typeof reviewsCount === "number" && Number.isFinite(reviewsCount) && reviewsCount > 0
      ? `${Math.floor(reviewsCount).toLocaleString()} ${Math.floor(reviewsCount) === 1 ? "review" : "reviews"}`
      : null;

  if (!validRating && !validReviews) return null;
  return { ratingText: validRating, reviewsText: validReviews };
}

export type WebsiteReachabilityDisplay = {
  status: "reachable" | "unreachable" | "unknown" | "missing";
  label: string;
};

export function resolveWebsiteReachabilityDisplay(
  website: string | null | undefined,
  websiteReachable: boolean | null | undefined,
  websiteEntry?: Pick<VerificationBadgeInput, "status" | "reason"> | null,
): WebsiteReachabilityDisplay {
  if (!website || !website.trim()) {
    return { status: "missing", label: "No website on record" };
  }
  if (
    websiteReachable === false ||
    (websiteEntry?.status === "unverified" && websiteEntry?.reason === "owned_domain_unreachable")
  ) {
    return { status: "unreachable", label: "Website unreachable" };
  }
  if (websiteReachable === true) {
    return { status: "reachable", label: "Website reachable" };
  }
  return { status: "unknown", label: "Reachability unverified" };
}

export type AddressStatusDisplay = {
  status: PersistedChannelStatus;
  label: string;
  isWarning: boolean;
};

export function resolveAddressStatusDisplay(
  addressStatus: PersistedChannelStatus | null | undefined,
): AddressStatusDisplay | null {
  if (!addressStatus) return null;
  switch (addressStatus) {
    case "verified":
      return { status: "verified", label: "Address verified", isWarning: false };
    case "partially_verified":
      return { status: "partially_verified", label: "Address partially verified", isWarning: false };
    case "conflicting":
      return { status: "conflicting", label: "Address conflict", isWarning: true };
    case "unverified":
      return { status: "unverified", label: "Address unverified", isWarning: true };
    case "invalid":
      return { status: "invalid", label: "Address invalid", isWarning: true };
    default:
      return null;
  }
}

/**
 * Formats structured city/country/address for display without guessing a city
 * or defaulting to a US flag.
 */
export function formatLeadLocationLine(
  lead: Pick<Lead, "city" | "countryCode" | "address" | "location">,
): { text: string; country: CountryBadge | null } {
  const country = formatCountryBadge(lead.countryCode);
  const city = lead.city?.trim() || null;
  const fallbackAddr = (lead.address ?? lead.location)?.trim() || null;

  if (city && country) {
    return { text: `${city}, ${country.code}`, country };
  }
  if (city) {
    return { text: city, country: null };
  }
  if (fallbackAddr) {
    return { text: fallbackAddr, country };
  }
  if (country) {
    return { text: country.name, country };
  }
  return { text: "Location unavailable", country: null };
}
