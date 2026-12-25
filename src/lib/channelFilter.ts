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
 * Fix: this single predicate is now applied, post-enrichment, everywhere a
 * lead/business is about to be delivered to a user — discoverJob.ts,
 * poolExpandJob.ts, and poolLookup.ts. "The final returned opportunity must
 * satisfy every requested channel" (AND semantics across requested
 * channels — requesting Email+Phone requires BOTH, not either).
 */

import {
  isValidEmail,
  isValidInstagram,
  isValidPhone,
  isValidPhoneForCountry,
  isValidWebsite,
} from "./leadValidation.js";

export type ChannelCandidate = {
  email?: string | null;
  phone?: string | null;
  instagram?: string | null;
  website?: string | null;
  country_code?: string | null;
};

const CHANNEL_FIELDS = ["email", "phone", "instagram", "website"] as const;
type ChannelField = (typeof CHANNEL_FIELDS)[number];

function hasChannel(candidate: ChannelCandidate, channel: string, countryCode?: string | null): boolean {
  if (!CHANNEL_FIELDS.includes(channel as ChannelField)) {
    // Unknown/unsupported channel key — fail closed rather than silently
    // ignoring a filter the user explicitly asked for.
    return false;
  }
  const value = candidate[channel as ChannelField];
  return isUsableChannelValue(channel as ChannelField, value, countryCode ?? candidate.country_code);
}

/**
 * A channel is satisfied only by a REAL value of that kind — not merely a
 * non-empty string. Previously `logo@2x.png` satisfied "email" and an
 * Instagram `/embed.js` URL satisfied "instagram".
 */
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
  if (requestedChannels.length === 0) return true;
  const cc = options?.countryCode ?? candidate.country_code ?? null;
  if (mode === "any_of_priority") {
    const priorityRequested = requestedChannels.filter((ch) => ["phone", "email", "instagram"].includes(ch));
    const targetChannels = priorityRequested.length > 0 ? priorityRequested : requestedChannels;
    return targetChannels.some((ch) => hasChannel(candidate, ch, cc));
  }
  return requestedChannels.every((ch) => hasChannel(candidate, ch, cc));
}

/**
 * Live Discovery gates on the ENRICHED business row (email/Instagram are only
 * resolved by enrichment) but the saved `leads` row used to be written from the
 * original engine lead, so a lead could pass the channel gate and still be
 * saved without the very email/Instagram that made it eligible. This returns
 * the lead with each contact channel taken from the enriched row when that row
 * has a value (it is what the gate evaluated), otherwise the lead's own value.
 * It never invents a value and never touches non-channel fields.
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
    if (isUsableChannelValue(field, value, cc)) {
      (merged as ChannelCandidate)[field] = value;
    }
  }
  return merged;
}
