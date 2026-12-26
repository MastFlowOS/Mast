/**
 * src/lib/contactVerification.ts
 *
 * Evidence-backed business contact & ownership verification.
 *
 * Moves MAST beyond "syntactically valid field" checks to verifying whether
 * an extracted email, phone, Instagram profile, website, and address actually
 * belong to the candidate business.
 *
 * Every channel produces a deterministic `ChannelEvidence` record with:
 *   - value / normalizedValue
 *   - source (URL or structured source identifier)
 *   - status: "verified" | "partially_verified" | "unverified" | "conflicting" | "invalid"
 *   - confidence: 0..100 (strictly derived from observed evidence, never fabricated)
 *   - reason: machine-readable explanation
 *
 * Zero network calls, zero extra API cost, zero browser launches.
 */

import { normalizeInstagram } from "./instagram.js";
import {
  isValidEmail,
  isValidPhone,
  isValidPhoneForCountry,
  isValidWebsite,
  normalizePhone,
} from "./leadValidation.js";
import { verifyAddressConsistency, type AddressVerificationEvidence } from "./addressValidation.js";

export type VerificationStatus =
  | "verified"
  | "partially_verified"
  | "unverified"
  | "conflicting"
  | "invalid";

export type ContactChannelName = "email" | "phone" | "instagram" | "website" | "address";

export interface ChannelEvidence {
  channel: ContactChannelName;
  value: string | null;
  normalizedValue: string | null;
  source: string | null;
  status: VerificationStatus;
  confidence: number;
  reason: string;
  verifiedAt?: string;
  details?: Record<string, unknown>;
}

export interface LeadContactVerificationBundle {
  email: ChannelEvidence;
  phone: ChannelEvidence;
  instagram: ChannelEvidence;
  website: ChannelEvidence;
  address: AddressVerificationEvidence;
  verifiedAt: string;
}

const MULTI_PART_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "org.au", "co.nz",
  "co.jp", "com.br", "com.mx", "co.za", "co.in", "com.sg", "com.hk",
  "com.tr", "com.eg", "co.kr", "com.ar", "com.co", "com.pe", "com.tw",
]);

export const FREE_EMAIL_PROVIDERS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "outlook.com",
  "hotmail.com", "live.com", "msn.com", "icloud.com", "me.com", "mac.com",
  "aol.com", "proton.me", "protonmail.com", "zoho.com", "gmx.com", "gmx.net",
  "mail.com", "fastmail.com", "comcast.net", "sbcglobal.net", "verizon.net",
  "att.net", "cox.net", "charter.net", "earthlink.net", "bellsouth.net",
  "optonline.net", "rogers.com", "shaw.ca", "btinternet.com", "sky.com",
]);

/**
 * Restricted / non-general mailbox local-parts that should NOT be treated as a
 * verified general business outreach contact (e.g. press/PR, ADA/accessibility,
 * careers/HR, legal/compliance, billing/accounting).
 */
export const RESTRICTED_EMAIL_LOCAL_PARTS = new Set([
  "press", "media", "pr", "publicity", "newsroom", "editorial", "journalists",
  "accessibility", "ada", "legal", "privacy", "dmca", "copyright", "compliance",
  "dpo", "gdpr", "ccpa", "careers", "career", "jobs", "hr", "hiring",
  "recruiting", "recruitment", "talent", "peopleops", "billing", "accounting",
  "invoices", "invoice", "accounts", "ap", "ar", "payroll", "finance",
  "investors", "investor", "ir", "donations", "donation", "sponsorship",
  "sponsorships", "fundraising", "security", "abuse", "postmaster", "webmaster",
  "hostmaster", "unsubscribe", "noreply", "no-reply", "donotreply", "do-not-reply",
  "mailer-daemon", "bounce", "spam", "phishing",
]);

const RESTRICTED_EMAIL_PREFIX_RE =
  /^(?:press|media|pr|publicity|newsroom|accessibility|ada|careers|jobs|hr|hiring|recruiting|legal|privacy|dmca|billing|accounting|invoices|investors|fundraising|sponsorships?)[._\-+]/i;

/**
 * Role-based mailboxes commonly operated by venues, shopping districts,
 * landlords, or tourism bureaus rather than a tenant business itself.
 * These are NOT automatically invalid when the domain is demonstrably
 * tenant-owned, but they must never establish tenant ownership on an
 * unowned, venue/host, or directory/tourism domain.
 */
export const VENUE_OPERATOR_EMAIL_LOCAL_PARTS = new Set([
  "events", "event", "leasing", "lease", "tourism", "visitor", "visitors",
  "concierge", "tenants", "tenant", "propertymanagement", "destination",
]);

const VENUE_OPERATOR_EMAIL_PREFIX_RE =
  /^(?:events?|leasing|lease|tourism|visitors?|concierge|tenants?)[._\-+]/i;

/**
 * URL path segments indicative of third-party directory / business listing
 * pages (e.g. `fortworth.com/listings/montgomery-street-cafe/2377/`).
 * Explicitly excludes legitimate multi-location business paths such as
 * `/locations/`, `/location/`, `/pages/`, `/stores/`, `/about/`.
 */
const DIRECTORY_LISTING_PATH_RE =
  /\/(listings?|directory|business-directory|businesses|member(?:s|ship)?|places|venues?)(?:\/|$)/i;

/**
 * Hostname patterns typical of city tourism boards, CVBs, destination
 * marketing organizations, and chambers of commerce (e.g. `visitfortworth.com`,
 * `discoverclearfork.com`, `experiencecolumbus.com`, `choosechicago.com`).
 */
const TOURISM_OR_CVB_HOST_PREFIX_RE =
  /^(?:visit|discover|explore|experience|downtown|choose|destination|gotovisit)[a-z0-9]{3,}$/i;

const TOURISM_OR_CVB_HOST_TOKEN_RE =
  /(?:tourism|visitorsbureau|visitbureau|cvb|chamberofcommerce|cityguide|destinationguide)/i;

/**
 * Instagram handle prefixes typical of city tourism / destination / venue
 * discovery accounts (e.g. `@visitfortworth`, `@discoverclearfork`).
 */
const TOURISM_OR_DESTINATION_IG_PREFIX_RE =
  /^(visit|discover|explore|experience|downtown|choose|destination)([._]?[a-z0-9]{3,})$/i;

/**
 * Third-party PR / marketing / web-design / SaaS-form domain stems that
 * frequently leak into business websites (footers, press pages, form embeds).
 */
const THIRD_PARTY_AGENCY_OR_VENDOR_DOMAIN_TOKENS = [
  "marketing", "strategies", "strategy", "publicrelations", "prgroup", "pragency",
  "communications", "webdesign", "webdev", "digitalagency", "creativeagency",
  "mediagroup", "powerfulform", "formbuilder", "jotform", "typeform", "wufoo",
  "formspree", "cognitoforms", "paperform", "elfsight", "powr", "judgeme",
  "yotpo", "okendo", "gorgias", "zendesk", "freshdesk", "intercom", "tidio",
  "livechat", "spothopper", "popmenu", "bentobox", "getbento", "chownow",
  "toasttab", "getsauce", "doordash", "ubereats", "grubhub", "allsetnow",
];

const SOCIAL_SITE_DOMAINS = new Set([
  "instagram.com", "instagr.am", "facebook.com", "fb.com", "fb.me",
  "twitter.com", "x.com", "tiktok.com", "linkedin.com", "youtube.com",
  "youtu.be", "pinterest.com", "snapchat.com", "threads.net",
]);

