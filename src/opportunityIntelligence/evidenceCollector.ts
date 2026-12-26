/**
 * src/opportunityIntelligence/evidenceCollector.ts
 *
 * Phase 4 — Unified, Versioned EvidenceBundle Builder & Deterministic
 * Evidence Fingerprinting.
 *
 * Reuses MAST's existing persisted business evidence (WebsiteWorker,
 * ContactWorker, InstagramWorker, Google Maps metadata, SEO/blog/tech_stack,
 * and optional HTTP WebsiteSnapshot / cached visual audit).
 *
 * Non-negotiable honesty rules:
 *   - Missing data is represented as null / "unknown" / "blocked", NEVER as a
 *     deficiency.
 *   - Every EvidenceItem carries an explicit id, source, collectedAt,
 *     reliability, and businessId so downstream critics can cite exact IDs
 *     and the Adjudicator can reject unsupported/hallucinated claims.
 */

import { stableShortHash } from "./serviceCatalog.js";
import { classifyBusinessModel } from "./businessModel.js";
import { evaluateEmailQuality, evaluateInstagramQuality } from "../lib/contactQuality.js";
import type {
  ChannelAccessState,
  EvidenceBundle,
  EvidenceItem,
  EvidenceReliability,
} from "./types.js";

export interface BusinessEvidenceInput {
  id: string;
  name?: string | null;
  category?: string | null;
  niche?: string | null;
  address?: string | null;
  website?: string | null;
  website_is_weak?: boolean | null;
  ssl_valid?: boolean | null;
  load_time_ms?: number | null;
  seo?: Record<string, unknown> | null;
  blog?: Record<string, unknown> | null;
  signals?: Record<string, unknown> | null;
  raw_data?: Record<string, unknown> | null;
  reviews_rating?: number | null;
  reviews_count?: number | null;
  has_photos?: boolean | null;
  instagram?: string | null;
  facebook?: string | null;
  linkedin?: string | null;
  email?: string | null;
  phone?: string | null;
  owner_profile?: Record<string, unknown> | null;
  is_disqualified?: boolean | null;
}

export interface HttpWebsiteSnapshotInput {
  checked?: boolean;
  reachable?: boolean;
  statusCode?: number | null;
  error?: string | null;
  hasMobileViewport?: boolean | null;
  brokenLinks?: string[];
  ctaLabels?: string[];
  detectedLocationCount?: number | null;
  heroHeadline?: string | null;
  subHeadlines?: string[];
  hasVideoOrMedia?: boolean | null;
  imageCount?: number | null;
  copyrightYear?: number | null;
  title?: string | null;
  metaDescription?: string | null;
  cmsOrTech?: string[];
  ecommerceTools?: string[];
  bookingTools?: string[];
  analyticsTools?: string[];
  hasContactForm?: boolean | null;
  contactFormUrl?: string | null;
  hasContactLink?: boolean | null;
  htmlTextLength?: number | null;
  isJsShell?: boolean | null;
  wafBlocked?: boolean | null;
  /** Exact URL that supplied the HTML snapshot (may be root origin on async fallback). */
  evidenceSourceUrl?: string | null;
  /** True only when the standalone async audit worker fell back from a deep location URL to root origin. */
  usedRootDomainFallback?: boolean;
}

const ECOMMERCE_CMS_RE = /\b(shopify|woocommerce|square|toast|allset|clover|bigcommerce|magento|olo|chownow|bentobox|popmenu|doordash|ubereats|uber\s*eats|grubhub)\b/i;
const ORDERING_CTA_RE =
  /\b(order\s*online|order\s*now|order\s*ahead|order\s*pickup|order\s*delivery|order\s*food|order\s*locally|order\s+on\s+(?:doordash|grubhub|ubereats|uber\s*eats|postmates)|start\s+(?:an?|your)\s+order|place\s+(?:an?|your)\s+order(?:\s+online)?|pre-?order|take\s*out\s*\+\s*delivery|catering\s*delivery|shop\s*now|shop\s*all|shop\s*online|shop\s+coffee|shop\s+our|view\s*cart|add\s+to\s+cart|checkout|delivery|pickup|bottle\s+shop)\b|^(?:order|shop|store|cart|buy\s*now)$/i;
const BOOKING_CTA_RE =
  /\b(reserve|reservation|book\s*now|book\s*online|book\s+a\s+table|book\s+an?\s+(?:event|appointment|visit|consultation|exam|session|call|complimentary\s+visit|free\s+appointment|dental\s+exam)|book\s+your\s+(?:stay|appointment|visit|consultation|session|free\s+appointment|[\w\s]{1,18}\s+visit)|book\s+a\s+room|book\s+appointment|book\s+at\s+\w+|schedule\s+(?:now|today|online|an?\s+(?:appointment|visit|consultation|call|exam)|your\s+(?:appointment|visit|consultation)|appointment)|make\s+(?:an?\s+)?(?:reservation|appointment)|request\s+(?:an?\s+)?(?:reservation|appointment|consultation|visit)|appointment\s+request|online\s+(?:booking|scheduling|appointment)|join\s+(?:the\s+)?waitlist|waitlist|patient\s+portal)\b|^(?:book|reserve|appointments?)$/i;
const CONTACT_CTA_RE =
  /\b(contact|contact\s*us|inquire|inquiry|get\s+in\s+touch|reach\s+us|catering|request\s+a?\s*quote|get\s+a?\s*quote)\b/i;

/**
 * Pure UI chrome / navigation toggle labels (e.g. Squarespace mobile nav
 * "Open Menu Close Menu", lightbox "View fullsize", generic "Get") that must
 * NOT be mistaken for real conversion CTAs or business capability evidence.
 */
