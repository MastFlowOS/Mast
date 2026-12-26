/**
 * ROOT CAUSE this fixes: the `channels` the user requested (email / phone /
 * instagram / website) were validated only for PLAN ELIGIBILITY (can this
 * plan use this channel at all — see discover.ts) and were never actually
 * used to filter WHICH businesses get delivered. `deliverLead` /
 * `insertLeadForUser` (src/scraperBridge/deliverLead.ts) deliver whatever
 * the engine/pool handed them regardless of `channels`, and
 * `lookupAndDeliverFromPool` (src/lib/poolLookup.ts) never even received
 * `channels` as a parameter. A user asking for "Email + Phone" would get
 * website-only or Instagram-only businesses mixed in.
 *
 * Lead Quality Overhaul: when business identity context (`name`, `website`,
 * `field_provenance`) is present, every required channel is also verified for
 * business ownership and appropriateness (rejecting unrelated third-party
 * agency emails, press/compliance-only emails, unrelated Instagram handles,
 * social/directory URLs posing as websites, and recorded contact conflicts)
 * rather than accepting any syntactically valid string.
 */

import {
  isValidEmail,
  isValidInstagram,
  isValidPhone,
  isValidPhoneForCountry,
  isValidWebsite,
} from "./leadValidation.js";
import {
  isChannelEvidenceAcceptable,
  verifyEmailForBusiness,
  verifyInstagramForBusiness,
  verifyWebsiteForBusiness,
  type VerificationStatus,
} from "./contactVerification.js";

export type ChannelCandidate = {
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  instagram?: string | null;
  website?: string | null;
  country_code?: string | null;
  address?: string | null;
  field_provenance?: Record<string, unknown> | null;
  website_reachable?: boolean | null;
};

const CHANNEL_FIELDS = ["email", "phone", "instagram", "website"] as const;
type ChannelField = (typeof CHANNEL_FIELDS)[number];

export interface ChannelGateFailure {
  channel: string;
  status: VerificationStatus;
  reason: string;
}

export interface ChannelGateEvaluation {
  satisfied: boolean;
  failures: ChannelGateFailure[];
}

function readProvenanceEntry(
  provenance: Record<string, unknown> | null | undefined,
  field: ChannelField,
): { status?: string; reason?: string; source?: string; contextRole?: string; value?: string } | null {
  if (!provenance || typeof provenance !== "object") return null;
  const raw = (provenance as Record<string, unknown>)[field];
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const details = obj.details && typeof obj.details === "object" ? (obj.details as Record<string, unknown>) : undefined;
  return {
    status: typeof obj.status === "string" ? obj.status : undefined,
    reason: typeof obj.reason === "string" ? obj.reason : undefined,
    source: typeof obj.source === "string" ? obj.source : undefined,
    contextRole: typeof details?.roleType === "string" ? details.roleType : undefined,
    value: typeof obj.value === "string" ? obj.value : undefined,
  };
}

