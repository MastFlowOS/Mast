/**
 * src/opportunityIntelligence/deepInvestigation.ts
 *
 * Deep Opportunity Investigation Engine (Phases 1B, 2, 3, 4, 7).
 *
 * Logically and structurally separate from lightweight Discovery Intelligence:
 *   - Consumes multi-page website inspection + mobile usability + public online
 *     presence + business offering evidence (collected locally on Desktop via
 *     Playwright or via server HTTP on Cloud Web).
 *   - Generates evidence-backed DeepFindings with source URLs, timestamps,
 *     confidence, impact, recommended services, and limitations.
 *   - Generates consultative Conversation Intelligence talking points (0–5, never
 *     fabricated when fewer credible opportunities exist).
 *   - Passes findings through the Council of Critics Adjudicator & Rubric so
 *     every claim references a verified EvidenceItem ID and scores are never
 *     assigned on `insufficient_evidence` or `failed`.
 */

import { evaluateNicheRelevance } from "../lib/nicheRelevance.js";
import { classifyBusinessModel } from "./businessModel.js";
import {
  buildEvidenceBundle,
  type BusinessEvidenceInput,
  type HttpWebsiteSnapshotInput,
} from "./evidenceCollector.js";
import {
  getServiceById,
  interpretFreelancerProfile,
  buildFreelancerServiceProfile,
  stableShortHash,
} from "./serviceCatalog.js";
import { runCouncilAudit } from "./runner.js";
import { scoreAdjudicatedAudit } from "./rubricScorer.js";
import type {
  CriticDomain,
  CriticFinding,
  EvidenceBundle,
  EvidenceItem,
  FreelancerServiceProfile,
  OpportunityAuditResult,
  RubricScoreBreakdown,
} from "./types.js";

export const DEEP_INVESTIGATION_RUBRIC_VERSION = "deep_investigation_v1" as const;
export const DEEP_INVESTIGATION_AUDIT_VERSION = "deep_investigation_v1" as const;

export type DeepAuditStageId =
  | "gathering_business_info"
  | "inspecting_website"
  | "reviewing_online_presence"
  | "identifying_opportunities"
  | "generating_conversation"
  | "council_review"
  | "finalizing_report";

export const DEEP_AUDIT_STAGES: ReadonlyArray<{ id: DeepAuditStageId; label: string }> = [
  { id: "gathering_business_info", label: "Gathering business information" },
  { id: "inspecting_website", label: "Inspecting website" },
  { id: "reviewing_online_presence", label: "Reviewing public online presence" },
  { id: "identifying_opportunities", label: "Identifying service opportunities" },
  { id: "generating_conversation", label: "Generating conversation recommendations" },
  { id: "council_review", label: "Council review" },
  { id: "finalizing_report", label: "Finalizing report" },
];

export type DeepInvestigationOutcome =
  | "opportunity_identified"
  | "potential_opportunity"
  | "no_opportunity"
  | "insufficient_evidence"
  | "failed";

export type ConfidenceLevel = "high" | "medium" | "low";

export type DeepFindingCategory =
  | "website"
  | "mobile_ux"
  | "navigation"
  | "booking_ordering"
  | "contact_conversion"
  | "technical"
  | "online_presence"
  | "offering";

export interface DeepInspectedPage {
  url: string;
  finalUrl?: string | null;
  kind: "homepage" | "internal_page";
  status: "inspected" | "blocked" | "unreachable" | "js_shell" | "timeout";
  statusCode?: number | null;
  https?: boolean;
  loadTimeMs?: number | null;
  title?: string | null;
  metaDescription?: string | null;
  heroHeadline?: string | null;
  subHeadlines?: string[];
  navItems?: string[];
  ctaLabels?: string[];
  brokenLinks?: string[];
  hasContactForm?: boolean;
  contactFormUrl?: string | null;
  hasContactLink?: boolean;
  hasMobileViewport?: boolean | null;
  mobileOverflowX?: boolean | null;
  mobileReadableText?: boolean | null;
  cmsOrTech?: string[];
  ecommerceTools?: string[];
  bookingTools?: string[];
  paymentTools?: string[];
  analyticsTools?: string[];
  emailsFound?: string[];
  phonesFound?: string[];
  socialLinks?: string[];
  menuOrServiceMentions?: string[];
  pricingMentions?: string[];
  copyrightYear?: number | null;
  imageCount?: number | null;
  brokenImagesCount?: number | null;
  htmlTextLength?: number | null;
  wafBlocked?: boolean;
  isJsShell?: boolean;
  error?: string | null;
  checkedAt?: string;
}

export interface DeepPublicPresenceInput {
  instagramHandle?: string | null;
  instagramUrl?: string | null;
  instagramAccessible?: boolean | null;
  instagramStatus?: "inspected" | "blocked" | "private" | "unreachable" | "missing" | "unknown";
  instagramBio?: string | null;
  instagramFollowers?: number | null;
  instagramPostsCount?: number | null;
  instagramLastPostDays?: number | null;
  instagramExternalUrl?: string | null;
  instagramNote?: string | null;
  facebookUrl?: string | null;
  linkedinUrl?: string | null;
  otherProfiles?: string[];
  websiteToSocialLinks?: string[];
}

export interface DeepRawEvidence {
  executionTarget: "desktop" | "cloud";
  business: BusinessEvidenceInput & {
    leadId?: number;
    location?: string | null;
    igLastPostDays?: number | null;
  };
  websitePages: DeepInspectedPage[];
  publicPresence?: DeepPublicPresenceInput | null;
  collectedAt?: string;
  durationMs?: number;
}

export interface DeepFinding {
  id: string;
  problemKey: string;
  title: string;
  category: DeepFindingCategory;
  observation: string;
  evidence: string;
  sourceUrl: string | null;
  observedAt: string;
  confidence: ConfidenceLevel;
  confidenceScore: number;
  potentialImpact: string;
  recommendedService: string;
  suggestedConversationAngle: string;
  status: "observed" | "inferred";
  evidenceRefs: string[];
}

export interface ConversationTalkingPoint {
  id: string;
  topic: string;
  observed: string;
  whyItMatters: string;
  conversationStarter: string;
  relevantService: string;
  evidenceRef: string;
  sourceUrl: string | null;
  confidence: ConfidenceLevel;
}

export interface InspectedSourceRecord {
  url: string;
  kind: "homepage" | "internal_page" | "instagram" | "social" | "maps_record";
  status: "inspected" | "blocked" | "unreachable" | "js_shell" | "private" | "not_found" | "timeout";
  statusCode?: number | null;
  title?: string | null;
  checkedAt: string;
}