const NAV_CHROME_CTA_RE =
  /^(?:open\s+menu\s+close\s+menu|open\s+menu|close\s+menu|toggle\s+menu|toggle\s+navigation|menu\s+toggle|open\s+navigation|close\s+navigation|view\s+fullsize|view\s+full\s+size|skip\s+to\s+content|get|back\s+to\s+top|read\s+more|learn\s+more|view\s+all)$/i;

const LOCATION_CTA_RE =
  /^(?:contact|visit|view|order|find|explore)?\s*(.+?)\s+location$/i;
const GENERIC_LOCATION_PREFIX_RE =
  /^(?:your|our|a|the|this|my|select\s+a?|choose\s+a?|find\s+a?|nearest|store)$/i;

const KNOWN_EXTERNAL_ORDERING_DOMAIN_LABELS: Record<string, string> = {
  "allsetnow.com": "Allset",
  "toasttab.com": "Toast",
  "doordash.com": "DoorDash",
  "order.online": "DoorDash",
  "ubereats.com": "Uber Eats",
  "grubhub.com": "Grubhub",
  "chownow.com": "ChowNow",
  "olo.com": "Olo",
  "slicelife.com": "Slice",
  "menufy.com": "Menufy",
  "beyondmenu.com": "BeyondMenu",
  "eatstreet.com": "EatStreet",
  "postmates.com": "Postmates",
  "trycaviar.com": "Caviar",
  "square.site": "Square Online",
  "odeko.com": "Joe Coffee / Odeko",
  "joe.coffee": "Joe Coffee / Odeko",
};