function evaluateSingleChannel(
  candidate: ChannelCandidate,
  channel: string,
  countryCode?: string | null,
): { ok: boolean; status: VerificationStatus; reason: string } {
  if (!CHANNEL_FIELDS.includes(channel as ChannelField)) {
    return { ok: false, status: "invalid", reason: `unsupported_channel:${channel}` };
  }
  const field = channel as ChannelField;
  const value = candidate[field];
  const cc = countryCode ?? candidate.country_code ?? null;
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, status: "invalid", reason: `missing_${field}` };
  }

  const prov = readProvenanceEntry(candidate.field_provenance, field);
  const hasIdentity = Boolean(candidate.name && candidate.name.trim().length > 0);

  switch (field) {
    case "email": {
      if (!isValidEmail(value)) {
        return { ok: false, status: "invalid", reason: "invalid_email_format" };
      }
      if (hasIdentity) {
        const provMatchesValue = !prov?.value || prov.value.trim().toLowerCase() === value.trim().toLowerCase();
        const ev = verifyEmailForBusiness({
          email: value,
          businessName: candidate.name,
          website: candidate.website,
          source: provMatchesValue ? prov?.source : null,
          contextRole: provMatchesValue ? prov?.contextRole : null,
        });
        if (!isChannelEvidenceAcceptable(ev)) {
          return { ok: false, status: ev.status, reason: ev.reason };
        }
        return { ok: true, status: ev.status, reason: ev.reason };
      }
      return { ok: true, status: "partially_verified", reason: "syntax_valid_email" };
    }
    case "phone": {
      const valid = cc ? isValidPhoneForCountry(value, cc) : isValidPhone(value);
      if (!valid) {
        return { ok: false, status: "invalid", reason: "invalid_phone_format" };
      }
      if (
        prov?.status === "conflicting" &&
        (!prov.value || prov.value.replace(/\D/g, "").slice(-10) === value.replace(/\D/g, "").slice(-10))
      ) {
        return { ok: false, status: "conflicting", reason: prov.reason ?? "phone_conflict" };
      }
      return { ok: true, status: "verified", reason: "valid_phone" };
    }
    case "instagram": {
      if (!isValidInstagram(value)) {
        return { ok: false, status: "invalid", reason: "invalid_instagram_format" };
      }
      if (hasIdentity) {
        const provMatchesValue = !prov?.value || prov.value.trim().toLowerCase() === value.trim().toLowerCase();
        const ev = verifyInstagramForBusiness({
          instagram: value,
          businessName: candidate.name,
          website: candidate.website,
          source: provMatchesValue ? prov?.source : null,
        });
        if (!isChannelEvidenceAcceptable(ev)) {
          return { ok: false, status: ev.status, reason: ev.reason };
        }
        return { ok: true, status: ev.status, reason: ev.reason };
      }
      return { ok: true, status: "partially_verified", reason: "syntax_valid_instagram" };
    }
    case "website": {
      if (!isValidWebsite(value)) {
        return { ok: false, status: "invalid", reason: "invalid_website_format" };
      }
      const provMatchesValue =
        !prov?.value || prov.value.trim().toLowerCase() === value.trim().toLowerCase();
      if (provMatchesValue && prov?.status === "conflicting") {
        return { ok: false, status: "conflicting", reason: prov.reason ?? "website_conflict" };
      }
      if (provMatchesValue && prov?.status === "invalid") {
        return { ok: false, status: "invalid", reason: prov.reason ?? "website_invalid" };
      }

      // Preserve persisted unreachability evidence: never silently upgrade a
      // persisted `owned_domain_unreachable` (`unverified`) website into
      // `partially_verified` unless fresh reachability proof (`website_reachable === true`)
      // explicitly supersedes it.
      const persistedUnreachable =
        provMatchesValue &&
        prov?.status === "unverified" &&
        prov?.reason === "owned_domain_unreachable";
      const effectiveReachable =
        typeof candidate.website_reachable === "boolean"
          ? candidate.website_reachable
          : persistedUnreachable
            ? false
            : null;

      if (effectiveReachable === false) {
        return {
          ok: false,
          status: "unverified",
          reason: "owned_domain_unreachable",
        };
      }

      if (hasIdentity) {
        const ev = verifyWebsiteForBusiness({
          website: value,
          businessName: candidate.name,
          websiteReachable: effectiveReachable,
        });
        if (!isChannelEvidenceAcceptable(ev)) {
          return { ok: false, status: ev.status, reason: ev.reason };
        }
        return { ok: true, status: ev.status, reason: ev.reason };
      }
      return { ok: true, status: "partially_verified", reason: "syntax_valid_website" };
    }
  }
}

function isUsableChannelValue(channel: ChannelField, value: unknown, countryCode?: string | null): boolean {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  switch (channel) {
    case "email":
      return isValidEmail(value);
    case "phone":
      return countryCode ? isValidPhoneForCountry(value, countryCode) : isValidPhone(value);
    case "instagram":
      return isValidInstagram(value);
    case "website":
      return isValidWebsite(value);
  }
}