const DIRECTORY_SITE_DOMAINS = new Set([
  "yelp.com", "yelp.co.uk", "yelp.ca", "yelp.com.au", "yelp.de", "yelp.fr",
  "tripadvisor.com", "yellowpages.com", "foursquare.com", "mapquest.com",
  "bbb.org", "manta.com", "nextdoor.com", "zomato.com", "trustpilot.com",
  "superpages.com", "whitepages.com", "angieslist.com", "angi.com",
  "thumbtack.com", "chamberofcommerce.com", "local.yahoo.com", "bing.com",
]);

const THIRD_PARTY_MARKETPLACE_DOMAINS = new Set([
  "doordash.com", "ubereats.com", "grubhub.com", "postmates.com",
  "seamless.com", "trycaviar.com", "deliveroo.com", "deliveroo.co.uk",
  "justeat.com", "just-eat.co.uk", "allsetnow.com", "eatstreet.com",
  "beyondmenu.com", "menufy.com", "slicelife.com", "order.online",
  "opentable.com", "resy.com", "exploretock.com", "chownow.com",
]);

const HOSTED_STOREFRONT_DOMAINS = new Set([
  "square.site", "squareup.com", "myshopify.com", "squarespace.com",
  "wixsite.com", "godaddysites.com", "weebly.com", "carrd.co",
  "webflow.io", "wordpress.com", "business.site", "sites.google.com",
  "toasttab.com", "popmenu.com", "bentobox.com", "getbento.com",
  "linktr.ee", "linktree.com", "booksy.com", "vagaro.com", "fresha.com",
  "mindbodyonline.com", "acuityscheduling.com", "calendly.com",
]);

/**
 * Generic industry/geo words that must NOT by themselves prove ownership
 * between a business name and an unrelated email domain or Instagram handle
 * (e.g. "Cafe Adora" must NOT match "@cafearomanyc" solely on "cafe" + "nyc").
 */
const GENERIC_IDENTITY_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "our", "your", "official", "real",
  "coffee", "cafe", "café", "espresso", "roasters", "roaster", "roastery",
  "bakery", "bakehouse", "patisserie", "pastry", "bistro", "kitchen",
  "restaurant", "bar", "pub", "grill", "lounge", "house", "shop", "store",
  "market", "marketplace", "tea", "juice", "donut", "bagel", "deli",
  "breakfast", "brunch", "diner", "food", "foods", "eats", "eatery",
  "company", "co", "inc", "llc", "ltd", "corp", "group", "hospitality",
  "usa", "us", "nyc", "ny", "la", "sf", "chi", "chicago", "manhattan",
  "brooklyn", "queens", "bronx", "los", "angeles", "hollywood", "west",
  "east", "north", "south", "midtown", "downtown", "uptown", "upper",
  "lower", "side", "studio", "city", "park", "street", "ave", "blvd",
  "place", "square", "center", "club", "salon", "spa", "clinic", "service",
  "services", "goods", "boutique", "original", "authentic", "artisan",
  "craft", "fresh", "local", "best", "new", "york", "california", "texas",
  "miami", "austin", "seattle", "boston", "london", "paris", "dubai",
  "cairo", "online", "web", "app", "site", "info", "hello", "contact",
  "support", "team", "admin", "sales", "events", "catering", "orders",
  // Healthcare, dental & local-service generic category terms that must NOT
  // prove brand ownership on their own (e.g. "@random.dentistry" != "Cera Dentistry")
  "dental", "dentist", "dentists", "dentistry", "orthodontics", "orthodontist",
  "pediatric", "cosmetic", "implant", "implants", "smile", "smiles",
  "dds", "dmd", "practice", "associates", "family", "care", "medical",
  "health", "wellness", "therapy", "chiropractic", "barber", "fitness",
  "pilates", "yoga", "law", "legal", "realty", "roofing", "plumbing",
  "hvac", "surgery", "surgical", "oral",
]);