export interface DeepInvestigationResult {
  investigationId: string;
  leadId: number | null;
  businessId: string | null;
  executionTarget: "desktop" | "cloud";
  rubricVersion: typeof DEEP_INVESTIGATION_RUBRIC_VERSION;
  auditVersion: typeof DEEP_INVESTIGATION_AUDIT_VERSION;
  outcome: DeepInvestigationOutcome;
  /** 0..100 when opportunity_identified or no_opportunity (0); ALWAYS null for insufficient_evidence/failed. */
  score: number | null;
  scoreBreakdown: RubricScoreBreakdown | null;
  confidence: ConfidenceLevel;
  confidenceScore: number;
  summary: string;
  findings: DeepFinding[];
  talkingPoints: ConversationTalkingPoint[];
  limitations: string[];
  unknowns: string[];
  inspectedSources: InspectedSourceRecord[];
  websiteAudit: {
    homepageUrl: string | null;
    pagesInspected: number;
    mobileViewport: boolean | null;
    mobileOverflowX: boolean | null;
    navigationItems: string[];
    brokenLinks: string[];
    ctaLabels: string[];
    outdatedSignals: string[];
    contactAccessibility: string[];
  };
  publicPresence: {
    instagramHandle: string | null;
    instagramAccessible: boolean | null;
    instagramBio: string | null;
    instagramFollowers: number | null;
    instagramLastPostDays: number | null;
    websiteToSocialLinked: boolean | null;
    brandingConsistencyNotes: string[];
    otherProfiles: string[];
  };
  businessOffering: {
    servicesAndProducts: string[];
    pricingSignals: string[];
    bookingFlows: string[];
    orderingFlows: string[];
    inquiryFlows: string[];
  };
  councilReview: {
    verdict: string;
    acceptedCount: number;
    rejectedCount: number;
    evidenceCoverage: number;
    criticsRun: string[];
    contradictions: Array<{ problemKey: string; description: string }>;
  };
  recommendedServices: string[];
  serviceProfileHash: string | null;
  evidenceHash: string;
  investigatedAt: string;
  durationMs: number;
  failureReason: string | null;
}

