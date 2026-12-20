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
  reachable?: boolean;
  statusCode?: number | null;
  hasMobileViewport?: boolean | null;
  brokenLinks?: string[];
  ctaLabels?: string[];
  heroHeadline?: string | null;
  hasVideoOrMedia?: boolean | null;
  imageCount?: number | null;
  copyrightYear?: number | null;
  title?: string | null;
  metaDescription?: string | null;
  cmsOrTech?: string[];
  bookingTools?: string[];
  analyticsTools?: string[];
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

  // Honest Website Access determination
  let websiteAccess: ChannelAccessState = "unknown";
  if (!website) {
    websiteAccess = "missing";
  } else if (snap?.reachable === true || signals.website_reachable === true) {
    websiteAccess = "reachable";
  } else if (snap?.reachable === false || signals.website_reachable === false) {
    websiteAccess = snap?.statusCode === 403 || snap?.statusCode === 429 ? "blocked" : "unreachable";
  } else if (
    business.website_is_weak != null ||
    business.ssl_valid != null ||
    typeof business.load_time_ms === "number" ||
    Object.keys(seo).length > 0
  ) {
    websiteAccess = "reachable";
  }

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

  const techStackObserved =
    websiteAccess === "reachable" &&
    (Object.keys(techStack).length > 0 ||
      Boolean(snap && (snap.cmsOrTech || snap.bookingTools || snap.analyticsTools)));

  const techBooking =
    extractTechBool(techStack, "booking") ??
    (snap?.bookingTools ? snap.bookingTools.length > 0 : null);
  const techAnalytics =
    extractTechBool(techStack, "analytics") ??
    (snap?.analyticsTools ? snap.analyticsTools.length > 0 : null);
  const techChat = extractTechBool(techStack, "chat");
  const techAdPixels =
    extractTechBool(techStack, "ad_pixels") ??
    extractTechBool(techStack, "ads") ??
    extractTechBool(techStack, "pixels");
  const techEmailMarketing =
    extractTechBool(techStack, "email_marketing") ??
    extractTechBool(techStack, "newsletter");
  const techCms =
    extractTechString(techStack, "cms") ??
    (snap?.cmsOrTech && snap.cmsOrTech.length > 0 ? snap.cmsOrTech[0] : null);
  const techEcommerce = extractTechString(techStack, "ecommerce");

  const seoHasTitle =
    asBoolOrNull(seo.has_title) ??
    (snap ? Boolean(snap.title && snap.title.trim().length > 0) : null);
  const seoHasMetaDescription =
    asBoolOrNull(seo.has_meta_description) ??
    (snap ? Boolean(snap.metaDescription && snap.metaDescription.trim().length > 0) : null);
  const seoTitleLength =
    asNumOrNull(seo.title_length) ?? (snap?.title ? snap.title.trim().length : null);
  const seoMetaDescriptionLength =
    asNumOrNull(seo.meta_description_length) ??
    (snap?.metaDescription ? snap.metaDescription.trim().length : null);

  const facts: EvidenceBundle["facts"] = {
    name: asStrOrNull(business.name) ?? "Unnamed Business",
    category: asStrOrNull(business.category),
    niche: asStrOrNull(business.niche),
    address: asStrOrNull(business.address),
    website,
    websiteIsWeak: asBoolOrNull(business.website_is_weak),
    sslValid: asBoolOrNull(business.ssl_valid),
    loadTimeMs: asNumOrNull(business.load_time_ms),
    hasMobileViewport: snap ? asBoolOrNull(snap.hasMobileViewport) : null,
    brokenCtaCount: snap?.brokenLinks ? snap.brokenLinks.length : null,
    brokenCtas: snap?.brokenLinks ?? [],
    ctaLabels: snap?.ctaLabels ?? [],
    heroHeadline: asStrOrNull(snap?.heroHeadline),
    hasVideoOrMedia: snap ? asBoolOrNull(snap.hasVideoOrMedia) : null,
    imageCount: snap ? asNumOrNull(snap.imageCount) : null,
    copyrightYear: snap ? asNumOrNull(snap.copyrightYear) : null,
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
    reviewsRating: asNumOrNull(business.reviews_rating),
    reviewsCount: asNumOrNull(business.reviews_count),
    hasPhotos: asBoolOrNull(business.has_photos),
    ownerRespondsToReviews: asBoolOrNull(raw.owner_responds_to_reviews ?? signals.owner_responds_to_reviews),
    priceRange: asStrOrNull(raw.price_range ?? signals.price_range),
    multiLocation: asBoolOrNull(raw.multi_location ?? signals.multi_location),
    hiring: asBoolOrNull(growth.hiring),
    newLocation: asBoolOrNull(growth.new_location),
    instagram,
    instagramFollowers: igFollowers,
    instagramBio: igBio,
    instagramLastPostDays: igLastPostDays,
    facebook: asStrOrNull(business.facebook),
    linkedin: asStrOrNull(business.linkedin),
    email: asStrOrNull(business.email),
    phone: asStrOrNull(business.phone),
    contactFormUrl: asStrOrNull(raw.contact_form ?? raw.contact_form_url ?? signals.contact_form_url),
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
      `Website reachable (${facts.website}); sslValid=${facts.sslValid}, loadTimeMs=${facts.loadTimeMs}, weakTemplate=${facts.websiteIsWeak}`,
      {
        website: facts.website,
        websiteIsWeak: facts.websiteIsWeak,
        sslValid: facts.sslValid,
        loadTimeMs: facts.loadTimeMs,
        hasMobileViewport: facts.hasMobileViewport,
        copyrightYear: facts.copyrightYear,
      },
    );

    if (snap) {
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
        },
      );
    }
  } else {
    // Explicitly record inaccessible/unknown website WITHOUT claiming it's broken
    addItem(
      "ev_website_inaccessible",
      snap ? "website_http_snapshot" : "website_worker",
      "low",
      "website",
      `Website listed (${facts.website}) but content access is ${websiteAccess}.`,
      { website: facts.website, websiteAccess },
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

  // 6. Growth Signals (hiring / new_location — only when explicitly observed)
  if (facts.hiring === true || facts.newLocation === true || facts.multiLocation === true) {
    addItem(
      "ev_growth_signals",
      "website_worker",
      "medium",
      "growth",
      `Growth/scale signals observed: hiring=${facts.hiring}, newLocation=${facts.newLocation}, multiLocation=${facts.multiLocation}`,
      {
        hiring: facts.hiring,
        newLocation: facts.newLocation,
        multiLocation: facts.multiLocation,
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
