/**
 * src/lib/contactQuality.ts
 *
 * Contact Data Quality & Identity Association Layer.
 *
 * Assigns an explicit validation status to every contact field:
 *   - "verified"   : independently confirmed reachable/valid (e.g. MX or live profile check)
 *   - "matched"    : valid format AND strongly associated with this business's domain/name
 *   - "unverified" : syntactically valid (e.g. public Gmail or unconfirmed third-party/handle)
 *   - "invalid"    : malformed, placeholder, disposable, or known third-party vendor/platform
 *   - "missing"    : empty / not provided
 *
 * Never claims an email is deliverable solely from regex validation.
 * Never rejects legitimate public email providers (Gmail, Yahoo, Outlook, etc.).
 * Never performs intrusive SMTP probing or sends test emails.
 */

import { isValidEmail, isValidPhone } from "./leadValidation.js";
import { normalizeInstagram } from "./instagram.js";
import { normalizeBrandDomain } from "./brandDedup.js";

export type ContactValidationStatus =
  | "verified"
  | "matched"
  | "unverified"
  | "invalid"
  | "missing";

export type EmailDomainType =
  | "business"
  | "public_provider"
  | "third_party"
  | "blocked"
  | "none";

export type SharedEmailClassification =
  | "unique"
  | "multi_location_brand"
  | "duplicate_unrelated_business";

export interface EmailQualityResult {
  value: string | null;
  status: ContactValidationStatus;
  reason: string;
  domain: string | null;
  domainType: EmailDomainType;
  sharedClassification?: SharedEmailClassification;
}

export interface InstagramQualityResult {
  value: string | null;
  handle: string | null;
  profileUrl: string | null;
  status: ContactValidationStatus;
  reason: string;
  identityMatchScore: number;
}

export interface PhoneQualityResult {
  value: string | null;
  normalized: string | null;
  status: ContactValidationStatus;
  reason: string;
  hasCountryCode: boolean;
}

export interface LeadContactQuality {
  email: EmailQualityResult;
  instagram: InstagramQualityResult;
  phone: PhoneQualityResult;
}

export const PUBLIC_EMAIL_PROVIDERS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.ca",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "zoho.com",
  "gmx.com",
  "ymail.com",
  "comcast.net",
  "att.net",
  "sbcglobal.net",
  "verizon.net",
  "cox.net",
  "bellsouth.net",
  "fastmail.com",
]);

function normalizeTokens(text?: string | null): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "inc", "llc", "ltd", "corp", "company",
  "shop", "store", "cafe", "coffee", "bakery", "restaurant", "grill",
  "bar", "pub", "kitchen", "house", "place", "westchase", "houston",
  "downtown", "north", "south", "east", "west", "official", "real",
]);