function unwrapRedirectUrl(url?: string | null): string | null {
  if (!url) return null;
  try {
    const raw = /^https?:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const isRedirectHost =
      host === "google.com" ||
      host.endsWith(".google.com") ||
      host === "l.instagram.com" ||
      host === "l.facebook.com" ||
      host === "lm.facebook.com";
    if (isRedirectHost) {
      const target = parsed.searchParams.get("q") ?? parsed.searchParams.get("u") ?? parsed.searchParams.get("url");
      if (target && /^https?:\/\//i.test(target)) return target;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

const GENERIC_PLATFORM_NON_STORE_PATHS_RE =
  /^\/(?:$|about|blog|pricing|login|signin|sign-in|signup|sign-up|careers|contact|help|support|terms|privacy|press|investors)\/?$/i;

function detectExternalOrderingPlatform(url?: string | null): string | null {
  const unwrapped = unwrapRedirectUrl(url);
  if (!unwrapped) return null;
  try {
    const parsed = new URL(unwrapped);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const pathname = parsed.pathname || "/";
    for (const [domain, label] of Object.entries(KNOWN_EXTERNAL_ORDERING_DOMAIN_LABELS)) {
      if (host === domain) {
        if (GENERIC_PLATFORM_NON_STORE_PATHS_RE.test(pathname)) return null;
        return label;
      }
      if (host.endsWith(`.${domain}`)) {
        // Subdomains like order.toasttab.com still require a store/online path
        // unless it's a merchant-specific subdomain like mycafe.square.site.
        if (host === `order.${domain}` && GENERIC_PLATFORM_NON_STORE_PATHS_RE.test(pathname)) {
          return null;
        }
        return label;
      }
    }
    return null;
  } catch {
    return null;
  }
}

const KNOWN_THIRD_PARTY_DIRECTORY_DOMAINS = new Set([
  "yelp.com",
  "tripadvisor.com",
  "foursquare.com",
  "yellowpages.com",
  "mapquest.com",
  "restaurantji.com",
  "restaurantguru.com",
  "menupix.com",
  "allmenus.com",
  "sirved.com",
  "sluurpy.com",
  "wheree.com",
  "nicelocal.com",
  "nextdoor.com",
  "manta.com",
  "chamberofcommerce.com",
  "bbb.org",
  "placejoys.com",
  "zomato.com",
]);

function extractHostForOwnership(url?: string | null): string {
  if (!url) return "";
  try {
    const raw = /^https?:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function extractEntityTokens(text?: string | null): string[] {
  if (!text) return [];
  const stop = new Set([
    "the", "and", "for", "with", "coffee", "shop", "cafe", "bakery",
    "restaurant", "bar", "grill", "kitchen", "house", "inc", "llc",
    "chicago", "houston", "phoenix", "downtown", "westchase", "official",
  ]);
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !stop.has(t));
}

function extractDistinctLocationCount(ctaLabels: string[]): number | null {
  const uniqueLocations = new Set<string>();
  for (const label of ctaLabels) {
    const m = label.trim().match(LOCATION_CTA_RE);
    if (!m || !m[1]) continue;
    const prefix = m[1].trim().toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
    if (prefix.length >= 3 && !GENERIC_LOCATION_PREFIX_RE.test(prefix)) {
      uniqueLocations.add(prefix);
    }
  }
  return uniqueLocations.size >= 2 ? uniqueLocations.size : null;
}

function filterMeaningfulCtas(rawCtas: string[] | undefined): string[] {
  if (!Array.isArray(rawCtas)) return [];
  return rawCtas
    .map((c) => (typeof c === "string" ? c.trim() : ""))
    .filter((c) => c.length > 0 && !NAV_CHROME_CTA_RE.test(c));
}

function evaluateOwnershipAndIdentity(params: {
  businessName: string;
  website: string | null;
  email: string | null;
  instagram: string | null;
}): {
  websiteOwnershipStatus: "verified" | "third_party_directory" | "unverified";
  emailOwnershipStatus: "matched" | "public_provider" | "third_party_mismatch" | "invalid" | "missing";
  contactOwnershipIssues: string[];
} {
  const issues: string[] = [];
  const host = extractHostForOwnership(params.website);
  const siteRoot = host ? host.split(".")[0].replace(/[^a-z0-9]/g, "") : "";
  const bizTokens = extractEntityTokens(params.businessName);

  const emailQual = evaluateEmailQuality(params.email, params.website, params.businessName);
  const igQual = evaluateInstagramQuality(params.instagram, params.website, params.businessName);

  let emailOwnershipStatus: "matched" | "public_provider" | "third_party_mismatch" | "invalid" | "missing" = "missing";
  if (emailQual.status === "missing") {
    emailOwnershipStatus = "missing";
  } else if (emailQual.status === "invalid") {
    emailOwnershipStatus = "invalid";
    issues.push(`invalid_or_third_party_email:${emailQual.reason}`);
  } else if (emailQual.status === "matched" || emailQual.status === "verified") {
    emailOwnershipStatus = "matched";
  } else if (emailQual.domainType === "public_provider") {
    emailOwnershipStatus = "public_provider";
  } else {
    emailOwnershipStatus = "third_party_mismatch";
    issues.push(`third_party_email_domain:${emailQual.domain ?? "unknown"}`);
  }

  if (igQual.status === "invalid") {
    issues.push(`invalid_instagram:${igQual.reason}`);
  }

  // Website ownership check:
  // 1. Direct match against known third-party directory/listing domains.
  let websiteOwnershipStatus: "verified" | "third_party_directory" | "unverified" = host
    ? "unverified"
    : "unverified";

  if (host) {
    const isKnownDir = Array.from(KNOWN_THIRD_PARTY_DIRECTORY_DOMAINS).some(
      (d) => host === d || host.endsWith(`.${d}`),
    );
    if (isKnownDir) {
      websiteOwnershipStatus = "third_party_directory";
      issues.push(`known_directory_website:${host}`);
    } else {
      // 2. Cross-channel third-party operator check:
      //    If BOTH the scraped email AND the scraped Instagram point to the SAME
      //    unrelated third-party entity (e.g. "placejoys.com@gmail.com" +
      //    "instagram.com/placejoys/") that has ZERO overlap with the business name
      //    or website root, the page is almost certainly a third-party directory
      //    clone rather than the business's official site.
      let emailThirdPartyStem = "";
      if (params.email) {
        const cleanEmail = params.email.trim().toLowerCase();
        const [local, dom] = cleanEmail.split("@");
        const embeddedDom = local?.match(/^([a-z0-9-]+)\.(?:com|net|org|io|co|shop|info|biz)$/);
        if (embeddedDom && embeddedDom[1]) {
          emailThirdPartyStem = embeddedDom[1].replace(/[^a-z0-9]/g, "");
        } else if (emailQual.domainType === "third_party" && dom) {
          emailThirdPartyStem = (dom.split(".")[0] ?? "").replace(/[^a-z0-9]/g, "");
        }
      }
      const igStem = (igQual.handle ?? "").replace(/[^a-z0-9]/g, "");
      const stemsMatchEachOther =
        emailThirdPartyStem.length >= 4 &&
        igStem.length >= 4 &&
        (emailThirdPartyStem === igStem ||
          emailThirdPartyStem.includes(igStem) ||
          igStem.includes(emailThirdPartyStem));
      const stemMatchesBiz =
        emailThirdPartyStem.length >= 4 &&
        (bizTokens.some((t) => emailThirdPartyStem.includes(t) || t.includes(emailThirdPartyStem)) ||
          (siteRoot.length >= 4 && (siteRoot.includes(emailThirdPartyStem) || emailThirdPartyStem.includes(siteRoot))));

      if (stemsMatchEachOther && !stemMatchesBiz) {
        websiteOwnershipStatus = "third_party_directory";
        issues.push(`cross_channel_third_party_operator:${emailThirdPartyStem}`);
      } else {
        const hostMatchesBiz =
          siteRoot.length >= 4 &&
          (bizTokens.some((t) => siteRoot.includes(t) || t.includes(siteRoot)) ||
            emailOwnershipStatus === "matched");
        websiteOwnershipStatus = hostMatchesBiz ? "verified" : "unverified";
      }
    }
  }

  return { websiteOwnershipStatus, emailOwnershipStatus, contactOwnershipIssues: issues };
}

export interface CachedVisualAuditInput {
  visualSummary?: string | null;
  auditBullets?: string[];
  checkedAt?: string | null;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function asBoolOrNull(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

function asNumOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function asStrOrNull(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function extractTechBool(stack: Record<string, unknown>, key: string): boolean | null {
  const val = stack[key];
  if (typeof val === "boolean") return val;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === "string") return val.trim().length > 0;
  return null;
}

function extractTechString(stack: Record<string, unknown>, key: string): string | null {
  const val = stack[key];
  if (typeof val === "string" && val.trim()) return val.trim();
  if (Array.isArray(val) && val.length > 0 && typeof val[0] === "string") return val[0].trim();
  return null;
}

export const MAX_EVIDENCE_FRESHNESS_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Determines whether a cached `business_evidence_snapshots` record is fresh
 * (<= 24h old and unexpired) and usable (`websiteAccess === "reachable"`,
 * or `"missing"` when the business has no website). Unusable states
 * (`unreachable`, `blocked`, `unverifiable`, `unknown`) always trigger a
 * fresh fallback inspection rather than being reused.
 */
export function isEvidenceSnapshotReusable(params: {
  businessId: string;
  snapshot: EvidenceBundle | null | undefined;
  collectedAt?: string | null;
  expiresAt?: string | null;
  nowMs?: number;
  currentWebsite?: string | null;
  currentCategory?: string | null;
  currentNiche?: string | null;
  currentIsDisqualified?: boolean | null;
}): boolean {
  const { businessId, snapshot, collectedAt, expiresAt } = params;
  const now = params.nowMs ?? Date.now();
  if (!snapshot || snapshot.businessId !== businessId || !snapshot.byId || !snapshot.facts) {
    return false;
  }
  if (!expiresAt) return false;
  const expiresMs = new Date(expiresAt).getTime();
  if (!Number.isFinite(expiresMs) || expiresMs <= now) {
    return false;
  }
  const effectiveCollectedAt = collectedAt ?? snapshot.collectedAt;
  if (!effectiveCollectedAt) return false;
  const collectedMs = new Date(effectiveCollectedAt).getTime();
  if (!Number.isFinite(collectedMs) || now - collectedMs > MAX_EVIDENCE_FRESHNESS_MS) {
    return false;
  }
  // Never reuse failed/unusable/empty inspections as proof; allow Council to re-inspect.
  if (snapshot.websiteAccess !== "reachable" && snapshot.websiteAccess !== "missing") {
    return false;
  }
  // Invalidate reuse when core business identity/website inputs changed since collection.
  if (params.currentWebsite !== undefined) {
    const normCurrent = params.currentWebsite?.trim() || null;
    const normSnap = snapshot.facts.website?.trim() || null;
    if (normCurrent !== normSnap) return false;
  }
  if (params.currentCategory !== undefined) {
    if ((params.currentCategory?.trim() || null) !== (snapshot.facts.category?.trim() || null)) return false;
  }
  if (params.currentNiche !== undefined) {
    if ((params.currentNiche?.trim() || null) !== (snapshot.facts.niche?.trim() || null)) return false;
  }
  if (params.currentIsDisqualified !== undefined) {
    if (Boolean(params.currentIsDisqualified) !== Boolean(snapshot.facts.isDisqualified)) return false;
  }
  return true;
}

/**
 * Builds a deterministic, versioned EvidenceBundle from persisted MAST business
 * data plus optional HTTP website snapshot and cached visual audit.
 */
export function buildEvidenceBundle(
  business: BusinessEvidenceInput,
  options?: {
    httpSnapshot?: HttpWebsiteSnapshotInput | null;
    visualAudit?: CachedVisualAuditInput | null;
    collectedAt?: string;
  },
): EvidenceBundle {
  const collectedAt = options?.collectedAt ?? new Date().toISOString();
  const businessId = business.id;
  const signals = asObj(business.signals);
  const raw = asObj(business.raw_data);
  const seo = asObj(business.seo);
  const blog = asObj(business.blog);
  const techStack = asObj(signals.tech_stack ?? raw.tech_stack);
  const growth = asObj(signals.growth_signals ?? raw.growth_signals);
  const snap = options?.httpSnapshot ?? null;
  const visual = options?.visualAudit ?? null;

  const website = asStrOrNull(business.website);
  const instagram = asStrOrNull(business.instagram);
  const businessName = asStrOrNull(business.name) ?? "Unnamed Business";
  const email = asStrOrNull(business.email);

  // Phase 2 — Ownership & Identity verification BEFORE evaluating website opportunities.
  const ownership = evaluateOwnershipAndIdentity({
    businessName,
    website,
    email,
    instagram,
  });

  // Honest Website Access & Content Inspectability determination.
  // CRITICAL: Distinguish HTTP reachability from actual inspectable HTML content.
  // Never let a stale `signals.website_reachable = true` override a live blocked,
  // failed, empty-HTML, JS-shell, nav-chrome-only, or third-party directory snapshot.
  let websiteAccess: ChannelAccessState = "unknown";
  let websiteInspectable = false;

  if (!website) {
    websiteAccess = "missing";
  } else if (ownership.websiteOwnershipStatus === "third_party_directory") {
    websiteAccess = "unverifiable";
  } else if (snap) {
    const httpFailed =
      snap.reachable === false ||
      Boolean(snap.error) ||
      (typeof snap.statusCode === "number" && (snap.statusCode < 200 || snap.statusCode >= 400));

    if (snap.wafBlocked === true || snap.statusCode === 403 || snap.statusCode === 429 || snap.statusCode === 503) {
      websiteAccess = "blocked";
    } else if (httpFailed) {
      websiteAccess = "unreachable";
    } else if (snap.isJsShell === true) {
      websiteAccess = "unverifiable";
    } else {
      // Multi-signal inspectability check: distinguish a legitimate minimalist
      // site (which still has visible text, headings, or real links) from an empty
      // HTML shell or nav-chrome-only Squarespace/SPA wrapper (e.g. ONLY
      // "Open Menu Close Menu" with null heroHeadline and zero real CTAs).
      const hasRawInspectionCounts =
        snap.checked === true ||
        typeof snap.imageCount === "number" ||
        typeof snap.htmlTextLength === "number";
      const meaningfulSnapCtas = filterMeaningfulCtas(snap.ctaLabels);
      const snapCtaCount = meaningfulSnapCtas.length;
      const snapSubCount = Array.isArray(snap.subHeadlines) ? snap.subHeadlines.length : 0;
      const snapHasHero = Boolean(asStrOrNull(snap.heroHeadline));
      const snapImgCount = typeof snap.imageCount === "number" ? snap.imageCount : null;
      const snapTextLen = typeof snap.htmlTextLength === "number" ? snap.htmlTextLength : null;
      const snapHasForms = snap.hasContactForm === true || snap.hasContactLink === true;
      const snapHasCommerceOrBooking =
        (Array.isArray(snap.ecommerceTools) && snap.ecommerceTools.length > 0) ||
        (Array.isArray(snap.bookingTools) && snap.bookingTools.length > 0) ||
        (Array.isArray(snap.cmsOrTech) && snap.cmsOrTech.some((c) => ECOMMERCE_CMS_RE.test(c)));
      const snapHasBrokenOrNoViewport =
        (Array.isArray(snap.brokenLinks) && snap.brokenLinks.length > 0) ||
        snap.hasMobileViewport === false;

      const looksLikeEmptyExtraction =
        hasRawInspectionCounts &&
        (snapImgCount === null || snapImgCount === 0) &&
        snapCtaCount === 0 &&
        !snapHasHero &&
        snapSubCount === 0 &&
        !snapHasForms &&
        !snapHasCommerceOrBooking &&
        !snapHasBrokenOrNoViewport &&
        (snapTextLen === null || snapTextLen < 150 || snapImgCount === 0);

      // Squarespace / JS-rendered header-only page where ONLY UI chrome toggles
      // (like "Open Menu Close Menu") were captured — zero headings, zero real CTAs,
      // zero forms/commerce/booking/technical issues.
      const rawCtaCount = Array.isArray(snap.ctaLabels) ? snap.ctaLabels.length : 0;
      const looksLikeNavChromeOnly =
        hasRawInspectionCounts &&
        rawCtaCount > 0 &&
        snapCtaCount === 0 &&
        !snapHasHero &&
        snapSubCount === 0 &&
        !snapHasForms &&
        !snapHasCommerceOrBooking &&
        !snapHasBrokenOrNoViewport;

      if (looksLikeEmptyExtraction || looksLikeNavChromeOnly) {
        websiteAccess = "unverifiable";
      } else {
        websiteAccess = "reachable";
        websiteInspectable = true;
      }
    }
  } else if (signals.website_reachable === true) {
    websiteAccess = "reachable";
    websiteInspectable = true;
  } else if (signals.website_reachable === false) {
    websiteAccess = "unreachable";
  } else if (
    business.website_is_weak != null ||
    business.ssl_valid != null ||
    typeof business.load_time_ms === "number" ||
    Object.keys(seo).length > 0
  ) {
    websiteAccess = "reachable";
    websiteInspectable = true;
  }

  // Only pass HTML structural facts through when the snapshot was genuinely inspectable
  const usableSnap = websiteAccess === "reachable" && snap ? snap : null;

  // Honest Instagram Access determination
  const igFollowers = asNumOrNull(signals.ig_followers ?? raw.ig_followers);
  const igBio = asStrOrNull(signals.ig_bio ?? raw.ig_bio);
  const igLastPostDays = asNumOrNull(signals.ig_last_post_days ?? raw.ig_last_post_days);
  const igStatusRaw = asStrOrNull(signals.instagram_profile_status ?? raw.instagram_profile_status);

  let instagramAccess: ChannelAccessState = "unknown";
  if (!instagram) {
    instagramAccess = "missing";
  } else if (igFollowers != null || igBio != null || igLastPostDays != null || igStatusRaw === "found") {
    instagramAccess = "reachable";
  } else if (igStatusRaw === "blocked" || igStatusRaw === "rate_limited") {
    instagramAccess = "blocked";
  } else if (igStatusRaw === "missing" || igStatusRaw === "error") {
    instagramAccess = "unreachable";
  }

  const ctaLabels = filterMeaningfulCtas(usableSnap?.ctaLabels);
  const detectedLocationCount =
    asNumOrNull(usableSnap?.detectedLocationCount) ??
    extractDistinctLocationCount(ctaLabels);
  const rawMultiLocation = asBoolOrNull(raw.multi_location ?? signals.multi_location);
  const multiLocation: boolean | null =
    rawMultiLocation === true || (detectedLocationCount != null && detectedLocationCount >= 2)
      ? true
      : rawMultiLocation;

  const techStackObserved =
    websiteAccess === "reachable" &&
    (Object.keys(techStack).length > 0 ||
      Boolean(
        usableSnap &&
          (usableSnap.cmsOrTech ||
            usableSnap.ecommerceTools ||
            usableSnap.bookingTools ||
            usableSnap.analyticsTools ||
            ctaLabels.length > 0),
      ));

  const techCms =
    extractTechString(techStack, "cms") ??
    (usableSnap?.cmsOrTech && usableSnap.cmsOrTech.length > 0 ? usableSnap.cmsOrTech[0] : null);

  // Normalize e-commerce / online ordering capability across tech_stack, HTML
  // ecommerce tools, ecommerce-native CMS/tech (Shopify/WooCommerce/Square/Toast),
  // and explicit ordering/shop CTAs (never matching "Coffee shop" or static
  // "Catering Menu", and ignoring unreliable upstream `ecom = "magento"` hints).
  const orderingCtaMatch = ctaLabels.find((label) => ORDERING_CTA_RE.test(label.trim())) ?? null;
  const ecommerceFromCmsList =
    usableSnap?.cmsOrTech?.find((t) => !/squarespace/i.test(t) && ECOMMERCE_CMS_RE.test(t)) ?? null;
  const ecommerceFromCms =
    techCms && !/squarespace/i.test(techCms) && ECOMMERCE_CMS_RE.test(techCms)
      ? techCms
      : ecommerceFromCmsList;
  const ecommerceFromTools =
    usableSnap?.ecommerceTools && usableSnap.ecommerceTools.length > 0
      ? usableSnap.ecommerceTools[0]
      : null;
  const rawStackEcommerce = extractTechString(techStack, "ecommerce");
  // Ignore unreliable upstream `ecom = "magento"` hints (legacy WebsiteWorker regex
  // matched "mage" inside "image") unless Magento is explicitly confirmed as the CMS.
  const safeStackEcommerce =
    rawStackEcommerce && rawStackEcommerce.toLowerCase() === "magento" && (!techCms || !/magento/i.test(techCms))
      ? null
      : rawStackEcommerce;
  const externalOrderingPlatform =
    websiteAccess === "reachable"
      ? detectExternalOrderingPlatform(website) ??
        detectExternalOrderingPlatform(usableSnap?.evidenceSourceUrl)
      : null;
  const techEcommerce =
    safeStackEcommerce ??
    ecommerceFromTools ??
    ecommerceFromCms ??
    externalOrderingPlatform ??
    (orderingCtaMatch ? `cta:${orderingCtaMatch}` : null);
  const hasOrderingCapability =
    techEcommerce != null ? true : techStackObserved ? false : null;

  // Normalize booking/reservation capability across tech_stack, booking tools,
  // and explicit reservation/booking CTAs ("Book a Table", "Book an Appointment",
  // "Schedule Today", "Request Appointment", etc.).
  // Only conclude `false` from an empty `bookingTools` array when the inspected
  // homepage actually exposed meaningful static DOM structure; otherwise leave `null`
  // so undetected JS-rendered widgets are never confused with confirmed absence.
  const bookingCtaMatch = ctaLabels.find((label) => BOOKING_CTA_RE.test(label.trim())) ?? null;
  const explicitBooking = extractTechBool(techStack, "booking");
  const hasInspectableStaticDom =
    websiteAccess === "reachable" &&
    (ctaLabels.length > 0 ||
      usableSnap?.hasContactForm === true ||
      usableSnap?.hasContactLink === true ||
      Boolean(asStrOrNull(usableSnap?.heroHeadline)) ||
      (typeof usableSnap?.imageCount === "number" && usableSnap.imageCount > 0));
  const toolBooking =
    usableSnap?.bookingTools
      ? usableSnap.bookingTools.length > 0
        ? true
        : hasInspectableStaticDom
          ? false
          : null
      : null;
  const techBooking: boolean | null =
    explicitBooking === true || toolBooking === true || Boolean(bookingCtaMatch)
      ? true
      : explicitBooking === false || toolBooking === false
        ? false
        : null;

  const techAnalytics =
    extractTechBool(techStack, "analytics") ??
    (usableSnap?.analyticsTools ? usableSnap.analyticsTools.length > 0 : null);
  const techChat = extractTechBool(techStack, "chat");
  const techAdPixels =
    extractTechBool(techStack, "ad_pixels") ??
    extractTechBool(techStack, "ads") ??
    extractTechBool(techStack, "pixels");
  const techEmailMarketing =
    extractTechBool(techStack, "email_marketing") ??
    extractTechBool(techStack, "newsletter");

  // Normalize contact & intake signals honestly: distinguish actual forms,
  // contact links/CTAs, and unknown extraction.
  const hasContactForm: boolean | null = usableSnap
    ? asBoolOrNull(usableSnap.hasContactForm)
    : null;
  const hasContactLink: boolean | null = usableSnap
    ? usableSnap.hasContactLink === true || ctaLabels.some((label) => CONTACT_CTA_RE.test(label.trim()))
      ? true
      : usableSnap.hasContactLink === false
        ? false
        : null
    : null;
  const contactFormUrl =
    asStrOrNull(raw.contact_form ?? raw.contact_form_url ?? signals.contact_form_url) ??
    asStrOrNull(usableSnap?.contactFormUrl);

  const seoHasTitle =
    asBoolOrNull(seo.has_title) ??
    (usableSnap ? Boolean(usableSnap.title && usableSnap.title.trim().length > 0) : null);
  const seoHasMetaDescription =
    asBoolOrNull(seo.has_meta_description) ??
    (usableSnap ? Boolean(usableSnap.metaDescription && usableSnap.metaDescription.trim().length > 0) : null);
  const seoTitleLength =
    asNumOrNull(seo.title_length) ?? (usableSnap?.title ? usableSnap.title.trim().length : null);
  const seoMetaDescriptionLength =
    asNumOrNull(seo.meta_description_length) ??
    (usableSnap?.metaDescription ? usableSnap.metaDescription.trim().length : null);

  const businessModel = classifyBusinessModel({
    name: businessName,
    category: asStrOrNull(business.category),
    niche: asStrOrNull(business.niche),
    website,
    email,
    heroHeadline: asStrOrNull(usableSnap?.heroHeadline),
    ctaLabels,
    techCms,
    techEcommerce,
    techBooking,
    hasOrderingCapability,
    priceRange: asStrOrNull(raw.price_range ?? signals.price_range),
    multiLocation,
    detectedLocationCount,
  });

  // Normalize missing review-count extraction anomalies:
  // A positive star rating (e.g. 4.8★) with reviews_count === 0 is impossible
  // and reflects an upstream Google Maps extraction omission. Normalize to
  // `null` (unknown) — NEVER fabricating a count and NEVER treating unknown
  // as proof of customer demand.
  const normalizedReviewsRating = asNumOrNull(business.reviews_rating);
  const rawReviewsCount = asNumOrNull(business.reviews_count);
  const normalizedReviewsCount =
    rawReviewsCount === 0 && normalizedReviewsRating != null && normalizedReviewsRating > 0
      ? null
      : rawReviewsCount;

  const evidenceSourceUrl =
    websiteAccess === "reachable"
      ? asStrOrNull(usableSnap?.evidenceSourceUrl) ?? website
      : null;
  const usedRootDomainFallback =
    websiteAccess === "reachable" && usableSnap?.usedRootDomainFallback === true;

  const facts: EvidenceBundle["facts"] = {
    name: businessName,
    category: asStrOrNull(business.category),
    niche: asStrOrNull(business.niche),
    address: asStrOrNull(business.address),
    website,
    websiteIsWeak: asBoolOrNull(business.website_is_weak),
    sslValid: asBoolOrNull(business.ssl_valid),
    loadTimeMs: asNumOrNull(business.load_time_ms),
    hasMobileViewport: usableSnap ? asBoolOrNull(usableSnap.hasMobileViewport) : null,
    brokenCtaCount: usableSnap?.brokenLinks ? usableSnap.brokenLinks.length : null,
    brokenCtas: usableSnap?.brokenLinks ?? [],
    ctaLabels,
    heroHeadline: asStrOrNull(usableSnap?.heroHeadline),
    hasVideoOrMedia: usableSnap ? asBoolOrNull(usableSnap.hasVideoOrMedia) : null,
    imageCount: usableSnap ? asNumOrNull(usableSnap.imageCount) : null,
    copyrightYear: usableSnap ? asNumOrNull(usableSnap.copyrightYear) : null,
    seoHasTitle,
    seoHasMetaDescription,
    seoTitleLength,
    seoMetaDescriptionLength,
    hasBlog: asBoolOrNull(blog.has_blog),
    blogLastPostDays: asNumOrNull(blog.last_post_days),
    techCms,
    techEcommerce,
    techChat,
    techBooking,
    techAnalytics,
    techAdPixels,
    techEmailMarketing,
    techStackObserved,
    reviewsRating: normalizedReviewsRating,
    reviewsCount: normalizedReviewsCount,
    hasPhotos: asBoolOrNull(business.has_photos),
    ownerRespondsToReviews: asBoolOrNull(raw.owner_responds_to_reviews ?? signals.owner_responds_to_reviews),
    priceRange: asStrOrNull(raw.price_range ?? signals.price_range),
    multiLocation,
    detectedLocationCount,
    hiring: asBoolOrNull(growth.hiring),
    newLocation: asBoolOrNull(growth.new_location),
    instagram,
    instagramFollowers: igFollowers,
    instagramBio: igBio,
    instagramLastPostDays: igLastPostDays,
    facebook: asStrOrNull(business.facebook),
    linkedin: asStrOrNull(business.linkedin),
    email,
    phone: asStrOrNull(business.phone),
    contactFormUrl,
    hasContactForm,
    hasContactLink,
    hasOrderingCapability,
    websiteInspectable,
    evidenceSourceUrl,
    usedRootDomainFallback,
    meaningfulCtaCount: ctaLabels.length,
    websiteOwnershipStatus: ownership.websiteOwnershipStatus,
    emailOwnershipStatus: ownership.emailOwnershipStatus,
    contactOwnershipIssues: ownership.contactOwnershipIssues,
    businessModel,
    ownerName: asStrOrNull(asObj(business.owner_profile).name),
    isDisqualified: Boolean(business.is_disqualified),
    visualAuditBullets: Array.isArray(visual?.auditBullets) ? visual.auditBullets : [],
    visualAuditSummary: asStrOrNull(visual?.visualSummary),
  };

  const items: EvidenceItem[] = [];
  const addItem = (
    id: string,
    source: string,
    reliability: EvidenceReliability,
    category: EvidenceItem["category"],
    summary: string,
    data: Record<string, unknown>,
  ) => {
    items.push({ id, source, collectedAt, reliability, businessId, category, summary, data });
  };

  // 1. Business Profile & Google Maps metadata
  if (facts.category || facts.address || facts.niche) {
    addItem(
      "ev_maps_profile",
      "google_maps",
      "high",
      "business_profile",
      `Google Maps listing: ${facts.name}${facts.category ? ` (${facts.category})` : ""}`,
      {
        name: facts.name,
        category: facts.category,
        niche: facts.niche,
        address: facts.address,
        priceRange: facts.priceRange,
        multiLocation: facts.multiLocation,
        detectedLocationCount: facts.detectedLocationCount,
        businessModel: facts.businessModel?.model,
        businessModelSignals: facts.businessModel?.signals,
      },
    );
  }

  // 2. Public Reviews & Photos
  if (facts.reviewsRating != null || (facts.reviewsCount != null && facts.reviewsCount > 0) || facts.hasPhotos != null) {
    addItem(
      "ev_maps_reviews",
      "google_maps",
      "high",
      "reviews",
      `Maps reviews: rating=${facts.reviewsRating ?? "unknown"}, count=${facts.reviewsCount ?? "unknown"}, photos=${facts.hasPhotos ?? "unknown"}`,
      {
        reviewsRating: facts.reviewsRating,
        reviewsCount: facts.reviewsCount,
        hasPhotos: facts.hasPhotos,
        ownerRespondsToReviews: facts.ownerRespondsToReviews,
      },
    );
  }

  // 3. Website Presence & Technical Health
  if (websiteAccess === "missing") {
    addItem(
      "ev_website_absent",
      "google_maps",
      "high",
      "website",
      "No website URL listed on Google Maps.",
      { website: null, websiteAccess: "missing" },
    );
  } else if (websiteAccess === "reachable") {
    addItem(
      "ev_website_health",
      snap ? "website_http_snapshot" : "website_worker",
      "high",
      "website",
      `Website reachable (${facts.evidenceSourceUrl ?? facts.website}${facts.usedRootDomainFallback ? ` via root-domain fallback from ${facts.website}` : ""}); sslValid=${facts.sslValid}, loadTimeMs=${facts.loadTimeMs}, weakTemplate=${facts.websiteIsWeak}`,
      {
        website: facts.website,
        evidenceSourceUrl: facts.evidenceSourceUrl,
        usedRootDomainFallback: facts.usedRootDomainFallback,
        websiteIsWeak: facts.websiteIsWeak,
        sslValid: facts.sslValid,
        loadTimeMs: facts.loadTimeMs,
        hasMobileViewport: facts.hasMobileViewport,
        copyrightYear: facts.copyrightYear,
      },
    );

    if (usableSnap) {
      addItem(
        "ev_website_structure",
        "website_http_snapshot",
        "high",
        "website",
        `Homepage HTML structure: hero=${Boolean(facts.heroHeadline)}, ctas=${facts.ctaLabels.length}, brokenCtas=${facts.brokenCtas.length}, images=${facts.imageCount ?? "unknown"}, video=${facts.hasVideoOrMedia ?? "unknown"}`,
        {
          heroHeadline: facts.heroHeadline,
          ctaLabels: facts.ctaLabels,
          brokenCtas: facts.brokenCtas,
          imageCount: facts.imageCount,
          hasVideoOrMedia: facts.hasVideoOrMedia,
          hasMobileViewport: facts.hasMobileViewport,
          hasContactForm: facts.hasContactForm,
          hasContactLink: facts.hasContactLink,
        },
      );
    }
  } else {
    // Explicitly record inaccessible/unknown/third-party-directory website WITHOUT claiming it's broken
    addItem(
      "ev_website_inaccessible",
      snap ? "website_http_snapshot" : "website_worker",
      "low",
      "website",
      ownership.websiteOwnershipStatus === "third_party_directory"
        ? `Listed website (${facts.website}) appears to be a third-party directory/listing rather than the business's official site.`
        : `Website listed (${facts.website}) but content access is ${websiteAccess}.`,
      { website: facts.website, websiteAccess, websiteOwnershipStatus: ownership.websiteOwnershipStatus },
    );
  }

  // 4. SEO & Blog Metadata (only when actually observed on reachable site)
  if (
    websiteAccess === "reachable" &&
    (facts.seoHasTitle != null || facts.seoHasMetaDescription != null || facts.hasBlog != null)
  ) {
    addItem(
      "ev_seo_metadata",
      "website_worker",
      "high",
      "seo",
      `SEO metadata: hasTitle=${facts.seoHasTitle}, hasMetaDesc=${facts.seoHasMetaDescription}, hasBlog=${facts.hasBlog}`,
      {
        seoHasTitle: facts.seoHasTitle,
        seoHasMetaDescription: facts.seoHasMetaDescription,
        seoTitleLength: facts.seoTitleLength,
        seoMetaDescriptionLength: facts.seoMetaDescriptionLength,
        hasBlog: facts.hasBlog,
        blogLastPostDays: facts.blogLastPostDays,
      },
    );
  }

  // 5. Tech Stack (only when actually observed on reachable site)
  if (facts.techStackObserved) {
    addItem(
      "ev_tech_stack",
      "website_worker",
      "medium",
      "tech_stack",
      `Detected website tech stack: cms=${facts.techCms ?? "none"}, ecommerce=${facts.techEcommerce ?? "none"}, booking=${facts.techBooking}, chat=${facts.techChat}, analytics=${facts.techAnalytics}`,
      {
        cms: facts.techCms,
        ecommerce: facts.techEcommerce,
        booking: facts.techBooking,
        chat: facts.techChat,
        analytics: facts.techAnalytics,
        adPixels: facts.techAdPixels,
        emailMarketing: facts.techEmailMarketing,
      },
    );
  }

  // 6. Growth Signals (hiring / new_location / multi-location — only when explicitly observed)
  if (facts.hiring === true || facts.newLocation === true || facts.multiLocation === true) {
    addItem(
      "ev_growth_signals",
      "website_worker",
      "medium",
      "growth",
      `Growth/scale signals observed: hiring=${facts.hiring}, newLocation=${facts.newLocation}, multiLocation=${facts.multiLocation}${facts.detectedLocationCount ? ` (${facts.detectedLocationCount} locations)` : ""}`,
      {
        hiring: facts.hiring,
        newLocation: facts.newLocation,
        multiLocation: facts.multiLocation,
        detectedLocationCount: facts.detectedLocationCount,
      },
    );
  }

  // 7. Social Presence
  if (facts.instagram || facts.facebook || facts.linkedin) {
    addItem(
      "ev_social_presence",
      instagramAccess === "reachable" ? "instagram_worker" : "contact_worker",
      instagramAccess === "reachable" ? "high" : "low",
      "social",
      `Social links: ig=${Boolean(facts.instagram)} (${instagramAccess}), fb=${Boolean(facts.facebook)}, li=${Boolean(facts.linkedin)}, igLastPostDays=${facts.instagramLastPostDays ?? "unknown"}`,
      {
        instagram: facts.instagram,
        instagramAccess,
        instagramFollowers: facts.instagramFollowers,
        instagramBio: facts.instagramBio,
        instagramLastPostDays: facts.instagramLastPostDays,
        facebook: facts.facebook,
        linkedin: facts.linkedin,
      },
    );
  } else if (websiteAccess === "reachable") {
    // Only record missing social when website was actually inspected (not when site wasn't fetched)
    addItem(
      "ev_social_absent",
      "contact_worker",
      "medium",
      "social",
      "No Instagram, Facebook, or LinkedIn links detected on the inspected website.",
      { instagram: null, facebook: null, linkedin: null },
    );
  }

  // 8. Contacts
  if (facts.email || facts.phone || facts.contactFormUrl || facts.ownerName) {
    addItem(
      "ev_contacts",
      "contact_worker",
      "high",
      "contacts",
      `Contact channels: email=${Boolean(facts.email)}, phone=${Boolean(facts.phone)}, form=${Boolean(facts.contactFormUrl)}, owner=${Boolean(facts.ownerName)}`,
      {
        email: facts.email,
        phone: facts.phone,
        contactFormUrl: facts.contactFormUrl,
        ownerName: facts.ownerName,
      },
    );
  }

  // 9. Optional Cached Visual Audit
  if (facts.visualAuditSummary || facts.visualAuditBullets.length > 0) {
    addItem(
      "ev_visual_audit",
      "website_visual_audit",
      "high",
      "visual_audit",
      facts.visualAuditSummary ?? facts.visualAuditBullets.join("; "),
      {
        visualSummary: facts.visualAuditSummary,
        auditBullets: facts.visualAuditBullets,
      },
    );
  }

  const byId: Record<string, EvidenceItem> = {};
  for (const item of items) {
    byId[item.id] = item;
  }

  // Deterministic evidence fingerprint (excludes timestamps so identical evidence hashes identically)
  const hashPayload = JSON.stringify({
    v: 1,
    businessId,
    websiteAccess,
    instagramAccess,
    facts,
  });
  const evidenceHash = `ev_${stableShortHash(hashPayload)}`;

  return {
    businessId,
    collectedAt,
    evidenceHash,
    websiteAccess,
    instagramAccess,
    items,
    byId,
    facts,
  };
}