function confidenceLabel(score: number): ConfidenceLevel {
  if (score >= 0.75) return "high";
  if (score >= 0.48) return "medium";
  return "low";
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function uniqueStrings(items: Array<string | null | undefined>, max = 30): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

function normalizeHost(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const withScheme = /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`;
    return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function extractIgHandle(raw?: string | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  let cleaned = raw.trim().replace(/^@/, "");
  const m = cleaned.match(/instagram\.com\/([a-zA-Z0-9._]+)/i);
  if (m && m[1]) cleaned = m[1];
  cleaned = cleaned.replace(/[/?#].*$/, "").trim().toLowerCase();
  if (!cleaned || ["p", "reel", "reels", "stories", "explore", "accounts"].includes(cleaned)) {
    return null;
  }
  return cleaned;
}

function resolveDefaultProfile(profile?: FreelancerServiceProfile | null): FreelancerServiceProfile {
  if (profile) return profile;
  return buildFreelancerServiceProfile({
    professionSlug: "digital_marketing",
    services: ["website_development", "conversion_optimization", "seo", "social_media_marketing"],
  });
}

function mapCriticProblemToCategory(problemKey: string, domain: string): DeepFindingCategory {
  if (problemKey.includes("mobile")) return "mobile_ux";
  if (problemKey.includes("ordering") || problemKey.includes("booking") || problemKey.includes("ecommerce")) {
    return "booking_ordering";
  }
  if (problemKey.includes("cta") || problemKey.includes("lead_intake") || problemKey.includes("chat")) {
    return "contact_conversion";
  }
  if (problemKey.includes("ssl") || problemKey.includes("load") || problemKey.includes("analytics") || problemKey.includes("broken")) {
    return "technical";
  }
  if (problemKey.includes("social") || domain === "social_presence_content") return "online_presence";
  if (domain === "seo_content" || domain === "website_ux_conversion") return "website";
  return "offering";
}

function humanizeFindingTitle(problemKey: string, fallbackClaim: string): string {
  const map: Record<string, string> = {
    no_website: "No official business website listed",
    invalid_ssl: "Website lacks valid HTTPS / SSL encryption",
    weak_template_website: "Website relies on a basic template or subdomain",
    slow_website_load: "Slow homepage load performance",
    missing_mobile_viewport: "Missing mobile responsive viewport configuration",
    mobile_horizontal_overflow: "Mobile layout has horizontal overflow",
    broken_cta_links: "Broken or dead call-to-action / internal links",
    broken_images_detected: "Broken images detected on inspected pages",
    missing_primary_cta: "No clear primary call-to-action above the fold",
    outdated_site_copyright: "Outdated website presentation and technical signals",
    missing_online_booking: "No visible online booking or reservation flow",
    multi_location_booking_portal: "Multi-location booking flow appears fragmented",
    missing_online_ordering: "No visible online ordering journey",
    multi_location_ordering_portal: "Multi-location ordering flow appears fragmented",
    missing_ecommerce_storefront: "No online storefront or checkout detected",
    missing_seo_title: "Missing page title metadata",
    missing_meta_description: "Missing search meta description",
    weak_seo_metadata: "Under-optimized search title or meta description",
    stale_or_missing_blog_content: "No active blog or recent content updates",
    missing_social_presence: "No public Instagram profile linked",
    dormant_social_presence: "Instagram profile appears inactive recently",
    missing_website_to_social_link: "Website does not link to the business's Instagram profile",
    social_website_link_mismatch: "Instagram bio link does not match the business website",
    missing_analytics_tracking: "No web analytics or conversion tracking detected",
    missing_ad_pixel_retargeting: "No retargeting pixel detected",
    missing_live_chat_automation: "No instant chat or automated inquiry assistant",
    manual_lead_intake: "No dedicated online inquiry or contact form found",
    manual_booking_workflow: "Booking appears manual without online self-scheduling",
    weak_value_proposition_copy: "Unclear value proposition copy on homepage",
    missing_hero_headline: "Homepage lacks a clear hero headline",
    low_website_visual_imagery: "Limited visual imagery on inspected pages",
    no_website_video_media: "No promotional or explainer video on website",
  };
  if (map[problemKey]) return map[problemKey];
  const clean = fallbackClaim.replace(/\.$/, "").trim();
  return clean.length > 72 ? `${clean.slice(0, 69)}...` : clean;
}

function buildConsultativeStarter(params: {
  problemKey: string;
  businessName: string;
  status: "observed" | "inferred";
  sourceLabel?: string;
}): string {
  const { problemKey, businessName, status } = params;
  const starters: Record<string, string> = {
    missing_online_ordering:
      "Do customers currently have a way to order directly through your website, or do most orders come through phone calls or third-party apps?",
    multi_location_ordering_portal:
      "How are customers currently placing online orders across your different locations — is that handled centrally or per branch?",
    missing_online_booking:
      "When someone wants to book or reserve with you after hours, do they currently call or email, or is there an online scheduling link we didn't spot?",
    multi_location_booking_portal:
      "How do customers typically book across your locations right now — through one central calendar or separate branch numbers?",
    missing_mobile_viewport:
      "Have you noticed many visitors browsing your site from phones? Looking at the mobile layout, a few elements appear unoptimized for smaller screens.",
    mobile_horizontal_overflow:
      "Have customers mentioned any trouble navigating your site on mobile? When we checked mobile view, parts of the page extended past the screen width.",
    broken_cta_links:
      "We noticed one or two links or buttons on your site didn't resolve cleanly — are you currently using a different page for customer inquiries?",
    broken_images_detected:
      "We noticed a few images didn't load cleanly on your site during our check — have you recently updated pages or moved hosting?",
    invalid_ssl:
      "Did you know some visitors may see a browser security warning on your domain right now? Is SSL renewal managed by your host or manually?",
    slow_website_load:
      "How long has your current site been running? A few heavy assets seemed to slow down initial load, especially for first-time mobile visitors.",
    no_website:
      `Right now it looks like ${businessName} relies mostly on Maps and direct calls rather than a dedicated website — have you considered whether a simple homepage would help customers check your offerings beforehand?`,
    weak_template_website:
      "Are you happy with how your current template site converts visitors into inquiries, or are you planning an upgrade as the business grows?",
    missing_primary_cta:
      "When new visitors land on your homepage, what's the main action you want them to take first — calling, booking, or submitting an inquiry?",
    manual_lead_intake:
      "Do most customer inquiries come in by phone right now, or do you prefer people filling out a quick online form?",
    missing_website_to_social_link:
      "We saw your Instagram profile separately from your website — is social a channel you want website visitors to discover too?",
    social_website_link_mismatch:
      "We noticed your Instagram bio points to a different link than your main site — are you intentionally directing followers elsewhere right now?",
    dormant_social_presence:
      "Is Instagram still an active channel for you this season, or have you shifted focus to other ways of reaching local customers?",
    missing_social_presence:
      "Do you currently use social channels like Instagram to share updates with local customers, or mostly rely on search and word of mouth?",
    missing_meta_description:
      "Are local search visitors finding the right pages when they Google your services, or are you looking to improve how your site shows up in search?",
    missing_seo_title:
      "How are most new customers finding you online right now — Google search, Maps, or referrals?",
    missing_analytics_tracking:
      "Do you currently track which pages or campaigns bring in the most inquiries on your site?",
    outdated_site_copyright:
      "Has your website had a refresh recently, or has most of the focus been on day-to-day operations?",
  };

  if (starters[problemKey]) return starters[problemKey];
  if (status === "inferred") {
    return `Out of curiosity, how are you currently handling this area at ${businessName}, and is it something on your radar for the next few months?`;
  }
  return `While reviewing ${businessName}'s public pages, we noticed an area that might affect how visitors take action — is that something you've been meaning to update?`;
}

function buildWhyItMatters(problemKey: string, status: "observed" | "inferred"): string {
  const impacts: Record<string, string> = {
    missing_online_ordering:
      "Customers browsing the menu online may need to call or switch to another channel to place an order.",
    multi_location_ordering_portal:
      "Visitors looking to order may experience friction if they cannot quickly select a location and complete an order online.",
    missing_online_booking:
      "Visitors ready to schedule outside business hours may hesitate or look elsewhere if no direct booking path is visible.",
    multi_location_booking_portal:
      "Prospective customers may have trouble picking the right branch and booking directly.",
    missing_mobile_viewport:
      "Local customers searching on smartphones often bounce quickly when text and buttons require pinch-zooming.",
    mobile_horizontal_overflow:
      "Sideways scrolling on phones makes menus, pricing, or buttons harder to tap reliably.",
    broken_cta_links:
      "When a prominent button or link fails to open, interested visitors can hit a dead end right before contacting you.",
    broken_images_detected:
      "Missing visuals can make an otherwise legitimate business page look incomplete or unmaintained.",
    invalid_ssl:
      "Modern browsers display 'Not Secure' warnings on invalid HTTPS, which can erode first-impression trust.",
    slow_website_load:
      "Slow initial rendering increases drop-off for mobile visitors arriving from Google Maps or search.",
    no_website:
      "Prospects comparing local options often check a website to verify menus, pricing, or services before calling.",
    weak_template_website:
      "A basic subdomain or templated layout can limit credibility and conversion customization.",
    missing_primary_cta:
      "Clear above-the-fold next steps help first-time visitors understand how to book, order, or get in touch.",
    manual_lead_intake:
      "Offering a simple structured inquiry form captures leads from visitors who prefer not to call.",
    missing_website_to_social_link:
      "Cross-linking your website and Instagram lets visitors verify recent photos, updates, and community proof.",
    social_website_link_mismatch:
      "Consistent links between Instagram and your primary website reduce confusion for visitors moving between channels.",
    dormant_social_presence:
      "When a linked social profile hasn't posted in months, visitors checking it may wonder if hours or offerings are current.",
    missing_meta_description:
      "Search snippets without a custom meta description leave Google to auto-generate preview text.",
    missing_analytics_tracking:
      "Basic conversion tracking helps a business know which marketing efforts actually generate inquiries.",
  };
  if (impacts[problemKey]) return impacts[problemKey];
  return status === "observed"
    ? "Addressing this makes it easier for prospective customers to trust the business and take the next step."
    : "Worth checking whether this aligns with how the business prefers to serve customers.";
}

function buildDeepBusinessImpact(problemKey: string, fallback: string): string {
  return buildWhyItMatters(problemKey, "observed") || fallback;
}

/**
 * Pure deterministic Deep Opportunity Investigation runner.
 * Never fabricates missing evidence, never turns blocked/failed pages into
 * weaknesses, and never assigns 0/100 on `insufficient_evidence`.
 */
export async function runDeepInvestigation(params: {
  raw: DeepRawEvidence;
  profile?: FreelancerServiceProfile | null;
  investigationId?: string;
  aiConversationRefiner?: ((args: {
    businessName: string;
    findings: DeepFinding[];
    draftTalkingPoints: ConversationTalkingPoint[];
  }) => Promise<ConversationTalkingPoint[] | null>) | null;
}): Promise<DeepInvestigationResult> {
  const { raw } = params;
  const investigatedAt = raw.collectedAt ?? new Date().toISOString();
  const durationMs = Math.max(0, Math.round(raw.durationMs ?? 0));
  const investigationId =
    params.investigationId ??
    `deep_${stableShortHash(
      JSON.stringify({
        id: raw.business.id,
        leadId: raw.business.leadId ?? null,
        at: investigatedAt,
      }),
    )}`;
  const effectiveProfile = resolveDefaultProfile(params.profile);
  const interpreted = interpretFreelancerProfile(effectiveProfile);

  const pages = Array.isArray(raw.websitePages) ? raw.websitePages : [];
  const homepage = pages.find((p) => p.kind === "homepage") ?? pages[0] ?? null;
  const internalPages = pages.filter((p) => p !== homepage);

  const inspectedPages = pages.filter((p) => p.status === "inspected");
  const blockedOrFailedPages = pages.filter((p) => p.status !== "inspected");

  // Aggregate signals across ALL successfully inspected pages (never claim absent if found on an internal page!)
  const allCtas = uniqueStrings(inspectedPages.flatMap((p) => p.ctaLabels ?? []), 40);
  const allNavItems = uniqueStrings(inspectedPages.flatMap((p) => p.navItems ?? []), 30);
  const allBrokenLinks = uniqueStrings(inspectedPages.flatMap((p) => p.brokenLinks ?? []), 20);
  const allCms = uniqueStrings(inspectedPages.flatMap((p) => p.cmsOrTech ?? []), 15);
  const allEcom = uniqueStrings(inspectedPages.flatMap((p) => p.ecommerceTools ?? []), 15);
  const allBooking = uniqueStrings(inspectedPages.flatMap((p) => p.bookingTools ?? []), 15);
  const allPayments = uniqueStrings(inspectedPages.flatMap((p) => p.paymentTools ?? []), 15);
  const allAnalytics = uniqueStrings(inspectedPages.flatMap((p) => p.analyticsTools ?? []), 15);
  const allSocials = uniqueStrings([
    ...(inspectedPages.flatMap((p) => p.socialLinks ?? [])),
    ...(raw.publicPresence?.websiteToSocialLinks ?? []),
  ], 15);
  const allEmails = uniqueStrings(inspectedPages.flatMap((p) => p.emailsFound ?? []), 10);
  const allPhones = uniqueStrings(inspectedPages.flatMap((p) => p.phonesFound ?? []), 10);
  const allServicesAndProducts = uniqueStrings(
    inspectedPages.flatMap((p) => p.menuOrServiceMentions ?? []),
    25,
  );
  const allPricing = uniqueStrings(inspectedPages.flatMap((p) => p.pricingMentions ?? []), 15);

  const anyContactForm = inspectedPages.some((p) => Boolean(p.hasContactForm));
  const firstContactFormUrl = inspectedPages.find((p) => p.contactFormUrl)?.contactFormUrl ?? null;
  const anyContactLink = inspectedPages.some((p) => Boolean(p.hasContactLink));
  const anyMobileViewport =
    inspectedPages.length > 0
      ? inspectedPages.some((p) => p.hasMobileViewport === true)
        ? true
        : inspectedPages.some((p) => p.hasMobileViewport === false)
          ? false
          : null
      : null;
  const anyMobileOverflow =
    inspectedPages.some((p) => p.mobileOverflowX === true)
      ? true
      : inspectedPages.some((p) => p.mobileOverflowX === false)
        ? false
        : null;
  const totalBrokenImages = inspectedPages.reduce((sum, p) => sum + (p.brokenImagesCount ?? 0), 0);

  // Build merged HttpWebsiteSnapshotInput for EvidenceBundle
  const httpSnapshot: HttpWebsiteSnapshotInput | null = homepage
    ? {
        checked: homepage.status === "inspected" || homepage.status === "blocked" || homepage.status === "js_shell",
        reachable: homepage.status === "inspected",
        statusCode: homepage.statusCode ?? null,
        error: homepage.error ?? null,
        hasMobileViewport: anyMobileViewport,
        brokenLinks: allBrokenLinks,
        ctaLabels: allCtas,
        heroHeadline: homepage.heroHeadline ?? null,
        subHeadlines: homepage.subHeadlines ?? [],
        hasVideoOrMedia: inspectedPages.some((p) => Boolean((p as any).hasVideoOrMedia)),
        imageCount: inspectedPages.reduce((acc, p) => acc + (p.imageCount ?? 0), 0),
        copyrightYear: homepage.copyrightYear ?? null,
        title: homepage.title ?? null,
        metaDescription: homepage.metaDescription ?? null,
        cmsOrTech: allCms,
        ecommerceTools: [...allEcom, ...allPayments],
        bookingTools: allBooking,
        analyticsTools: allAnalytics,
        hasContactForm: anyContactForm,
        contactFormUrl: firstContactFormUrl,
        hasContactLink: anyContactLink,
        htmlTextLength: homepage.htmlTextLength ?? null,
        isJsShell: homepage.status === "js_shell" || Boolean(homepage.isJsShell),
        wafBlocked: homepage.status === "blocked" || Boolean(homepage.wafBlocked),
        evidenceSourceUrl: homepage.finalUrl ?? homepage.url,
        usedRootDomainFallback: false,
      }
    : null;

  const enrichedBusinessInput: BusinessEvidenceInput = {
    ...raw.business,
    ssl_valid:
      homepage?.status === "inspected" && typeof homepage.https === "boolean"
        ? homepage.https
        : raw.business.ssl_valid,
    load_time_ms:
      homepage?.status === "inspected" && typeof homepage.loadTimeMs === "number"
        ? homepage.loadTimeMs
        : raw.business.load_time_ms,
    email: raw.business.email || allEmails[0] || null,
    phone: raw.business.phone || allPhones[0] || null,
    instagram:
      raw.business.instagram ||
      raw.publicPresence?.instagramHandle ||
      allSocials.find((s) => /instagram\.com/i.test(s)) ||
      null,
    facebook:
      raw.business.facebook ||
      raw.publicPresence?.facebookUrl ||
      allSocials.find((s) => /facebook\.com/i.test(s)) ||
      null,
    linkedin:
      raw.business.linkedin ||
      raw.publicPresence?.linkedinUrl ||
      allSocials.find((s) => /linkedin\.com/i.test(s)) ||
      null,
    signals: {
      ...(raw.business.signals ?? {}),
      ...(raw.publicPresence?.instagramLastPostDays != null
        ? { ig_last_post_days: raw.publicPresence.instagramLastPostDays }
        : raw.business.igLastPostDays != null
          ? { ig_last_post_days: raw.business.igLastPostDays }
          : {}),
      ...(raw.publicPresence?.instagramFollowers != null
        ? { ig_followers: raw.publicPresence.instagramFollowers }
        : {}),
      ...(raw.publicPresence?.instagramBio
        ? { ig_bio: raw.publicPresence.instagramBio }
        : {}),
    },
  };

  const evidence: EvidenceBundle = buildEvidenceBundle(enrichedBusinessInput, {
    httpSnapshot,
    collectedAt: investigatedAt,
  });

  // Attach additional Deep Investigation EvidenceItems so every deep finding has
  // a verifiable evidenceRef in evidence.byId.
  const addDeepEvidence = (item: Omit<EvidenceItem, "collectedAt" | "businessId">) => {
    const full: EvidenceItem = {
      ...item,
      collectedAt: investigatedAt,
      businessId: evidence.businessId,
    };
    evidence.items.push(full);
    evidence.byId[full.id] = full;
  };

  if (inspectedPages.length > 0) {
    addDeepEvidence({
      id: "ev_deep_pages_inspected",
      source: raw.executionTarget === "desktop" ? "desktop_playwright" : "cloud_http",
      reliability: "high",
      category: "website",
      summary: `Inspected ${inspectedPages.length} page(s): ${inspectedPages
        .map((p) => p.finalUrl || p.url)
        .slice(0, 5)
        .join(", ")}`,
      data: {
        urls: inspectedPages.map((p) => p.finalUrl || p.url),
        navItems: allNavItems,
        ctas: allCtas,
        brokenLinks: allBrokenLinks,
        brokenImagesCount: totalBrokenImages,
      },
    });
  }

  if (anyMobileOverflow !== null || anyMobileViewport !== null) {
    addDeepEvidence({
      id: "ev_deep_mobile_usability",
      source: raw.executionTarget === "desktop" ? "desktop_playwright" : "cloud_http",
      reliability: "high",
      category: "website",
      summary: `Mobile check: viewport=${String(anyMobileViewport)}, horizontalOverflow=${String(anyMobileOverflow)}`,
      data: {
        hasMobileViewport: anyMobileViewport,
        mobileOverflowX: anyMobileOverflow,
      },
    });
  }

  const igHandle = extractIgHandle(enrichedBusinessInput.instagram);
  const igOnWebsite = allSocials.some((s) => /instagram\.com/i.test(s));
  const websiteHost = normalizeHost(enrichedBusinessInput.website);
  const igExtHost = normalizeHost(raw.publicPresence?.instagramExternalUrl);
  const igStatus = raw.publicPresence?.instagramStatus ?? (igHandle ? "unknown" : "missing");

  if (igHandle || allSocials.length > 0) {
    addDeepEvidence({
      id: "ev_deep_social_consistency",
      source: raw.executionTarget === "desktop" ? "desktop_social_check" : "cloud_social_check",
      reliability: raw.publicPresence?.instagramAccessible ? "high" : "medium",
      category: "social",
      summary: `Public presence: igHandle=${igHandle ?? "none"}, igStatus=${igStatus}, linkedOnWebsite=${igOnWebsite}`,
      data: {
        igHandle,
        igStatus,
        igOnWebsite,
        websiteHost,
        igExtHost,
        lastPostDays: raw.publicPresence?.instagramLastPostDays ?? evidence.facts.instagramLastPostDays,
      },
    });
  }

  // Record explicit limitations & unknowns (Absence of evidence is NOT evidence of absence!)
  const limitations: string[] = [];
  const unknowns: string[] = [];

  for (const p of blockedOrFailedPages) {
    if (p.status === "blocked") {
      limitations.push(`Page blocked automated inspection (WAF / anti-bot): ${p.url}`);
      unknowns.push(`Could not inspect ${p.url} due to automated access protection.`);
    } else if (p.status === "js_shell") {
      limitations.push(`Page rendered only a JavaScript shell without inspectable content: ${p.url}`);
      unknowns.push(`Interactive page contents on ${p.url} could not be verified.`);
    } else if (p.status === "timeout") {
      limitations.push(`Page timed out before completing load: ${p.url}`);
      unknowns.push(`Full layout and links on ${p.url} remain unverified due to timeout.`);
    } else {
      limitations.push(`Page failed to load (${p.error || p.statusCode || "unreachable"}): ${p.url}`);
      unknowns.push(`Could not verify content on ${p.url}.`);
    }
  }

  if (igHandle && (igStatus === "blocked" || igStatus === "unreachable" || igStatus === "private")) {
    const reasonLabel =
      igStatus === "private"
        ? "profile is private"
        : igStatus === "blocked"
          ? "Instagram blocked or required login to view posts"
          : "Instagram profile could not be reached";
    limitations.push(`Public Instagram (@${igHandle}) limitation: ${reasonLabel}.`);
    unknowns.push(`Recent Instagram activity for @${igHandle} could not be verified.`);
  }

  // Build inspectedSources audit trail
  const inspectedSources: InspectedSourceRecord[] = [];
  if (raw.business.id) {
    inspectedSources.push({
      url: `mast://business/${raw.business.id}`,
      kind: "maps_record",
      status: "inspected",
      checkedAt: investigatedAt,
    });
  }
  for (const p of pages) {
    inspectedSources.push({
      url: p.finalUrl || p.url,
      kind: p.kind,
      status: p.status,
      statusCode: p.statusCode ?? null,
      title: p.title ?? null,
      checkedAt: p.checkedAt ?? investigatedAt,
    });
  }
  if (igHandle) {
    inspectedSources.push({
      url: raw.publicPresence?.instagramUrl || `https://www.instagram.com/${igHandle}/`,
      kind: "instagram",
      status:
        igStatus === "inspected"
          ? "inspected"
          : igStatus === "blocked"
            ? "blocked"
            : igStatus === "private"
              ? "private"
              : igStatus === "unreachable"
                ? "unreachable"
                : "not_found",
      checkedAt: investigatedAt,
    });
  }

  // Run Council of Critics over the deep EvidenceBundle
  const councilResult: OpportunityAuditResult = await runCouncilAudit(evidence, effectiveProfile, {
    auditedAt: investigatedAt,
  });

  // Check disqualification / niche mismatch first
  const nicheMismatch =
    evidence.facts.niche && evidence.facts.category
      ? evaluateNicheRelevance(evidence.facts.niche, evidence.facts.category, evidence.facts.name)
      : null;
  const isBlockedOutByGate = Boolean(evidence.facts.isDisqualified || nicheMismatch?.status === "mismatch");

  // Build DeepFindings starting from Council-accepted findings, then add
  // validated deep-inspection findings (respecting evidence-ref & no-fabrication rules).
  const deepFindings: DeepFinding[] = [];
  const seenProblemKeys = new Set<string>();
  const primarySourceUrl =
    inspectedPages[0]?.finalUrl ||
    inspectedPages[0]?.url ||
    enrichedBusinessInput.website ||
    null;

  if (!isBlockedOutByGate) {
    for (const cf of councilResult.findings) {
      seenProblemKeys.add(cf.problemKey);
      const serviceLabels = cf.matchedServices
        .map((id) => getServiceById(id)?.label ?? id)
        .filter(Boolean);
      const recommendedService =
        serviceLabels[0] || cf.recommendedSolution || "Digital Strategy & Web Optimization";
      const evSummaries = cf.evidenceRefs
        .map((id) => evidence.byId[id]?.summary)
        .filter(Boolean)
        .join(" | ");
      const sourceUrl =
        cf.problemKey.includes("social") && igHandle
          ? `https://www.instagram.com/${igHandle}/`
          : primarySourceUrl;

      deepFindings.push({
        id: `deep:${cf.problemKey}`,
        problemKey: cf.problemKey,
        title: humanizeFindingTitle(cf.problemKey, cf.claim),
        category: mapCriticProblemToCategory(cf.problemKey, cf.criticDomain),
        observation: cf.claim,
        evidence: evSummaries || `Verified during investigation of ${sourceUrl ?? "business profile"}.`,
        sourceUrl,
        observedAt: investigatedAt,
        confidence: confidenceLabel(cf.confidence),
        confidenceScore: cf.confidence,
        potentialImpact: buildDeepBusinessImpact(cf.problemKey, cf.recommendedSolution),
        recommendedService,
        suggestedConversationAngle: buildConsultativeStarter({
          problemKey: cf.problemKey,
          businessName: evidence.facts.name,
          status: cf.status,
        }),
        status: cf.status,
        evidenceRefs: cf.evidenceRefs,
      });
    }

    // Additional deep website/presence findings ONLY when directly observed on inspected pages
    if (inspectedPages.length > 0 && evidence.websiteAccess === "reachable") {
      // 1. Mobile horizontal overflow (real Playwright layout check)
      if (anyMobileOverflow === true && !seenProblemKeys.has("mobile_horizontal_overflow") && evidence.byId.ev_deep_mobile_usability) {
        seenProblemKeys.add("mobile_horizontal_overflow");
        deepFindings.push({
          id: "deep:mobile_horizontal_overflow",
          problemKey: "mobile_horizontal_overflow",
          title: "Mobile layout overflows horizontally",
          category: "mobile_ux",
          observation: "At mobile viewport width (390px), page content exceeded the horizontal viewport width, causing sideways scrolling.",
          evidence: `Mobile layout check on ${primarySourceUrl} detected scrollWidth > innerWidth.`,
          sourceUrl: primarySourceUrl,
          observedAt: investigatedAt,
          confidence: "high",
          confidenceScore: 0.88,
          potentialImpact: buildWhyItMatters("mobile_horizontal_overflow", "observed"),
          recommendedService: "Mobile UX & Responsive Layout Fix",
          suggestedConversationAngle: buildConsultativeStarter({
            problemKey: "mobile_horizontal_overflow",
            businessName: evidence.facts.name,
            status: "observed",
          }),
          status: "observed",
          evidenceRefs: ["ev_deep_mobile_usability"],
        });
      }

      // 2. Broken images on inspected pages
      if (totalBrokenImages > 0 && !seenProblemKeys.has("broken_images_detected") && evidence.byId.ev_deep_pages_inspected) {
        seenProblemKeys.add("broken_images_detected");
        deepFindings.push({
          id: "deep:broken_images_detected",
          problemKey: "broken_images_detected",
          title: `${totalBrokenImages} broken image(s) detected`,
          category: "technical",
          observation: `${totalBrokenImages} image element(s) failed to load across the inspected pages.`,
          evidence: `Inspected ${inspectedPages.length} page(s) and found ${totalBrokenImages} image(s) with zero natural width.`,
          sourceUrl: primarySourceUrl,
          observedAt: investigatedAt,
          confidence: "high",
          confidenceScore: 0.86,
          potentialImpact: buildWhyItMatters("broken_images_detected", "observed"),
          recommendedService: "Website Maintenance & Media Optimization",
          suggestedConversationAngle: buildConsultativeStarter({
            problemKey: "broken_images_detected",
            businessName: evidence.facts.name,
            status: "observed",
          }),
          status: "observed",
          evidenceRefs: ["ev_deep_pages_inspected"],
        });
      }

      // 3. No direct contact form / hard-to-reach inquiry path across homepage + contact page
      const bm = classifyBusinessModel({
        name: evidence.facts.name,
        category: evidence.facts.category,
        niche: evidence.facts.niche,
        website: evidence.facts.website,
        email: evidence.facts.email,
        heroHeadline: evidence.facts.heroHeadline,
        ctaLabels: allCtas,
        techCms: evidence.facts.techCms,
        techEcommerce: evidence.facts.techEcommerce,
        techBooking: evidence.facts.techBooking,
        hasOrderingCapability: evidence.facts.hasOrderingCapability,
        priceRange: evidence.facts.priceRange,
        multiLocation: evidence.facts.multiLocation,
        detectedLocationCount: evidence.facts.detectedLocationCount,
      });

      if (
        !anyContactForm &&
        allEmails.length === 0 &&
        bm.model !== "institutional_counter" &&
        !seenProblemKeys.has("manual_lead_intake") &&
        evidence.byId.ev_deep_pages_inspected
      ) {
        seenProblemKeys.add("manual_lead_intake");
        deepFindings.push({
          id: "deep:manual_lead_intake",
          problemKey: "manual_lead_intake",
          title: "No visible online inquiry form or direct email on inspected pages",
          category: "contact_conversion",
          observation: `Inspected ${inspectedPages.length} page(s) including navigation and contact destinations, and could not identify a working inquiry form or published contact email.`,
          evidence: `Checked ${inspectedPages.map((p) => p.finalUrl || p.url).slice(0, 3).join(", ")}.`,
          sourceUrl: primarySourceUrl,
          observedAt: investigatedAt,
          confidence: "medium",
          confidenceScore: 0.72,
          potentialImpact: buildWhyItMatters("manual_lead_intake", "observed"),
          recommendedService: "Lead Capture & Contact Flow Setup",
          suggestedConversationAngle: buildConsultativeStarter({
            problemKey: "manual_lead_intake",
            businessName: evidence.facts.name,
            status: "observed",
          }),
          status: "observed",
          evidenceRefs: ["ev_deep_pages_inspected"],
        });
      }

      // 4. Missing website-to-social link when a public Instagram handle is known
      if (igHandle && !igOnWebsite && !seenProblemKeys.has("missing_website_to_social_link") && evidence.byId.ev_deep_social_consistency) {
        seenProblemKeys.add("missing_website_to_social_link");
        deepFindings.push({
          id: "deep:missing_website_to_social_link",
          problemKey: "missing_website_to_social_link",
          title: "Website does not link to business Instagram profile",
          category: "online_presence",
          observation: `The business has an Instagram profile (@${igHandle}), but no link to it was detected across the ${inspectedPages.length} inspected website page(s).`,
          evidence: `Inspected website pages did not contain an instagram.com/${igHandle} link.`,
          sourceUrl: primarySourceUrl,
          observedAt: investigatedAt,
          confidence: "medium",
          confidenceScore: 0.74,
          potentialImpact: buildWhyItMatters("missing_website_to_social_link", "observed"),
          recommendedService: "Social Integration & Brand Consistency",
          suggestedConversationAngle: buildConsultativeStarter({
            problemKey: "missing_website_to_social_link",
            businessName: evidence.facts.name,
            status: "observed",
          }),
          status: "observed",
          evidenceRefs: ["ev_deep_social_consistency"],
        });
      }

      // 5. Instagram bio external link mismatch
      if (
        igHandle &&
        websiteHost &&
        igExtHost &&
        igExtHost !== websiteHost &&
        !igExtHost.endsWith(`.${websiteHost}`) &&
        !seenProblemKeys.has("social_website_link_mismatch") &&
        evidence.byId.ev_deep_social_consistency
      ) {
        seenProblemKeys.add("social_website_link_mismatch");
        deepFindings.push({
          id: "deep:social_website_link_mismatch",
          problemKey: "social_website_link_mismatch",
          title: "Instagram bio link differs from primary website",
          category: "online_presence",
          observation: `Public Instagram bio (@${igHandle}) links to ${igExtHost}, whereas the primary website is ${websiteHost}.`,
          evidence: `Compared website domain (${websiteHost}) with Instagram external URL (${raw.publicPresence?.instagramExternalUrl}).`,
          sourceUrl: `https://www.instagram.com/${igHandle}/`,
          observedAt: investigatedAt,
          confidence: "medium",
          confidenceScore: 0.72,
          potentialImpact: buildWhyItMatters("social_website_link_mismatch", "observed"),
          recommendedService: "Social Bio & Landing Funnel Alignment",
          suggestedConversationAngle: buildConsultativeStarter({
            problemKey: "social_website_link_mismatch",
            businessName: evidence.facts.name,
            status: "observed",
          }),
          status: "observed",
          evidenceRefs: ["ev_deep_social_consistency"],
        });
      }
    }
  }

  // Filter out any finding without a valid evidenceRef in evidence.byId (strict integrity gate)
  const verifiedFindings = deepFindings.filter(
    (f) => f.evidenceRefs.length > 0 && f.evidenceRefs.every((ref) => Boolean(evidence.byId[ref])),
  );

  // Sort findings: observed first, then highest confidenceScore
  verifiedFindings.sort((a, b) => {
    if (a.status !== b.status) return a.status === "observed" ? -1 : 1;
    return b.confidenceScore - a.confidenceScore;
  });

  // Build Conversation Intelligence talking points (max 5; never pad if fewer credible findings!)
  let talkingPoints: ConversationTalkingPoint[] = verifiedFindings.slice(0, 5).map((f, idx) => ({
    id: `tp_${idx + 1}_${f.problemKey}`,
    topic: f.title,
    observed: f.observation,
    whyItMatters: f.potentialImpact,
    conversationStarter: f.suggestedConversationAngle,
    relevantService: f.recommendedService,
    evidenceRef: f.evidenceRefs[0],
    sourceUrl: f.sourceUrl,
    confidence: f.confidence,
  }));

  if (params.aiConversationRefiner && talkingPoints.length > 0) {
    try {
      const refined = await params.aiConversationRefiner({
        businessName: evidence.facts.name,
        findings: verifiedFindings,
        draftTalkingPoints: talkingPoints,
      });
      if (Array.isArray(refined) && refined.length > 0) {
        // Enforce strict evidence integrity: every refined point must keep a valid evidenceRef
        // and cannot exceed verifiedFindings count or 5.
        const validRefined = refined
          .filter((tp) => tp && tp.evidenceRef && Boolean(evidence.byId[tp.evidenceRef]))
          .slice(0, Math.min(5, verifiedFindings.length));
        if (validRefined.length > 0) {
          talkingPoints = validRefined;
        }
      }
    } catch {
      // Deterministic talking points remain authoritative on AI failure
    }
  }

  // Determine Deep Investigation Outcome & Score (Phase 4)
  const observedCount = verifiedFindings.filter((f) => f.status === "observed").length;
  const websiteUninspectable =
    evidence.websiteAccess === "blocked" ||
    evidence.websiteAccess === "unreachable" ||
    evidence.websiteAccess === "unverifiable";

  let outcome: DeepInvestigationOutcome;
  let finalScore: number | null = null;
  let scoreBreakdown: RubricScoreBreakdown | null = councilResult.scoreBreakdown;

  if (isBlockedOutByGate) {
    outcome = "no_opportunity";
    finalScore = 0;
    scoreBreakdown = {
      identifiedNeed: 0,
      serviceFit: 0,
      businessImpact: 0,
      evidenceConfidence: round1(councilResult.findings.length === 0 ? 10 : 0),
      actionability: 0,
    };
  } else if (verifiedFindings.length === 0) {
    if (
      websiteUninspectable ||
      councilResult.auditStatus === "insufficient_evidence" ||
      (inspectedPages.length === 0 && evidence.websiteAccess !== "missing")
    ) {
      outcome = "insufficient_evidence";
      finalScore = null;
      scoreBreakdown = null;
    } else {
      outcome = "no_opportunity";
      finalScore = 0;
      scoreBreakdown = councilResult.scoreBreakdown ?? {
        identifiedNeed: 0,
        serviceFit: 0,
        businessImpact: 0,
        evidenceConfidence: 12,
        actionability: 0,
      };
    }
  } else if (observedCount > 0 && !websiteUninspectable) {
    outcome = "opportunity_identified";
    // Score across ALL verified findings (Council + deep-only findings like
    // mobile_horizontal_overflow, manual_lead_intake, broken_images_detected,
    // social consistency gaps) through the calibrated Phase 8 rubric scorer so
    // multiple real deep findings score higher than a single borderline signal.
    const councilByKey = new Map(councilResult.findings.map((cf) => [cf.problemKey, cf]));
    const deepOnlyMeta: Record<
      string,
      {
        criticDomain: CriticDomain;
        severity: number;
        businessImpact: number;
        fallbackProblemKeys: string[];
      }
    > = {
      mobile_horizontal_overflow: {
        criticDomain: "website_ux_conversion",
        severity: 0.74,
        businessImpact: 0.72,
        fallbackProblemKeys: ["mobile_unfriendly_website", "broken_links_or_ctas"],
      },
      broken_images_detected: {
        criticDomain: "website_ux_conversion",
        severity: 0.68,
        businessImpact: 0.66,
        fallbackProblemKeys: ["broken_links_or_ctas", "weak_template_website"],
      },
      manual_lead_intake: {
        criticDomain: "automation_technical",
        severity: 0.62,
        businessImpact: 0.65,
        fallbackProblemKeys: ["manual_lead_intake", "missing_primary_cta"],
      },
      missing_website_to_social_link: {
        criticDomain: "business_operations",
        severity: 0.45,
        businessImpact: 0.48,
        fallbackProblemKeys: ["stale_social_content", "no_social_link"],
      },
      social_website_link_mismatch: {
        criticDomain: "business_operations",
        severity: 0.56,
        businessImpact: 0.58,
        fallbackProblemKeys: ["stale_social_content", "no_social_link"],
      },
    };

    const calibratedFindingsForScore: CriticFinding[] = verifiedFindings.map((vf) => {
      const cf = councilByKey.get(vf.problemKey);
      if (cf) {
        if (cf.problemKey === "slow_website_load" && typeof evidence.facts.loadTimeMs === "number") {
          const ms = evidence.facts.loadTimeMs;
          const calibratedSev = ms >= 7500 ? 0.78 : ms >= 5500 ? 0.68 : 0.56;
          const calibratedImpact = ms >= 7500 ? 0.74 : ms >= 5500 ? 0.66 : 0.56;
          return {
            ...cf,
            severity: calibratedSev,
            businessImpact: calibratedImpact,
          };
        }
        return cf;
      }

      const meta = deepOnlyMeta[vf.problemKey];
      const matched = new Set<string>(interpreted.solvableProblemMap[vf.problemKey] ?? []);
      if (matched.size === 0 && meta) {
        for (const fk of meta.fallbackProblemKeys) {
          for (const sid of interpreted.solvableProblemMap[fk] ?? []) {
            matched.add(sid);
          }
        }
      }
      if (matched.size === 0 && interpreted.activeServices.length > 0) {
        matched.add(interpreted.activeServices[0].id);
      }

      return {
        id: vf.id,
        criticDomain: meta?.criticDomain ?? "website_ux_conversion",
        opportunityType: "visible_deficiency",
        problemKey: vf.problemKey,
        claim: vf.observation,
        evidenceRefs: vf.evidenceRefs,
        status: vf.status,
        severity: meta?.severity ?? 0.6,
        confidence: vf.confidenceScore,
        businessImpact: meta?.businessImpact ?? 0.62,
        matchedServices: Array.from(matched),
        recommendedSolution: vf.recommendedService,
      };
    });

    const scoredDeep = scoreAdjudicatedAudit({
      adjudication: {
        verdict: "scored",
        reason: councilResult.opportunityReason,
        evidenceCoverage: councilResult.findings.length > 0 ? 1 : 0.85,
        acceptedFindings: calibratedFindingsForScore,
        rejectedFindings: councilResult.rejectedFindings,
        contradictions: councilResult.contradictions,
        deduplicatedCount: 0,
      },
      evidence,
      interpreted,
      criticsRun: councilResult.criticsRun,
      auditedAt: investigatedAt,
    });
    finalScore = scoredDeep.opportunityScore;
    scoreBreakdown = scoredDeep.scoreBreakdown;
  } else {
    // Only inferred signals OR partial/blocked evidence
    outcome = "potential_opportunity";
    if (websiteUninspectable) {
      finalScore = null;
      scoreBreakdown = null;
    } else {
      finalScore = councilResult.opportunityScore;
      scoreBreakdown = councilResult.scoreBreakdown;
    }
  }

  const avgConfidenceScore =
    verifiedFindings.length > 0
      ? Number(
          (
            verifiedFindings.reduce((sum, f) => sum + f.confidenceScore, 0) /
            verifiedFindings.length
          ).toFixed(2),
        )
      : outcome === "no_opportunity"
        ? Number((councilResult.confidence || 0.75).toFixed(2))
        : 0;

  const summary = (() => {
    if (outcome === "insufficient_evidence") {
      return `Could not verify enough public website or profile content for ${evidence.facts.name} (${limitations[0] ?? "limited public access"}).`;
    }
    if (outcome === "no_opportunity") {
      return isBlockedOutByGate
        ? `No opportunity identified: ${councilResult.opportunityReason}`
        : `Inspected ${inspectedPages.length} page(s) and public presence for ${evidence.facts.name}; no material digital or conversion gaps were identified within scope.`;
    }
    if (outcome === "potential_opportunity") {
      return `Identified ${verifiedFindings.length} preliminary signal(s) for ${evidence.facts.name}, though some evidence remains incomplete.`;
    }
    const topTitles = verifiedFindings.slice(0, 2).map((f) => f.title.toLowerCase());
    return `Identified ${verifiedFindings.length} evidence-backed opportunity finding(s) across ${Math.max(1, inspectedPages.length)} inspected source(s), led by ${topTitles.join(" and ")}.`;
  })();

  const recommendedServices = uniqueStrings(
    [
      ...councilResult.recommendedServices,
      ...verifiedFindings.map((f) => f.recommendedService),
    ],
    8,
  );

  const outdatedSignals: string[] = [];
  if (homepage?.copyrightYear != null && new Date().getUTCFullYear() - homepage.copyrightYear >= 6) {
    outdatedSignals.push(`Footer copyright year ${homepage.copyrightYear}`);
  }
  if (evidence.facts.sslValid === false) {
    outdatedSignals.push("Invalid SSL certificate");
  }
  if (anyMobileViewport === false) {
    outdatedSignals.push("Missing mobile viewport tag");
  }

  const contactAccessibility: string[] = [];
  if (anyContactForm) contactAccessibility.push("Contact form detected");
  if (allEmails.length > 0 || evidence.facts.email) contactAccessibility.push("Email address visible");
  if (allPhones.length > 0 || evidence.facts.phone) contactAccessibility.push("Phone number visible");
  if (anyContactLink) contactAccessibility.push("Contact page/link available");

  const brandingConsistencyNotes: string[] = [];
  if (igHandle && igOnWebsite) {
    brandingConsistencyNotes.push("Website links directly to public Instagram profile");
  } else if (igHandle && inspectedPages.length > 0) {
    brandingConsistencyNotes.push("Website did not show a link to the known Instagram handle");
  }
  if (websiteHost && igExtHost) {
    brandingConsistencyNotes.push(
      igExtHost === websiteHost || igExtHost.endsWith(`.${websiteHost}`)
        ? "Instagram bio link matches primary website domain"
        : `Instagram bio links to ${igExtHost} (differs from ${websiteHost})`,
    );
  }

  const evidenceCoverage =
    inspectedSources.filter((s) => s.status === "inspected").length /
    Math.max(1, inspectedSources.length);

  return {
    investigationId,
    leadId: raw.business.leadId ?? null,
    businessId: raw.business.id || null,
    executionTarget: raw.executionTarget,
    rubricVersion: DEEP_INVESTIGATION_RUBRIC_VERSION,
    auditVersion: DEEP_INVESTIGATION_AUDIT_VERSION,
    outcome,
    score: finalScore,
    scoreBreakdown,
    confidence: confidenceLabel(avgConfidenceScore),
    confidenceScore: avgConfidenceScore,
    summary,
    findings: verifiedFindings,
    talkingPoints,
    limitations,
    unknowns,
    inspectedSources,
    websiteAudit: {
      homepageUrl: primarySourceUrl,
      pagesInspected: inspectedPages.length,
      mobileViewport: anyMobileViewport,
      mobileOverflowX: anyMobileOverflow,
      navigationItems: allNavItems,
      brokenLinks: allBrokenLinks,
      ctaLabels: allCtas,
      outdatedSignals,
      contactAccessibility,
    },
    publicPresence: {
      instagramHandle: igHandle,
      instagramAccessible: raw.publicPresence?.instagramAccessible ?? null,
      instagramBio: raw.publicPresence?.instagramBio ?? evidence.facts.instagramBio ?? null,
      instagramFollowers: raw.publicPresence?.instagramFollowers ?? evidence.facts.instagramFollowers ?? null,
      instagramLastPostDays: raw.publicPresence?.instagramLastPostDays ?? evidence.facts.instagramLastPostDays ?? null,
      websiteToSocialLinked: inspectedPages.length > 0 ? igOnWebsite : null,
      brandingConsistencyNotes,
      otherProfiles: uniqueStrings([
        enrichedBusinessInput.facebook,
        enrichedBusinessInput.linkedin,
        ...(raw.publicPresence?.otherProfiles ?? []),
      ], 10),
    },
    businessOffering: {
      servicesAndProducts: allServicesAndProducts,
      pricingSignals: allPricing,
      bookingFlows: allBooking,
      orderingFlows: [...allEcom, ...allPayments],
      inquiryFlows: uniqueStrings([
        anyContactForm ? (firstContactFormUrl || "Website contact form") : null,
        anyContactLink ? "Contact link" : null,
      ]),
    },
    councilReview: {
      verdict: councilResult.auditStatus,
      acceptedCount: councilResult.findings.length,
      rejectedCount: councilResult.rejectedFindings.length,
      evidenceCoverage: Number(evidenceCoverage.toFixed(2)),
      criticsRun: councilResult.criticsRun,
      contradictions: councilResult.contradictions.map((c) => ({
        problemKey: c.problemKey,
        description: c.description,
      })),
    },
    recommendedServices,
    serviceProfileHash: effectiveProfile.serviceProfileHash,
    evidenceHash: evidence.evidenceHash,
    investigatedAt,
    durationMs,
    failureReason: null,
  };
}