export type ChannelMatchMode = "all" | "any_of_priority";

export type ChannelsSatisfiedOptions = {
  countryCode?: string | null;
};

/**
 * Evaluates a candidate against requested channels and returns structured
 * per-channel failure diagnostics (value status + exact reason).
 */
export function evaluateCandidateChannelGate(
  candidate: ChannelCandidate,
  requestedChannels: string[],
  mode: ChannelMatchMode = "all",
  options?: ChannelsSatisfiedOptions,
): ChannelGateEvaluation {
  if (requestedChannels.length === 0) return { satisfied: true, failures: [] };
  const cc = options?.countryCode ?? candidate.country_code ?? null;

  if (mode === "any_of_priority") {
    const priorityRequested = requestedChannels.filter((ch) => ["phone", "email", "instagram"].includes(ch));
    const targetChannels = priorityRequested.length > 0 ? priorityRequested : requestedChannels;
    const failures: ChannelGateFailure[] = [];
    for (const ch of targetChannels) {
      const res = evaluateSingleChannel(candidate, ch, cc);
      if (res.ok) return { satisfied: true, failures: [] };
      failures.push({ channel: ch, status: res.status, reason: res.reason });
    }
    return { satisfied: false, failures };
  }

  const failures: ChannelGateFailure[] = [];
  for (const ch of requestedChannels) {
    const res = evaluateSingleChannel(candidate, ch, cc);
    if (!res.ok) {
      failures.push({ channel: ch, status: res.status, reason: res.reason });
    }
  }
  return { satisfied: failures.length === 0, failures };
}

/**
 * Evaluates whether a candidate satisfies requested channels.
 * - In "all" mode (default): candidate must have EVERY channel in `requestedChannels`.
 * - In "any_of_priority" mode: candidate must have AT LEAST ONE reachable channel
 *   (phone, email, or instagram) from the requested channels (or priority set).
 *
 * An empty `requestedChannels` array means "no channel filter" — everything passes.
 */
export function channelsSatisfied(
  candidate: ChannelCandidate,
  requestedChannels: string[],
  mode: ChannelMatchMode = "all",
  options?: ChannelsSatisfiedOptions,
): boolean {
  return evaluateCandidateChannelGate(candidate, requestedChannels, mode, options).satisfied;
}

/**
 * Live Discovery gates on the ENRICHED business row (email/Instagram are only
 * resolved by enrichment) but the saved `leads` row used to be written from the
 * original engine lead, so a lead could pass the channel gate and still be
 * saved without the very email/Instagram that made it eligible. This returns
 * the lead with each contact channel taken from the enriched row when that row
 * has a value (it is what the gate evaluated), otherwise the lead's own value.
 * It never invents a value and never touches non-channel fields.
 *
 * Phone preservation: a valid Google Maps branch phone on `lead.phone` is
 * preserved over a different website-scraped `enriched.phone` unless `lead.phone`
 * was missing/invalid.
 */
export function mergeEnrichedChannels<T extends ChannelCandidate>(
  lead: T,
  enriched: ChannelCandidate | null | undefined,
  options?: ChannelsSatisfiedOptions,
): T {
  if (!enriched) return lead;
  const cc = options?.countryCode ?? enriched.country_code ?? lead.country_code ?? null;
  const merged: T = { ...lead };
  for (const field of CHANNEL_FIELDS) {
    const value = enriched[field];
    if (field === "phone" && isUsableChannelValue("phone", lead.phone, cc)) {
      continue;
    }
    if (isUsableChannelValue(field, value, cc)) {
      (merged as ChannelCandidate)[field] = value;
    }
  }
  if (enriched.field_provenance && typeof enriched.field_provenance === "object") {
    (merged as ChannelCandidate).field_provenance = enriched.field_provenance;
  }
  if (typeof enriched.website_reachable === "boolean") {
    (merged as ChannelCandidate).website_reachable = enriched.website_reachable;
  }
  return merged;
}