export function extractHostname(url?: string | null): string {
  if (!url || typeof url !== "string") return "";
  let s = url.trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    return (new URL(s).hostname || "").toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function registrableDomain(hostOrUrl?: string | null): string {
  const host = hostOrUrl && hostOrUrl.includes("://")
    ? extractHostname(hostOrUrl)
    : (hostOrUrl || "").trim().toLowerCase().replace(/^www\./, "").split("/")[0].split(":")[0];
  if (!host || !host.includes(".")) return "";
  const parts = host.split(".").filter(Boolean);
  if (parts.length < 2) return "";
  const tail2 = parts.slice(-2).join(".");
  if (MULTI_PART_TLDS.has(tail2) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return tail2;
}

function domainStem(domain: string): string {
  const reg = registrableDomain(domain);
  if (!reg) return "";
  const label = reg.split(".")[0] || "";
  return label.replace(/[^a-z0-9]/g, "");
}

function normalizeAlphaNum(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

const VENUE_QUALIFIER_STRICT_RE = /^(.+?)\s+(?:inside|within|@)\s+(.+)$/i;
const VENUE_QUALIFIER_LOCATIVE_RE = /^(.+?)\s+(?:at|in)\s+(.+)$/i;

interface BrandTokensResult {
  /** Primary distinctive brand tokens (excluding venue/district qualifiers when split). */
  distinctive: string[];
  /** Distinctive tokens belonging to a trailing venue/district/host qualifier (e.g. "clearfork" in "The Trailhead at Clearfork"). */
  qualifierTokens: string[];
  /** Non-article words from the tenant portion (used to avoid penalizing integrated names like "Breakfast at Tiffany's"). */
  tenantNonArticle: string[];
  /** All tokens across the tenant portion (length >= 2). */
  all: string[];
  /** All tokens across the full raw name (length >= 2). */
  fullAll: string[];
  acronyms: string[];
  joined: string;
  fullJoined: string;
  hasVenueQualifier: boolean;
}

function extractBrandTokens(name?: string | null): BrandTokensResult {
  if (!name) {
    return {
      distinctive: [],
      qualifierTokens: [],
      tenantNonArticle: [],
      all: [],
      fullAll: [],
      acronyms: [],
      joined: "",
      fullJoined: "",
      hasVenueQualifier: false,
    };
  }
  // Strip trademark/copyright symbols BEFORE NFKD so "SmileSpace™" does not
  // decompose into "smilespacetm" and fail to match "smilespace.com".
  const ascii = name
    .replace(/[™®©\u2122\u00ae\u00a9]/g, " ")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  // Separate tenant identity from trailing venue/district/host qualifiers such as:
  //   "The Trailhead at Clearfork"       -> tenant="the trailhead", qualifier="clearfork"
  //   "Coffee Shop inside Shopping District" -> tenant="coffee shop", qualifier="shopping district"
  //   "Restaurant @ Hotel Name"          -> tenant="restaurant", qualifier="hotel name"
  //   "One Line Coffee at Capitol Square" -> tenant="one line coffee", qualifier="capitol square"
  // Strip trailing location dash suffixes only after checking explicit qualifiers.
  let tenantPart = ascii;
  let qualifierPart = "";
  let hasVenueQualifier = false;

  const strictMatch = ascii.match(VENUE_QUALIFIER_STRICT_RE);
  if (strictMatch && strictMatch[1].trim().length >= 2 && strictMatch[2].trim().length >= 2) {
    tenantPart = strictMatch[1].trim();
    qualifierPart = strictMatch[2].trim();
    hasVenueQualifier = true;
  } else {
    const locMatch = ascii.match(VENUE_QUALIFIER_LOCATIVE_RE);
    if (locMatch && locMatch[1].trim().length >= 2 && locMatch[2].trim().length >= 2) {
      const candTenant = locMatch[1].trim();
      const candQual = locMatch[2].trim();
      const candTenantRaw = candTenant.match(/[a-z0-9]+/g) ?? [];
      const candTenantNonArticle = candTenantRaw.filter(
        (t) => !["the", "a", "an", "and", "of"].includes(t),
      );
      // Treat "at"/"in" as a venue/district qualifier only when the tenant prefix
      // has meaningful identity (not a bare article like "The at ...").
      if (candTenantNonArticle.length >= 1) {
        tenantPart = candTenant;
        qualifierPart = candQual;
        hasVenueQualifier = true;
      }
    }
  }

  const fullRawTokens = ascii.match(/[a-z0-9]+/g) ?? [];
  const tenantRawTokens = tenantPart.match(/[a-z0-9]+/g) ?? [];
  const qualRawTokens = qualifierPart ? (qualifierPart.match(/[a-z0-9]+/g) ?? []) : [];

  const fullAll = fullRawTokens.filter((t) => t.length >= 2);
  const all = tenantRawTokens.filter((t) => t.length >= 2);
  const distinctive = all.filter((t) => t.length >= 3 && !GENERIC_IDENTITY_STOPWORDS.has(t));
  const tenantNonArticle = tenantRawTokens.filter(
    (t) => t.length >= 2 && !["the", "a", "an", "and", "of", "at", "in", "on", "by", "to"].includes(t),
  );
  const qualifierTokens = qualRawTokens.filter(
    (t) => t.length >= 3 && !GENERIC_IDENTITY_STOPWORDS.has(t) && !distinctive.includes(t),
  );

  // Build initials acronyms from the tenant portion so a trailing venue qualifier
  // cannot create false acronyms for the host organization.
  const acronyms: string[] = [];
  const nonStopForAcronym = tenantRawTokens.filter(
    (t) => !["the", "and", "of", "in", "at", "by", "on", "to", "a"].includes(t),
  );
  if (nonStopForAcronym.length >= 2) {
    const fullInitials = nonStopForAcronym.map((t) => t[0]).join("");
    if (fullInitials.length >= 2) acronyms.push(fullInitials);
    const first3 = nonStopForAcronym.slice(0, 3).map((t) => t[0]).join("");
    if (first3.length >= 3 && first3 !== fullInitials) acronyms.push(first3);
  }
  if (distinctive.length >= 2) {
    const distInitials = distinctive.map((t) => t[0]).join("");
    if (distInitials.length >= 2 && !acronyms.includes(distInitials)) {
      acronyms.push(distInitials);
    }
  }

  return {
    distinctive,
    qualifierTokens,
    tenantNonArticle,
    all,
    fullAll,
    acronyms,
    joined: all.join(""),
    fullJoined: fullAll.join(""),
    hasVenueQualifier,
  };
}

function extractUrlPath(url?: string | null): string {
  if (!url || typeof url !== "string") return "";
  let s = url.trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    return (new URL(s).pathname || "").toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Checks whether a target identifier (domain stem or handle) matches ONLY a
 * trailing venue/district qualifier token (e.g. "clearfork" in "The Trailhead
 * at Clearfork") without matching the tenant's own brand identity.
 */
function matchesOnlyVenueQualifier(
  targetRaw: string,
  brand: BrandTokensResult,
): string | null {
  if (!brand.hasVenueQualifier || brand.qualifierTokens.length === 0) return null;
  const target = normalizeAlphaNum(targetRaw);
  if (!target || target.length < 3) return null;

  // If the target contains the full joined business name (e.g. "breakfastattiffanys"
  // for "Breakfast at Tiffany's") or matches any distinctive tenant brand token (e.g.
  // "fox" in "foxinthesnow" or "trailhead" in "trailheadatclearfork"), it is NOT
  // a host-only venue identifier. Generic stopwords like "shop" must never rescue
  // a host domain such as "shoppingdistrict.com".
  if (brand.fullJoined.length >= 6 && target.includes(brand.fullJoined)) {
    return null;
  }
  for (const tok of brand.distinctive) {
    if (tok.length >= 4 && target.includes(tok)) return null;
    if (tok.length === 3 && (target === tok || target.startsWith(tok) || target.endsWith(tok))) return null;
  }

  for (const qTok of brand.qualifierTokens) {
    if (qTok.length >= 4 && target.includes(qTok)) return qTok;
    if (qTok.length === 3 && (target === qTok || target.startsWith(qTok) || target.endsWith(qTok))) return qTok;
  }
  return null;
}

/**
 * Classifies whether a website URL is a non-tenant third-party destination
 * (directory/listing page, city tourism/CVB site, social profile, marketplace,
 * hosted storefront, or host-venue operator site) using hostname, URL path,
 * and tenant brand identity together.
 */
function classifyWebsiteOwnershipExclusion(
  websiteUrl?: string | null,
  businessName?: string | null,
  finalUrl?: string | null,
): {
  excluded: boolean;
  status?: VerificationStatus;
  confidence?: number;
  reason?: string;
  category?: string;
  details?: Record<string, unknown>;
} {
  const raw = (websiteUrl || "").trim();
  if (!raw) return { excluded: false };
  const effectiveUrl = (finalUrl || raw).trim();
  const host = extractHostname(effectiveUrl);
  const reg = registrableDomain(host);
  const stem = domainStem(reg);
  const path = extractUrlPath(effectiveUrl);
  const lowUrl = effectiveUrl.toLowerCase();

  if (host === "google.com" && lowUrl.includes("/maps")) {
    return {
      excluded: true,
      status: "invalid",
      confidence: 0,
      reason: "google_maps_url_not_website",
      category: "directory",
      details: { host, category: "directory" },
    };
  }
  if (matchesDomainHost(host, SOCIAL_SITE_DOMAINS)) {
    return {
      excluded: true,
      status: "invalid",
      confidence: 10,
      reason: `social_profile_not_website:${reg}`,
      category: "social_profile",
      details: { host, category: "social_profile" },
    };
  }
  if (matchesDomainHost(host, DIRECTORY_SITE_DOMAINS)) {
    return {
      excluded: true,
      status: "invalid",
      confidence: 10,
      reason: `third_party_directory_not_website:${reg}`,
      category: "third_party_directory",
      details: { host, category: "third_party_directory" },
    };
  }
  if (matchesDomainHost(host, THIRD_PARTY_MARKETPLACE_DOMAINS)) {
    return {
      excluded: true,
      status: "unverified",
      confidence: 25,
      reason: `third_party_marketplace_portal:${reg}`,
      category: "third_party_marketplace",
      details: { host, category: "third_party_marketplace" },
    };
  }
  if (matchesDomainHost(host, HOSTED_STOREFRONT_DOMAINS)) {
    return {
      excluded: true,
      status: "partially_verified",
      confidence: 70,
      reason: `hosted_storefront_platform:${reg}`,
      category: "hosted_storefront",
      details: { host, category: "hosted_storefront" },
    };
  }

  const brand = extractBrandTokens(businessName);
  const tenantMatchesStem = Boolean(
    stem &&
      (brand.distinctive.some(
        (tok) =>
          (tok.length >= 4 && stem.includes(tok)) ||
          (tok.length === 3 && (stem === tok || stem.startsWith(tok) || stem.endsWith(tok))),
      ) ||
        (brand.fullJoined.length >= 6 && stem.includes(brand.fullJoined))),
  );

  // Directory / listing path heuristic (e.g. fortworth.com/listings/montgomery-street-cafe/2377/).
  // Combined with brand identity so a business whose own domain matches its name
  // (e.g. "Apex Listings" on apexlistings.com/listings/...) is never misclassified.
  const dirPathMatch = path.match(DIRECTORY_LISTING_PATH_RE);
  if (dirPathMatch && !tenantMatchesStem) {
    return {
      excluded: true,
      status: "invalid",
      confidence: 10,
      reason: `third_party_directory_listing_path:${reg}`,
      category: "third_party_directory",
      details: { host, domain: reg, category: "third_party_directory", matchedPath: dirPathMatch[1] },
    };
  }

  // City tourism / CVB / destination organization hostname detection
  // (e.g. visitfortworth.com, discoverclearfork.com, experiencecolumbus.com).
  // Preserves legitimate businesses whose own tenant name starts with that word.
  if (stem && !tenantMatchesStem) {
    const isTourismPrefix = TOURISM_OR_CVB_HOST_PREFIX_RE.test(stem);
    const isTourismToken = TOURISM_OR_CVB_HOST_TOKEN_RE.test(stem);
    if (isTourismPrefix || isTourismToken) {
      const bizPrefixMatch = brand.tenantNonArticle.some(
        (t) => t.length >= 4 && stem.startsWith(t),
      );
      if (!bizPrefixMatch) {
        return {
          excluded: true,
          status: "invalid",
          confidence: 10,
          reason: `third_party_tourism_or_cvb_domain:${reg}`,
          category: "third_party_tourism",
          details: { host, domain: reg, category: "third_party_tourism" },
        };
      }
    }
  }

  // Host venue / shopping district / landlord domain mismatch
  // (e.g. "The Trailhead at Clearfork" with website clearfork1848.com).
  const matchedVenueQual = matchesOnlyVenueQualifier(stem, brand);
  if (matchedVenueQual) {
    return {
      excluded: true,
      status: "conflicting",
      confidence: 15,
      reason: `venue_or_host_domain_not_tenant:${matchedVenueQual}`,
      category: "venue_or_host_operator",
      details: { host, domain: reg, category: "venue_or_host_operator", matchedQualifier: matchedVenueQual },
    };
  }

  return { excluded: false };
}

function matchesDomainHost(host: string, set: ReadonlySet<string>): boolean {
  if (!host) return false;
  if (set.has(host)) return true;
  for (const d of set) {
    if (host === d || host.endsWith("." + d)) return true;
  }
  return false;
}

/**
 * Checks whether a target identifier (Instagram handle or email domain/local)
 * shares genuine brand identity with the business name or website domain.
 */
function hasBrandAffinity(
  targetRaw: string,
  businessName?: string | null,
  websiteUrl?: string | null,
): { matched: boolean; strength: "strong" | "moderate" | "none"; reason: string } {
  const target = normalizeAlphaNum(targetRaw);
  if (!target || target.length < 2) {
    return { matched: false, strength: "none", reason: "empty_target" };
  }

  // 1. Compare against website domain stem (strongest signal ONLY when site is genuinely tenant-owned)
  const webHost = extractHostname(websiteUrl);
  const webReg = registrableDomain(webHost);
  const webStem = domainStem(webReg);
  const webExclusion = classifyWebsiteOwnershipExclusion(websiteUrl, businessName);
  const isThirdPartyWeb =
    webExclusion.excluded ||
    matchesDomainHost(webHost, SOCIAL_SITE_DOMAINS) ||
    matchesDomainHost(webHost, DIRECTORY_SITE_DOMAINS) ||
    matchesDomainHost(webHost, THIRD_PARTY_MARKETPLACE_DOMAINS) ||
    matchesDomainHost(webHost, HOSTED_STOREFRONT_DOMAINS);

  if (webStem && !isThirdPartyWeb && webStem.length >= 4) {
    if (target === webStem || target.includes(webStem) || (target.length >= 5 && webStem.includes(target))) {
      return { matched: true, strength: "strong", reason: `matches_website_domain:${webStem}` };
    }
    // Strip common trailing niche/geo words from both and compare core brand stem
    const stripGeneric = (s: string) =>
      s.replace(/(?:coffee|cafe|bakery|roasters|roaster|shop|bar|nyc|la|usa|us|co|official|eat|the|drink)+/g, "");
    const coreWeb = stripGeneric(webStem);
    const coreTarget = stripGeneric(target);
    if (coreWeb.length >= 4 && coreTarget.length >= 4 && (coreTarget.includes(coreWeb) || coreWeb.includes(coreTarget))) {
      return { matched: true, strength: "strong", reason: `matches_website_core:${coreWeb}` };
    }
  }

  // 2. Compare against distinctive tenant business name tokens
  const brand = extractBrandTokens(businessName);

  // If the target matches the full integrated business name (e.g. "breakfastattiffanys"
  // for "Breakfast at Tiffany's"), preserve it as a strong match before qualifier filtering.
  if (brand.fullJoined.length >= 6 && (target === brand.fullJoined || target.includes(brand.fullJoined))) {
    return { matched: true, strength: "strong", reason: `matches_full_business_name:${brand.fullJoined}` };
  }

  for (const tok of brand.distinctive) {
    if (tok.length >= 4 && target.includes(tok)) {
      return { matched: true, strength: "strong", reason: `matches_brand_token:${tok}` };
    }
    // 3-char distinctive token (e.g. "tap", "oma", "kaf", "red", "fox"): require exact or boundary match
    if (tok.length === 3 && (target === tok || target.startsWith(tok) || target.endsWith(tok))) {
      return { matched: true, strength: "strong", reason: `matches_short_brand_token:${tok}` };
    }
  }

  // 3. Multi-word distinctive concatenation (handles truncated brand names like "millefeuille")
  if (brand.distinctive.length >= 2) {
    const joinedDist = brand.distinctive.join("");
    if (joinedDist.length >= 5 && (target.includes(joinedDist.slice(0, 5)) || joinedDist.includes(target.slice(0, 5)))) {
      return { matched: true, strength: "moderate", reason: `matches_brand_stem:${joinedDist.slice(0, 6)}` };
    }
  }

  // 4. Acronym match (e.g. "Our Mutual City Coffee Company" -> "omc" in "omccoffeeco")
  for (const acr of brand.acronyms) {
    if (acr.length >= 3 && target.startsWith(acr)) {
      return { matched: true, strength: "moderate", reason: `matches_brand_acronym:${acr}` };
    }
  }

  // 5. Fallback when the ENTIRE business name consists only of generic words
  //    (e.g., "The Coffee Shop") AND has no venue qualifier: require the full joined non-article name.
  if (brand.distinctive.length === 0 && !brand.hasVenueQualifier && brand.all.length > 0) {
    const nonArticle = brand.all.filter((t) => t !== "the" && t !== "and").join("");
    if (nonArticle.length >= 5 && target.includes(nonArticle)) {
      return { matched: true, strength: "moderate", reason: `matches_full_generic_name:${nonArticle}` };
    }
  }

  return { matched: false, strength: "none", reason: "no_brand_or_domain_overlap" };
}

function isAgencyOrVendorDomain(domain: string, businessName?: string | null): boolean {
  const stem = domainStem(domain);
  if (!stem) return false;
  const bizAlpha = normalizeAlphaNum(businessName || "");
  for (const tok of THIRD_PARTY_AGENCY_OR_VENDOR_DOMAIN_TOKENS) {
    if (stem.includes(tok) && !bizAlpha.includes(tok)) {
      return true;
    }
  }
  return false;
}

/**
 * Classifies and verifies a business website URL.
 */
export function verifyWebsiteForBusiness(params: {
  website?: string | null;
  businessName?: string | null;
  source?: string | null;
  websiteReachable?: boolean | null;
  finalUrl?: string | null;
  phoneCorroborated?: boolean | null;
  addressCorroborated?: boolean | null;
}): ChannelEvidence {
  const raw = (params.website || "").trim();
  const source = params.source ?? "google_maps";
  if (!raw) {
    return {
      channel: "website",
      value: null,
      normalizedValue: null,
      source: null,
      status: "invalid",
      confidence: 0,
      reason: "missing_website",
    };
  }
  if (!isValidWebsite(raw)) {
    return {
      channel: "website",
      value: raw,
      normalizedValue: null,
      source,
      status: "invalid",
      confidence: 0,
      reason: "invalid_website_syntax",
    };
  }

  const host = extractHostname(params.finalUrl || raw);
  const reg = registrableDomain(host);

  // Run third-party directory, tourism/CVB, social, marketplace, hosted storefront,
  // and venue/host operator classification BEFORE cross-source phone/address
  // corroboration so a directory listing or venue website displaying the tenant's
  // phone/address can never be upgraded into a verified business-owned website.
  const exclusion = classifyWebsiteOwnershipExclusion(raw, params.businessName, params.finalUrl);
  if (exclusion.excluded) {
    return {
      channel: "website",
      value: raw,
      normalizedValue: exclusion.status === "invalid" && exclusion.reason === "google_maps_url_not_website" ? null : raw,
      source,
      status: exclusion.status!,
      confidence: exclusion.confidence!,
      reason: exclusion.reason!,
      details: exclusion.details,
    };
  }

  const affinity = hasBrandAffinity(domainStem(reg), params.businessName, null);
  if (params.websiteReachable === false) {
    return {
      channel: "website",
      value: raw,
      normalizedValue: raw,
      source,
      status: "unverified",
      confidence: 45,
      reason: "owned_domain_unreachable",
      details: { host, domain: reg, brandAffinity: affinity.reason },
    };
  }

  if (affinity.matched) {
    return {
      channel: "website",
      value: raw,
      normalizedValue: raw,
      source,
      status: "verified",
      confidence: params.websiteReachable === true ? 95 : 88,
      reason: `owned_domain_brand_matched:${affinity.reason}`,
      details: { host, domain: reg },
    };
  }

  // Legitimate doctor/founder/creative custom domains (e.g. vkdds.com for
  // "Bright Smile Dental", 34teeth.com for "Park West Dental") whose reachable
  // page independently corroborates the Google Maps phone and/or address.
  if (
    params.websiteReachable === true &&
    (params.phoneCorroborated === true || params.addressCorroborated === true)
  ) {
    const corrParts = [
      params.phoneCorroborated ? "phone" : "",
      params.addressCorroborated ? "address" : "",
    ].filter(Boolean);
    return {
      channel: "website",
      value: raw,
      normalizedValue: raw,
      source: "google_maps+website",
      status: "verified",
      confidence: params.phoneCorroborated && params.addressCorroborated ? 95 : 90,
      reason: `owned_domain_cross_source_corroborated:${corrParts.join("+")}`,
      details: {
        host,
        domain: reg,
        phoneCorroborated: Boolean(params.phoneCorroborated),
        addressCorroborated: Boolean(params.addressCorroborated),
      },
    };
  }

  return {
    channel: "website",
    value: raw,
    normalizedValue: raw,
    source,
    status: "partially_verified",
    confidence: params.websiteReachable === true ? 80 : 72,
    reason: "owned_custom_domain",
    details: { host, domain: reg },
  };
}

/**
 * Verifies an email address for syntax, role appropriateness (general business
 * vs press/PR/compliance/careers), and business ownership affinity.
 */
export function verifyEmailForBusiness(params: {
  email?: string | null;
  businessName?: string | null;
  website?: string | null;
  source?: string | null;
  contextRole?: string | null;
}): ChannelEvidence {
  const raw = (params.email || "").trim().toLowerCase();
  const source = params.source ?? null;

  if (!raw) {
    return {
      channel: "email",
      value: null,
      normalizedValue: null,
      source: null,
      status: "invalid",
      confidence: 0,
      reason: "missing_email",
    };
  }
  if (!isValidEmail(raw)) {
    return {
      channel: "email",
      value: raw,
      normalizedValue: null,
      source,
      status: "invalid",
      confidence: 0,
      reason: "invalid_email_syntax_or_vendor",
    };
  }

  const [local, domain] = raw.split("@");
  const emailReg = registrableDomain(domain);
  const webReg = registrableDomain(params.website);
  const webExclusion = classifyWebsiteOwnershipExclusion(params.website, params.businessName);
  const websiteIsNonTenant =
    webExclusion.excluded && webExclusion.category !== "hosted_storefront";
  const effectiveOwnedWebReg = websiteIsNonTenant ? "" : webReg;
  const brand = extractBrandTokens(params.businessName);
  const emailStem = domainStem(emailReg);
  const isVenueOperatorRole =
    VENUE_OPERATOR_EMAIL_LOCAL_PARTS.has(local) || VENUE_OPERATOR_EMAIL_PREFIX_RE.test(local);

  // 1. Explicit press/agency/developer page-context annotation from ContactWorker
  if (params.contextRole === "press_or_media" || params.contextRole === "agency_or_developer") {
    return {
      channel: "email",
      value: raw,
      normalizedValue: raw,
      source,
      status: "unverified",
      confidence: 25,
      reason: `context_flagged_${params.contextRole}`,
      details: { local, domain: emailReg, roleType: params.contextRole },
    };
  }

  // 2. Restricted non-general mailbox role (press@, media@, pr@, accessibility@, careers@, legal@, etc.)
  if (RESTRICTED_EMAIL_LOCAL_PARTS.has(local) || RESTRICTED_EMAIL_PREFIX_RE.test(local)) {
    return {
      channel: "email",
      value: raw,
      normalizedValue: raw,
      source,
      status: "unverified",
      confidence: 30,
      reason: `restricted_non_general_role:${local}`,
      details: { local, domain: emailReg, roleType: "restricted_non_general" },
    };
  }

  // 2b. Reject email domains belonging to a rejected third-party directory,
  //     tourism/CVB organization, or host venue/landlord operator rather than
  //     the tenant business (e.g. drewhays@fortworth.com, events@clearfork1848.com).
  const emailDomainAsSiteExclusion = classifyWebsiteOwnershipExclusion(`https://${emailReg}`, params.businessName);
  if (
    emailDomainAsSiteExclusion.excluded &&
    (emailDomainAsSiteExclusion.category === "third_party_directory" ||
      emailDomainAsSiteExclusion.category === "third_party_tourism" ||
      emailDomainAsSiteExclusion.category === "venue_or_host_operator")
  ) {
    return {
      channel: "email",
      value: raw,
      normalizedValue: null,
      source,
      status: "conflicting",
      confidence: 12,
      reason: `directory_tourism_or_venue_email_domain:${emailReg}`,
      details: {
        local,
        domain: emailReg,
        websiteDomain: webReg || null,
        roleType: emailDomainAsSiteExclusion.category,
      },
    };
  }
  if (
    websiteIsNonTenant &&
    webReg &&
    (emailReg === webReg || domain.endsWith("." + webReg))
  ) {
    return {
      channel: "email",
      value: raw,
      normalizedValue: null,
      source,
      status: "conflicting",
      confidence: 12,
      reason: `non_tenant_website_email_domain:${emailReg}`,
      details: {
        local,
        domain: emailReg,
        websiteDomain: webReg,
        websiteExclusionReason: webExclusion.reason,
        roleType: webExclusion.category ?? "non_tenant_website",
      },
    };
  }

  // 3. Exact or subdomain match with the business's own verified/owned website domain
  if (effectiveOwnedWebReg && (emailReg === effectiveOwnedWebReg || domain.endsWith("." + effectiveOwnedWebReg))) {
    if (isVenueOperatorRole) {
      // Role-based venue/operator mailbox on a genuinely owned business domain:
      // never blindly marked invalid, but requires tenant brand support rather than
      // blind "verified" promotion (e.g. leasing@ on an unrelated custom domain).
      const tenantAffinity = hasBrandAffinity(emailStem, params.businessName, null);
      if (!tenantAffinity.matched) {
        return {
          channel: "email",
          value: raw,
          normalizedValue: raw,
          source: source ?? "website",
          status: "unverified",
          confidence: 35,
          reason: `venue_operator_role_without_tenant_brand:${local}`,
          details: { local, domain: emailReg, websiteDomain: effectiveOwnedWebReg, roleType: "venue_operator_role" },
        };
      }
      return {
        channel: "email",
        value: raw,
        normalizedValue: raw,
        source: source ?? "website",
        status: "partially_verified",
        confidence: 65,
        reason: `venue_operator_role_on_tenant_domain:${local}`,
        details: { local, domain: emailReg, websiteDomain: effectiveOwnedWebReg, roleType: "venue_operator_role" },
      };
    }
    const highTrustSource = source === "mailto" || source === "jsonld" || source === "contact_page" || source === "script_json";
    return {
      channel: "email",
      value: raw,
      normalizedValue: raw,
      source: source ?? "website",
      status: "verified",
      confidence: highTrustSource ? 95 : 88,
      reason: "own_website_domain_match",
      details: { local, domain: emailReg, websiteDomain: effectiveOwnedWebReg, roleType: "general_business" },
    };
  }

  // 3b. Venue/operator role mailbox (events@, leasing@, tourism@, visitor@, visitors@)
  //     not on an owned tenant domain must not be treated as tenant-owned without
  //     strong tenant brand affinity on the domain itself.
  if (isVenueOperatorRole && !FREE_EMAIL_PROVIDERS.has(emailReg)) {
    const tenantDomainAffinity = hasBrandAffinity(emailStem, params.businessName, null);
    if (!tenantDomainAffinity.matched) {
      const venueQual = matchesOnlyVenueQualifier(emailStem, brand);
      return {
        channel: "email",
        value: raw,
        normalizedValue: venueQual ? null : raw,
        source,
        status: venueQual ? "conflicting" : "unverified",
        confidence: venueQual ? 15 : 30,
        reason: venueQual
          ? `venue_operator_role_on_host_domain:${local}@${emailReg}`
          : `venue_operator_role_without_tenant_ownership:${local}`,
        details: { local, domain: emailReg, roleType: "venue_operator_role" },
      };
    }
  }

  // 4. Legitimate free email provider (gmail.com, icloud.com, yahoo.com, etc.)
  //    Never reject small businesses solely for using Gmail/iCloud!
  if (FREE_EMAIL_PROVIDERS.has(emailReg)) {
    const localAffinity = hasBrandAffinity(local, params.businessName, params.website);
    if (localAffinity.matched) {
      return {
        channel: "email",
        value: raw,
        normalizedValue: raw,
        source: source ?? "website",
        status: "verified",
        confidence: 85,
        reason: `free_provider_brand_matched:${localAffinity.reason}`,
        details: { local, domain: emailReg, freeProvider: true, roleType: "general_business" },
      };
    }
    if (websiteIsNonTenant || isVenueOperatorRole) {
      return {
        channel: "email",
        value: raw,
        normalizedValue: raw,
        source: source ?? "website",
        status: "unverified",
        confidence: 35,
        reason: websiteIsNonTenant
          ? "free_provider_on_non_tenant_website"
          : `venue_operator_role_on_free_provider:${local}`,
        details: { local, domain: emailReg, freeProvider: true, roleType: "unverified_free_provider" },
      };
    }
    // Found on the business's own site without exact name token (e.g. owner's personal Gmail)
    return {
      channel: "email",
      value: raw,
      normalizedValue: raw,
      source: source ?? "website",
      status: "partially_verified",
      confidence: 65,
      reason: "free_provider_listed_on_business_site",
      details: { local, domain: emailReg, freeProvider: true, roleType: "general_business" },
    };
  }

  // 5. Third-party custom domain (differs from business website domain)
  //    First reject known PR / marketing / web-design / form-SaaS agency domains.
  if (isAgencyOrVendorDomain(emailReg, params.businessName)) {
    return {
      channel: "email",
      value: raw,
      normalizedValue: null,
      source,
      status: "conflicting",
      confidence: 10,
      reason: `third_party_agency_or_vendor_domain:${emailReg}`,
      details: { local, domain: emailReg, websiteDomain: webReg || null, roleType: "third_party_agency" },
    };
  }

  // Check whether the custom email domain OR local-part shares strong brand
  // affinity with the business name or website stem (e.g. ground-central.com vs
  // groundcentral.com, dyntl.com for "WellSmiles DYNTL", westenddental.com for
  // "Westend Dental" on dentistlincolnparkchicago.com, ceradentistry.com on
  // ceradentistryhouston.com).
  const authoritativeOnSiteEmailSource =
    source === "mailto" ||
    source === "jsonld" ||
    source === "cloudflare" ||
    source === "contact_page" ||
    source === "script_json";
  const domainAffinity = hasBrandAffinity(domainStem(emailReg), params.businessName, params.website);
  if (domainAffinity.matched) {
    // When extracted directly from an authoritative structured element on the
    // business's own official website AND the custom domain shares STRONG
    // distinctive brand/website-core identity, treat as verified sister/brand domain.
    if (effectiveOwnedWebReg && !isVenueOperatorRole && authoritativeOnSiteEmailSource && domainAffinity.strength === "strong") {
      return {
        channel: "email",
        value: raw,
        normalizedValue: raw,
        source: source ?? "website",
        status: "verified",
        confidence: 88,
        reason: `official_site_brand_domain_match:${domainAffinity.reason}`,
        details: { local, domain: emailReg, websiteDomain: effectiveOwnedWebReg, roleType: "general_business" },
      };
    }
    return {
      channel: "email",
      value: raw,
      normalizedValue: raw,
      source: source ?? "website",
      status: "partially_verified",
      confidence: 75,
      reason: `custom_domain_brand_matched:${domainAffinity.reason}`,
      details: { local, domain: emailReg, websiteDomain: webReg || null, roleType: "general_business" },
    };
  }

  // Local-part explicitly names the business on a parent hospitality/group domain
  // (e.g. businessname@parentgroup.com)
  const localBrandAffinity = hasBrandAffinity(local, params.businessName, params.website);
  if (localBrandAffinity.matched && localBrandAffinity.strength === "strong") {
    return {
      channel: "email",
      value: raw,
      normalizedValue: raw,
      source: source ?? "website",
      status: "partially_verified",
      confidence: 70,
      reason: `parent_domain_local_brand_matched:${localBrandAffinity.reason}`,
      details: { local, domain: emailReg, websiteDomain: webReg || null, roleType: "general_business" },
    };
  }

  // No website to compare against and no brand overlap: unverified custom domain
  if (!webReg) {
    return {
      channel: "email",
      value: raw,
      normalizedValue: raw,
      source,
      status: "unverified",
      confidence: 45,
      reason: "custom_domain_without_website_corroboration",
      details: { local, domain: emailReg },
    };
  }

  // Website exists, email uses an unrelated third-party custom domain with zero
  // brand overlap (e.g. mark@altstrategies.com on breakfast-company.com,
  // info@marketingdiferente.com on manolysbakeryandcafe.com,
  // info@bandwithchicago.net on unison.coffee).
  return {
    channel: "email",
    value: raw,
    normalizedValue: null,
    source,
    status: "conflicting",
    confidence: 15,
    reason: `unrelated_third_party_email_domain:${emailReg}_vs_${webReg}`,
    details: { local, domain: emailReg, websiteDomain: webReg, roleType: "unrelated_third_party" },
  };
}

function phoneKey(v?: string | null): string {
  if (!v) return "";
  const d = v.replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : d;
}

/**
 * Verifies a business phone number with country-aware normalization and
 * Maps-vs-website cross-source comparison. Always preserves a valid Google Maps
 * branch phone over conflicting website phones.
 */
export function verifyPhoneForBusiness(params: {
  mapsPhone?: string | null;
  websitePhone?: string | null;
  websitePhones?: string[] | null;
  countryCode?: string | null;
  isMultiLocationHint?: boolean;
}): ChannelEvidence {
  const cc = params.countryCode ?? null;
  const phoneOk = (v?: string | null) => (cc ? isValidPhoneForCountry(v, cc) : isValidPhone(v));

  const validMaps = phoneOk(params.mapsPhone) ? (normalizePhone(params.mapsPhone, cc) ?? params.mapsPhone!.trim()) : null;

  const validWebList: string[] = [];
  const seenWebKeys = new Set<string>();
  for (const cand of [params.websitePhone, ...(params.websitePhones ?? [])]) {
    if (!phoneOk(cand)) continue;
    const norm = normalizePhone(cand, cc) ?? cand!.trim();
    const key = phoneKey(norm);
    if (key && !seenWebKeys.has(key)) {
      seenWebKeys.add(key);
      validWebList.push(norm);
    }
  }

  const isMultiLocation = Boolean(params.isMultiLocationHint) || validWebList.length >= 2;

  if (!validMaps && validWebList.length === 0) {
    const rawAny = (params.mapsPhone || params.websitePhone || "").trim() || null;
    return {
      channel: "phone",
      value: rawAny,
      normalizedValue: null,
      source: null,
      status: "invalid",
      confidence: 0,
      reason: rawAny ? "invalid_phone_format_or_country" : "missing_phone",
    };
  }

  if (validMaps && validWebList.length > 0) {
    const mapsKey = phoneKey(validMaps);
    if (seenWebKeys.has(mapsKey)) {
      return {
        channel: "phone",
        value: validMaps,
        normalizedValue: validMaps,
        source: "google_maps+website",
        status: "verified",
        confidence: isMultiLocation ? 95 : 98,
        reason: isMultiLocation ? "maps_phone_matched_in_multi_location_site" : "maps_and_website_corroborated",
        details: { mapsPhone: validMaps, websitePhones: validWebList, multiLocation: isMultiLocation },
      };
    }

    // Website lists phones, but none match this branch's Maps phone.
    // Preserve the authoritative Maps branch phone rather than overwriting it!
    if (isMultiLocation) {
      return {
        channel: "phone",
        value: validMaps,
        normalizedValue: validMaps,
        source: "google_maps",
        status: "partially_verified",
        confidence: 75,
        reason: "maps_branch_phone_not_on_multi_location_page",
        details: { mapsPhone: validMaps, websitePhones: validWebList, multiLocation: true },
      };
    }

    return {
      channel: "phone",
      value: validMaps,
      normalizedValue: validMaps,
      source: "google_maps",
      status: "conflicting",
      confidence: 50,
      reason: `maps_vs_website_phone_conflict:${validMaps}_vs_${validWebList[0]}`,
      details: { mapsPhone: validMaps, websitePhones: validWebList, multiLocation: false },
    };
  }

  if (validMaps) {
    return {
      channel: "phone",
      value: validMaps,
      normalizedValue: validMaps,
      source: "google_maps",
      status: "partially_verified",
      confidence: 85,
      reason: "maps_only_valid_phone",
      details: { mapsPhone: validMaps, websitePhones: [] },
    };
  }

  // Website-only phone (Google Maps had no phone)
  return {
    channel: "phone",
    value: validWebList[0],
    normalizedValue: validWebList[0],
    source: "website",
    status: "partially_verified",
    confidence: 75,
    reason: "website_only_valid_phone",
    details: { mapsPhone: null, websitePhones: validWebList },
  };
}

/**
 * Verifies that an Instagram URL is both syntactically canonical AND genuinely
 * associated with the business (not a template client, photographer, or unrelated account).
 */
export function verifyInstagramForBusiness(params: {
  instagram?: string | null;
  businessName?: string | null;
  website?: string | null;
  source?: string | null;
  instagramExternalWebsite?: string | null;
}): ChannelEvidence {
  const raw = (params.instagram || "").trim();
  const source = params.source ?? null;
  if (!raw) {
    return {
      channel: "instagram",
      value: null,
      normalizedValue: null,
      source: null,
      status: "invalid",
      confidence: 0,
      reason: "missing_instagram",
    };
  }

  const normalized = normalizeInstagram(raw);
  if (!normalized) {
    return {
      channel: "instagram",
      value: raw,
      normalizedValue: null,
      source,
      status: "invalid",
      confidence: 0,
      reason: "invalid_instagram_profile_url",
    };
  }

  const handle = normalized.handle;
  const brand = extractBrandTokens(params.businessName);
  const webReg = registrableDomain(params.website);
  const webExclusion = classifyWebsiteOwnershipExclusion(params.website, params.businessName);
  const websiteIsNonTenant =
    webExclusion.excluded && webExclusion.category !== "hosted_storefront";

  // 0. Reject city tourism / destination / discovery Instagram handles
  //    (e.g. @visitfortworth, @discoverclearfork) unless the business's own
  //    tenant name actually uses that word (e.g. "Explore Coffee Roasters").
  const tourismHandleMatch = handle.match(TOURISM_OR_DESTINATION_IG_PREFIX_RE);
  if (tourismHandleMatch) {
    const prefixWord = tourismHandleMatch[1].toLowerCase();
    const tenantUsesPrefix = brand.tenantNonArticle.includes(prefixWord);
    const tenantDistinctiveInHandle = brand.distinctive.some(
      (tok) =>
        (tok.length >= 4 && normalizeAlphaNum(handle).includes(tok)) ||
        (tok.length === 3 &&
          (normalizeAlphaNum(handle) === tok ||
            normalizeAlphaNum(handle).startsWith(tok) ||
            normalizeAlphaNum(handle).endsWith(tok))),
    );
    if (!tenantUsesPrefix && !tenantDistinctiveInHandle) {
      return {
        channel: "instagram",
        value: normalized.profileUrl,
        normalizedValue: null,
        source,
        status: "conflicting",
        confidence: 10,
        reason: `tourism_or_destination_instagram_handle:@${handle}`,
        details: { handle, businessName: params.businessName ?? null, websiteDomain: webReg || null },
      };
    }
  }

  // 0b. Reject handles that match ONLY a trailing venue/district qualifier
  //     (e.g. @clearfork1848 for "The Trailhead at Clearfork").
  const venueOnlyQual = matchesOnlyVenueQualifier(handle, brand);
  if (venueOnlyQual) {
    return {
      channel: "instagram",
      value: normalized.profileUrl,
      normalizedValue: null,
      source,
      status: "conflicting",
      confidence: 12,
      reason: `venue_or_host_instagram_handle:@${handle}:${venueOnlyQual}`,
      details: { handle, matchedQualifier: venueOnlyQual, businessName: params.businessName ?? null },
    };
  }

  // 1. Bidirectional backlink proof: IG bio external website points back to a
  //    genuinely tenant-owned business domain (never a rejected directory/tourism/venue site!)
  const igExtReg = registrableDomain(params.instagramExternalWebsite);
  if (!websiteIsNonTenant && webReg && igExtReg && webReg === igExtReg) {
    return {
      channel: "instagram",
      value: normalized.profileUrl,
      normalizedValue: normalized.profileUrl,
      source: source ?? "instagram_bio",
      status: "verified",
      confidence: 98,
      reason: "instagram_bio_links_to_business_website",
      details: { handle, websiteDomain: webReg },
    };
  }

  // 2. Identity affinity between IG handle and business name / website domain
  const hasIdentityContext = Boolean((params.businessName || "").trim() || webReg);
  if (!hasIdentityContext) {
    return {
      channel: "instagram",
      value: normalized.profileUrl,
      normalizedValue: normalized.profileUrl,
      source,
      status: "unverified",
      confidence: 50,
      reason: "no_business_identity_context_for_instagram",
      details: { handle },
    };
  }

  const affinity = hasBrandAffinity(handle, params.businessName, params.website);
  if (affinity.matched) {
    const trustedSource = source === "anchor_href" || source === "jsonld" || source === "data_attribute" || source === "meta";
    return {
      channel: "instagram",
      value: normalized.profileUrl,
      normalizedValue: normalized.profileUrl,
      source: source ?? "website",
      status: affinity.strength === "strong" ? "verified" : "partially_verified",
      confidence: affinity.strength === "strong" ? (trustedSource ? 92 : 85) : 72,
      reason: `instagram_identity_matched:${affinity.reason}`,
      details: { handle, affinityStrength: affinity.strength },
    };
  }

  // Narrow, honest practitioner/founder handle fallback: solo/boutique clinics
  // (e.g. "Cera Dentistry" -> @dr.abe.dentistry) often link their doctor's
  // clinical Instagram directly from their official website. Require BOTH:
  //   1. Explicit official-site link source (anchor_href / jsonld / meta), AND
  //   2. Explicit practitioner handle (dr<name>) paired with clinical/dental
  //      context matching the business name or domain.
  // Never over-claims "verified" without bio-backlink proof; marks honestly
  // as "partially_verified".
  const isOfficialSiteLink = source === "anchor_href" || source === "jsonld" || source === "meta";
  const clinicalContextText = `${params.businessName ?? ""} ${webReg}`.toLowerCase();
  const isClinicalPractice = /\b(dent|dds|dmd|ortho|smile|clinic|chiro|derm|med|doctor|vet|optom|podiat|therap)/i.test(
    clinicalContextText,
  );
  const isPractitionerClinicalHandle =
    /^dr[._]?[a-z]{2,}/i.test(handle) &&
    /(dent|dds|dmd|ortho|smile|clinic|chiro|derm|med|doc|vet|md\b|do\b)/i.test(handle);

  if (isOfficialSiteLink && isClinicalPractice && isPractitionerClinicalHandle) {
    return {
      channel: "instagram",
      value: normalized.profileUrl,
      normalizedValue: normalized.profileUrl,
      source: source ?? "website",
      status: "partially_verified",
      confidence: 70,
      reason: `instagram_practitioner_handle_on_official_site:@${handle}`,
      details: { handle, businessName: params.businessName ?? null, websiteDomain: webReg || null },
    };
  }

  // Zero distinctive overlap with business name or website domain
  // (e.g. MANOLY'S BAKERY & CAFE -> @oceanosofficial, Charlotte Cafe -> @jordbans,
  // Cafe Adora -> @cafearomanyc).
  return {
    channel: "instagram",
    value: normalized.profileUrl,
    normalizedValue: null,
    source,
    status: "conflicting",
    confidence: 15,
    reason: `instagram_identity_mismatch:@${handle}`,
    details: { handle, businessName: params.businessName ?? null, websiteDomain: webReg || null },
  };
}

/**
 * Evaluates all five channels for a business into a cohesive verification bundle.
 */
export function evaluateLeadContactVerification(params: {
  name?: string | null;
  email?: string | null;
  emailSource?: string | null;
  emailContextRole?: string | null;
  mapsPhone?: string | null;
  websitePhone?: string | null;
  websitePhones?: string[] | null;
  instagram?: string | null;
  instagramSource?: string | null;
  instagramExternalWebsite?: string | null;
  website?: string | null;
  websiteSource?: string | null;
  websiteReachable?: boolean | null;
  finalUrl?: string | null;
  mapsAddress?: string | null;
  websiteAddresses?: string[] | null;
  storedAddress?: string | null;
  countryCode?: string | null;
  isMultiLocationHint?: boolean;
}): LeadContactVerificationBundle {
  const verifiedAt = new Date().toISOString();
  const phone = verifyPhoneForBusiness({
    mapsPhone: params.mapsPhone,
    websitePhone: params.websitePhone,
    websitePhones: params.websitePhones,
    countryCode: params.countryCode,
    isMultiLocationHint: params.isMultiLocationHint,
  });
  const address = verifyAddressConsistency({
    mapsAddress: params.mapsAddress,
    websiteAddresses: params.websiteAddresses,
    storedAddress: params.storedAddress,
    countryCode: params.countryCode,
    isMultiLocationHint: params.isMultiLocationHint,
  });
  const website = verifyWebsiteForBusiness({
    website: params.website,
    businessName: params.name,
    source: params.websiteSource,
    websiteReachable: params.websiteReachable,
    finalUrl: params.finalUrl,
    phoneCorroborated: phone.status === "verified",
    addressCorroborated: address.status === "verified",
  });
  const email = verifyEmailForBusiness({
    email: params.email,
    businessName: params.name,
    website: params.finalUrl || params.website,
    source: params.emailSource,
    contextRole: params.emailContextRole,
  });
  const instagram = verifyInstagramForBusiness({
    instagram: params.instagram,
    businessName: params.name,
    website: params.finalUrl || params.website,
    source: params.instagramSource,
    instagramExternalWebsite: params.instagramExternalWebsite,
  });

  return {
    email: { ...email, verifiedAt },
    phone: { ...phone, verifiedAt },
    instagram: { ...instagram, verifiedAt },
    website: { ...website, verifiedAt },
    address,
    verifiedAt,
  };
}

/**
 * Whether a channel's verification status is acceptable to satisfy a required
 * outreach channel in MAST's strict qualification gate.
 *
 * - `verified` and `partially_verified` pass (e.g. legitimate Gmail listed on
 *   business site, hosted Square storefront, Maps-only valid phone).
 * - `invalid`, `conflicting`, and `unverified` (e.g. press@/accessibility@,
 *   unrelated third-party agency email, unrelated Instagram handle, directory URL)
 *   do NOT satisfy a required channel.
 */
export function isChannelEvidenceAcceptable(evidence: ChannelEvidence): boolean {
  return evidence.status === "verified" || evidence.status === "partially_verified";
}