function extractWebsiteDomain(website?: string | null): string | null {
  if (!website || !website.trim()) return null;
  const brand = normalizeBrandDomain(website);
  if (brand) return brand;
  try {
    const raw = /^https?:\/\//i.test(website.trim()) ? website.trim() : `https://${website.trim()}`;
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function evaluateEmailQuality(
  email?: string | null,
  website?: string | null,
  businessName?: string | null,
): EmailQualityResult {
  const raw = (email ?? "").trim().toLowerCase();
  if (!raw) {
    return { value: null, status: "missing", reason: "no_email", domain: null, domainType: "none" };
  }

  if (!isValidEmail(raw)) {
    const domain = raw.includes("@") ? raw.split("@")[1] ?? null : null;
    return {
      value: raw,
      status: "invalid",
      reason: "failed_validation_or_blocked_domain",
      domain,
      domainType: "blocked",
    };
  }

  const domain = raw.split("@")[1] ?? "";
  const localPart = raw.split("@")[0] ?? "";
  if (PUBLIC_EMAIL_PROVIDERS.has(domain)) {
    // Detect third-party directory/listing emails disguised as Gmail accounts
    // (e.g. "placejoys.com@gmail.com" where the local-part embeds an unrelated
    // .com/.net/.org domain that does not match the business name or website).
    const embeddedDomainMatch = localPart.match(/^([a-z0-9-]+)\.(?:com|net|org|io|co|shop|info|biz)$/);
    if (embeddedDomainMatch) {
      const embeddedRoot = embeddedDomainMatch[1].replace(/[^a-z0-9]/g, "");
      const siteDomainCheck = extractWebsiteDomain(website);
      const siteRoot = siteDomainCheck ? siteDomainCheck.split(".")[0].replace(/[^a-z0-9]/g, "") : "";
      const bizTokensCheck = normalizeTokens(businessName);
      const matchesSite = Boolean(siteRoot && (siteRoot.includes(embeddedRoot) || embeddedRoot.includes(siteRoot)));
      const matchesBiz = bizTokensCheck.some((t) => embeddedRoot.includes(t) || t.includes(embeddedRoot));
      if (embeddedRoot.length >= 4 && !matchesSite && !matchesBiz) {
        return {
          value: raw,
          status: "invalid",
          reason: "embedded_third_party_domain_in_public_email",
          domain,
          domainType: "third_party",
        };
      }
    }
    return {
      value: raw,
      status: "unverified",
      reason: "public_email_provider",
      domain,
      domainType: "public_provider",
    };
  }

  const siteDomain = extractWebsiteDomain(website);
  if (siteDomain && (domain === siteDomain || domain.endsWith(`.${siteDomain}`) || siteDomain.endsWith(`.${domain}`))) {
    return {
      value: raw,
      status: "matched",
      reason: "matches_business_website_domain",
      domain,
      domainType: "business",
    };
  }

  // Check if the email domain contains a distinctive token from the business name
  const domainRoot = domain.split(".")[0] ?? "";
  const bizTokens = normalizeTokens(businessName);
  if (domainRoot.length >= 4 && bizTokens.some((t) => domainRoot.includes(t))) {
    return {
      value: raw,
      status: "matched",
      reason: "matches_business_name_token",
      domain,
      domainType: "business",
    };
  }

  return {
    value: raw,
    status: "unverified",
    reason: "third_party_or_unconfirmed_domain",
    domain,
    domainType: "third_party",
  };
}

/**
 * Non-intrusive DNS MX check (no SMTP probing, no test emails).
 * Returns true if the domain has at least one MX record, false if NXDOMAIN/no MX,
 * or null if DNS lookup is unavailable/timed out.
 */
export async function checkDomainMx(domain: string): Promise<boolean | null> {
  if (!domain || !domain.includes(".")) return false;
  try {
    const dns = await import("node:dns/promises");
    const records = await dns.resolveMx(domain);
    return Array.isArray(records) && records.length > 0;
  } catch (err: any) {
    const code = err?.code;
    if (code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN") {
      return false;
    }
    return null;
  }
}

export interface SharedEmailRecord {
  id: string | number;
  businessName?: string | null;
  website?: string | null;
  email?: string | null;
}

function normalizedBrandStem(name?: string | null): string {
  if (!name) return "";
  // Strip common location suffixes like " - Westchase", " #2", " (Downtown)"
  return name
    .toLowerCase()
    .replace(/\s*[-–—|(#].*$/, "")
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

/**
 * Distinguishes across a batch of leads:
 *   - "unique"                       : email appears on only one business
 *   - "multi_location_brand"         : email shared by multiple locations of the SAME brand/domain
 *   - "duplicate_unrelated_business" : email shared across unrelated businesses (suspect third-party/leaked email)
 */
export function classifySharedEmails(
  records: SharedEmailRecord[],
): Map<string | number, SharedEmailClassification> {
  const byEmail = new Map<string, SharedEmailRecord[]>();
  for (const r of records) {
    const email = (r.email ?? "").trim().toLowerCase();
    if (!email) continue;
    const list = byEmail.get(email) ?? [];
    list.push(r);
    byEmail.set(email, list);
  }

  const classifications = new Map<string | number, SharedEmailClassification>();
  for (const [, group] of byEmail) {
    if (group.length <= 1) {
      for (const r of group) classifications.set(r.id, "unique");
      continue;
    }

    const stems = new Set(group.map((r) => normalizedBrandStem(r.businessName)).filter(Boolean));
    const domains = new Set(group.map((r) => extractWebsiteDomain(r.website)).filter(Boolean));

    const isSameBrand =
      (stems.size === 1 && group.every((r) => Boolean(normalizedBrandStem(r.businessName)))) ||
      (domains.size === 1 && group.every((r) => Boolean(extractWebsiteDomain(r.website))));

    const label: SharedEmailClassification = isSameBrand
      ? "multi_location_brand"
      : "duplicate_unrelated_business";

    for (const r of group) {
      classifications.set(r.id, label);
    }
  }
  return classifications;
}

export function evaluateInstagramQuality(
  instagram?: string | null,
  website?: string | null,
  businessName?: string | null,
  verifiedReachable?: boolean | null,
): InstagramQualityResult {
  const raw = (instagram ?? "").trim();
  if (!raw) {
    return {
      value: null,
      handle: null,
      profileUrl: null,
      status: "missing",
      reason: "no_instagram",
      identityMatchScore: 0,
    };
  }

  const normalized = normalizeInstagram(raw);
  if (!normalized) {
    return {
      value: raw,
      handle: null,
      profileUrl: null,
      status: "invalid",
      reason: "invalid_or_non_profile_instagram_url",
      identityMatchScore: 0,
    };
  }

  // Reject malformed scraped handles that are actually bare domain names
  // (e.g. "instagram.com/deseoacoffeeshack.com/" where a website URL was
  // accidentally appended to instagram.com/).
  if (/\.(?:com|net|org|io|co|shop|biz|info|gov|edu)$/i.test(normalized.handle)) {
    return {
      value: raw,
      handle: null,
      profileUrl: null,
      status: "invalid",
      reason: "malformed_domain_as_instagram_handle",
      identityMatchScore: 0,
    };
  }

  const handleClean = normalized.handle.replace(/[._]/g, "");
  const siteDomain = extractWebsiteDomain(website);
  const domainRoot = siteDomain ? siteDomain.split(".")[0].replace(/[^a-z0-9]/g, "") : "";
  const bizTokens = normalizeTokens(businessName);
  const fullBizCompact = (businessName ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

  let matchScore = 0;
  if (domainRoot.length >= 4 && (handleClean.includes(domainRoot) || domainRoot.includes(handleClean))) {
    matchScore = Math.max(matchScore, 0.9);
  }
  if (fullBizCompact.length >= 4 && (handleClean.includes(fullBizCompact) || fullBizCompact.includes(handleClean))) {
    matchScore = Math.max(matchScore, 0.9);
  }
  if (bizTokens.length > 0) {
    const matchedTokens = bizTokens.filter((t) => handleClean.includes(t));
    if (matchedTokens.length > 0) {
      matchScore = Math.max(matchScore, matchedTokens.length / bizTokens.length);
    }
  }

  if (verifiedReachable === true && matchScore >= 0.5) {
    return {
      value: raw,
      handle: normalized.handle,
      profileUrl: normalized.profileUrl,
      status: "verified",
      reason: "verified_reachable_and_identity_matched",
      identityMatchScore: Number(matchScore.toFixed(2)),
    };
  }

  if (matchScore >= 0.5) {
    return {
      value: raw,
      handle: normalized.handle,
      profileUrl: normalized.profileUrl,
      status: "matched",
      reason: "handle_matches_business_identity",
      identityMatchScore: Number(matchScore.toFixed(2)),
    };
  }

  return {
    value: raw,
    handle: normalized.handle,
    profileUrl: normalized.profileUrl,
    status: "unverified",
    reason: "valid_profile_url_identity_unconfirmed",
    identityMatchScore: Number(matchScore.toFixed(2)),
  };
}

/**
 * Normalizes international phone formatting while preserving country codes
 * and never inventing missing digits.
 */
export function normalizeInternationalPhone(phone?: string | null): string | null {
  const raw = (phone ?? "").trim();
  if (!raw || !isValidPhone(raw)) return null;
  const hasPlus = raw.startsWith("+") || raw.startsWith("00");
  const digits = raw.replace(/\D/g, "");
  if (hasPlus) {
    const stripped = raw.startsWith("00") ? digits.slice(2) : digits;
    if (stripped.length < 7 || stripped.length > 15) return null;
    return `+${stripped}`;
  }
  // Preserve digits as-is without fabricating a country code
  return digits;
}

export function evaluatePhoneQuality(phone?: string | null): PhoneQualityResult {
  const raw = (phone ?? "").trim();
  if (!raw) {
    return {
      value: null,
      normalized: null,
      status: "missing",
      reason: "no_phone",
      hasCountryCode: false,
    };
  }
  if (!isValidPhone(raw)) {
    return {
      value: raw,
      normalized: null,
      status: "invalid",
      reason: "malformed_or_placeholder_phone",
      hasCountryCode: false,
    };
  }
  const normalized = normalizeInternationalPhone(raw);
  const hasCountryCode = Boolean(normalized && normalized.startsWith("+"));
  return {
    value: raw,
    normalized,
    status: hasCountryCode ? "matched" : "unverified",
    reason: hasCountryCode ? "valid_international_phone" : "valid_local_phone_no_country_code",
    hasCountryCode,
  };
}

export function evaluateLeadContactQuality(lead: {
  email?: string | null;
  instagram?: string | null;
  phone?: string | null;
  website?: string | null;
  businessName?: string | null;
  instagramVerified?: boolean | null;
}): LeadContactQuality {
  return {
    email: evaluateEmailQuality(lead.email, lead.website, lead.businessName),
    instagram: evaluateInstagramQuality(lead.instagram, lead.website, lead.businessName, lead.instagramVerified),
    phone: evaluatePhoneQuality(lead.phone),
  };
}
