/**
 * src/opportunityIntelligence/critics.ts
 *
 * Phase 5 — Modular Specialist Critics (All 11 Domains).
 *
 * Design principles:
 *   - Critics are selected dynamically from the freelancer's declared services
 *     via `interpretFreelancerProfile()`.
 *   - Deterministic evidence-backed checks run first.
 *   - Every finding MUST cite valid EvidenceItem IDs from EvidenceBundle.byId.
 *   - Every finding is explicitly classified into one of the three opportunity
 *     types (`visible_deficiency`, `growth_opportunity`, `operational_opportunity`)
 *     and tagged `observed` vs `inferred`.
 *   - Missing or inaccessible evidence NEVER produces a deficiency finding —
 *     critics return `insufficient_evidence` instead.
 *   - Critics NEVER output a final numeric opportunity score.
 */

import type {
  CriticDomain,
  CriticFinding,
  CriticResult,
  EvidenceBundle,
  InterpretedFreelancerProfile,
} from "./types.js";

export type SpecialistCriticFn = (
  evidence: EvidenceBundle,
  interpreted: InterpretedFreelancerProfile,
) => CriticResult;

const HOSPITALITY_FOOD_RE = /\b(restaurant|cafe|café|coffee|bakery|bistro|pizzeria|bar|pub|diner|catering|deli|grill|patisserie|food)\b/i;
const RETAIL_PRODUCT_RE = /\b(retail|store|boutique|shop|bakery|roaster|florist|jewelry|cosmetic|apparel|clothing|gift|salon|brewery)\b/i;
const APPOINTMENT_SERVICE_RE = /\b(salon|barber|spa|wellness|dental|dentist|clinic|chiropract|optometr|vet|veterinar|fitness|yoga|pilates|massage|tattoo|auto repair|mechanic|law firm|accountant|consultant|photography|restaurant)\b/i;

function makeFinding(
  criticDomain: CriticDomain,
  partial: Omit<CriticFinding, "id" | "criticDomain" | "matchedServices">,
): CriticFinding {
  return {
    id: `${criticDomain}:${partial.problemKey}`,
    criticDomain,
    matchedServices: [],
    ...partial,
  };
}

function finalizeCritic(
  criticDomain: CriticDomain,
  findings: CriticFinding[],
  hadObservableEvidence: boolean,
  insufficientNote: string,
): CriticResult {
  if (findings.length > 0) {
    return { criticDomain, outcome: "findings", findings };
  }
  if (!hadObservableEvidence) {
    return {
      criticDomain,
      outcome: "insufficient_evidence",
      findings: [],
      notes: insufficientNote,
    };
  }
  return { criticDomain, outcome: "no_opportunity", findings: [] };
}

// ─── 1. Website, UX & Conversion Critic ──────────────────────────────────────
const websiteUxConversionCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];
  const catText = `${f.category ?? ""} ${f.niche ?? ""}`;

  if (ev.websiteAccess === "missing" && ev.byId.ev_website_absent) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "visible_deficiency",
        problemKey: "no_website",
        claim: "No website is listed on Google Maps.",
        evidenceRefs: ["ev_website_absent"],
        status: "observed",
        severity: 0.9,
        confidence: 0.9,
        businessImpact: 0.85,
        recommendedSolution: "Build a fast, mobile-first website with clear conversion CTAs.",
      }),
    );
    return finalizeCritic("website_ux_conversion", findings, true, "");
  }

  if (ev.websiteAccess !== "reachable") {
    return finalizeCritic(
      "website_ux_conversion",
      [],
      false,
      `Website content was ${ev.websiteAccess}; cannot assess UX or conversion without reachable HTML.`,
    );
  }

  if (f.sslValid === false && ev.byId.ev_website_health) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "visible_deficiency",
        problemKey: "invalid_ssl",
        claim: "Website has an invalid or expired SSL certificate, triggering browser security warnings.",
        evidenceRefs: ["ev_website_health"],
        status: "observed",
        severity: 0.85,
        confidence: 0.95,
        businessImpact: 0.85,
        recommendedSolution: "Fix HTTPS/SSL configuration and modernize hosting security.",
      }),
    );
  }

  if (f.websiteIsWeak === true && ev.byId.ev_website_health) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "visible_deficiency",
        problemKey: "weak_template_website",
        claim: "Website runs on a free/templated builder or weak subdomain rather than a custom domain experience.",
        evidenceRefs: ["ev_website_health"],
        status: "observed",
        severity: 0.72,
        confidence: 0.85,
        businessImpact: 0.72,
        recommendedSolution: "Upgrade from a generic template builder to a custom conversion-focused site.",
      }),
    );
  }

  if (typeof f.loadTimeMs === "number" && f.loadTimeMs > 4000 && ev.byId.ev_website_health) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "visible_deficiency",
        problemKey: "slow_website_load",
        claim: `Website load time measured at ${(f.loadTimeMs / 1000).toFixed(1)}s (above 4.0s threshold).`,
        evidenceRefs: ["ev_website_health"],
        status: "observed",
        severity: 0.65,
        confidence: 0.85,
        businessImpact: 0.68,
        recommendedSolution: "Optimize page performance, asset delivery, and core landing speed.",
      }),
    );
  }

  if (f.hasMobileViewport === false && ev.byId.ev_website_structure) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "visible_deficiency",
        problemKey: "missing_mobile_viewport",
        claim: "Homepage HTML lacks a responsive mobile viewport meta tag.",
        evidenceRefs: ["ev_website_structure"],
        status: "observed",
        severity: 0.78,
        confidence: 0.9,
        businessImpact: 0.8,
        recommendedSolution: "Implement responsive mobile-first layout and viewport configuration.",
      }),
    );
  }

  if (f.brokenCtas.length > 0 && ev.byId.ev_website_structure) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "visible_deficiency",
        problemKey: "broken_cta_links",
        claim: `Homepage contains ${f.brokenCtas.length} broken/dead high-intent CTA link(s) (${f.brokenCtas.slice(0, 2).join(", ")}).`,
        evidenceRefs: ["ev_website_structure"],
        status: "observed",
        severity: 0.82,
        confidence: 0.88,
        businessImpact: 0.82,
        recommendedSolution: "Repair broken conversion buttons and connect working booking/contact destinations.",
      }),
    );
  }

  if (ev.byId.ev_website_structure && f.ctaLabels.length === 0) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "visible_deficiency",
        problemKey: "missing_primary_cta",
        claim: "Inspected homepage lacks a clear primary call-to-action button or conversion link.",
        evidenceRefs: ["ev_website_structure"],
        status: "observed",
        severity: 0.62,
        confidence: 0.75,
        businessImpact: 0.68,
        recommendedSolution: "Add above-the-fold conversion CTAs aligned with customer booking or inquiries.",
      }),
    );
  }

  const currentYear = new Date().getUTCFullYear();
  if (f.copyrightYear != null && currentYear - f.copyrightYear >= 2 && ev.byId.ev_website_health) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "visible_deficiency",
        problemKey: "outdated_site_copyright",
        claim: `Website footer displays an outdated copyright year (${f.copyrightYear}).`,
        evidenceRefs: ["ev_website_health"],
        status: "observed",
        severity: 0.45,
        confidence: 0.8,
        businessImpact: 0.48,
        recommendedSolution: "Refresh website design and content to reflect an active, trustworthy brand.",
      }),
    );
  }

  // Growth opportunities grounded in observed business category + observed tech stack
  if (
    f.techStackObserved &&
    f.techBooking === false &&
    APPOINTMENT_SERVICE_RE.test(catText) &&
    ev.byId.ev_tech_stack &&
    ev.byId.ev_maps_profile
  ) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "growth_opportunity",
        problemKey: "missing_online_booking",
        claim: `${f.category ?? "Service business"} has a reachable website without a detected online booking or reservation tool.`,
        evidenceRefs: ["ev_tech_stack", "ev_maps_profile"],
        status: "observed",
        severity: 0.68,
        confidence: 0.78,
        businessImpact: 0.76,
        recommendedSolution: "Integrate self-serve online booking or table reservations directly into the site.",
      }),
    );
  }

  if (
    f.techStackObserved &&
    !f.techEcommerce &&
    HOSPITALITY_FOOD_RE.test(catText) &&
    ev.byId.ev_tech_stack &&
    ev.byId.ev_maps_profile
  ) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "growth_opportunity",
        problemKey: "missing_online_ordering",
        claim: `${f.category ?? "Hospitality business"} has no detected direct online ordering/e-commerce platform on its site.`,
        evidenceRefs: ["ev_tech_stack", "ev_maps_profile"],
        status: "inferred",
        severity: 0.6,
        confidence: 0.7,
        businessImpact: 0.72,
        recommendedSolution: "Add direct commission-free online ordering or menu checkout.",
      }),
    );
  } else if (
    f.techStackObserved &&
    !f.techEcommerce &&
    RETAIL_PRODUCT_RE.test(catText) &&
    ev.byId.ev_tech_stack &&
    ev.byId.ev_maps_profile
  ) {
    findings.push(
      makeFinding("website_ux_conversion", {
        opportunityType: "growth_opportunity",
        problemKey: "missing_ecommerce_storefront",
        claim: `${f.category ?? "Retail business"} has no detected e-commerce storefront on its website.`,
        evidenceRefs: ["ev_tech_stack", "ev_maps_profile"],
        status: "inferred",
        severity: 0.62,
        confidence: 0.7,
        businessImpact: 0.74,
        recommendedSolution: "Launch a Shopify or custom e-commerce storefront to sell products online.",
      }),
    );
  }

  return finalizeCritic("website_ux_conversion", findings, true, "");
};

// ─── 2. SEO & Content Critic ─────────────────────────────────────────────────
const seoContentCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];
  const hasSeoEvidence = Boolean(ev.byId.ev_seo_metadata);

  if (!hasSeoEvidence) {
    return finalizeCritic(
      "seo_content",
      [],
      false,
      "Website SEO metadata was not observed.",
    );
  }

  if (f.seoHasTitle === false) {
    findings.push(
      makeFinding("seo_content", {
        opportunityType: "visible_deficiency",
        problemKey: "missing_seo_title",
        claim: "Homepage is missing an HTML <title> tag.",
        evidenceRefs: ["ev_seo_metadata"],
        status: "observed",
        severity: 0.75,
        confidence: 0.92,
        businessImpact: 0.72,
        recommendedSolution: "Implement keyword-targeted page titles and local SEO foundations.",
      }),
    );
  }

  if (f.seoHasMetaDescription === false) {
    findings.push(
      makeFinding("seo_content", {
        opportunityType: "visible_deficiency",
        problemKey: "missing_meta_description",
        claim: "Homepage is missing an HTML meta description tag.",
        evidenceRefs: ["ev_seo_metadata"],
        status: "observed",
        severity: 0.62,
        confidence: 0.92,
        businessImpact: 0.62,
        recommendedSolution: "Write search-optimized meta descriptions to improve local search CTR.",
      }),
    );
  }

  if (
    f.seoHasTitle === true &&
    typeof f.seoTitleLength === "number" &&
    (f.seoTitleLength < 15 || f.seoTitleLength > 75)
  ) {
    findings.push(
      makeFinding("seo_content", {
        opportunityType: "visible_deficiency",
        problemKey: "weak_seo_metadata",
        claim: `Homepage title tag length (${f.seoTitleLength} chars) falls outside SEO best-practice bounds.`,
        evidenceRefs: ["ev_seo_metadata"],
        status: "observed",
        severity: 0.45,
        confidence: 0.85,
        businessImpact: 0.5,
        recommendedSolution: "Optimize on-page SEO title and metadata structure for local search intent.",
      }),
    );
  }

  if (
    f.hasBlog === false ||
    (f.hasBlog === true && typeof f.blogLastPostDays === "number" && f.blogLastPostDays > 180)
  ) {
    findings.push(
      makeFinding("seo_content", {
        opportunityType: "growth_opportunity",
        problemKey: "stale_or_missing_blog_content",
        claim:
          f.hasBlog === true
            ? `Blog appears inactive (~${f.blogLastPostDays} days since latest detected post date).`
            : "Website has no detected blog or editorial content section for organic search capture.",
        evidenceRefs: ["ev_seo_metadata"],
        status: f.hasBlog === true ? "observed" : "inferred",
        severity: 0.48,
        confidence: 0.7,
        businessImpact: 0.55,
        recommendedSolution: "Build an evergreen local SEO content & blog strategy.",
      }),
    );
  }

  return finalizeCritic("seo_content", findings, true, "");
};

// ─── 3. Brand & Visual Identity Critic ───────────────────────────────────────
const brandVisualIdentityCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];
  const hasEvidence = Boolean(
    ev.byId.ev_website_health || ev.byId.ev_visual_audit || ev.byId.ev_maps_reviews,
  );

  if (!hasEvidence) {
    return finalizeCritic(
      "brand_visual_identity",
      [],
      false,
      "No website, visual audit, or Maps visual evidence available.",
    );
  }

  if (f.websiteIsWeak === true && ev.byId.ev_website_health) {
    findings.push(
      makeFinding("brand_visual_identity", {
        opportunityType: "visible_deficiency",
        problemKey: "weak_visual_brand_presence",
        claim: "Business relies on a generic/free template site rather than a cohesive branded web presence.",
        evidenceRefs: ["ev_website_health"],
        status: "observed",
        severity: 0.68,
        confidence: 0.82,
        businessImpact: 0.68,
        recommendedSolution: "Develop a cohesive visual brand identity and custom branded collateral.",
      }),
    );
  }

  if (ev.byId.ev_visual_audit && f.visualAuditBullets.length > 0) {
    findings.push(
      makeFinding("brand_visual_identity", {
        opportunityType: "visible_deficiency",
        problemKey: "inconsistent_brand_identity",
        claim: `Visual audit noted presentation issues: ${f.visualAuditBullets[0]}`,
        evidenceRefs: ["ev_visual_audit"],
        status: "observed",
        severity: 0.72,
        confidence: 0.85,
        businessImpact: 0.7,
        recommendedSolution: "Unify brand typography, visual hierarchy, and storefront presentation.",
      }),
    );
  }

  const catText = `${f.category ?? ""} ${f.niche ?? ""}`;
  if (
    (HOSPITALITY_FOOD_RE.test(catText) || RETAIL_PRODUCT_RE.test(catText)) &&
    ev.byId.ev_maps_profile &&
    ev.byId.ev_maps_reviews &&
    typeof f.reviewsCount === "number" &&
    f.reviewsCount >= 40
  ) {
    findings.push(
      makeFinding("brand_visual_identity", {
        opportunityType: "growth_opportunity",
        problemKey: "retail_packaging_brand_opportunity",
        claim: `Established ${f.category ?? "physical brand"} (${f.reviewsCount} public reviews) is positioned to benefit from branded packaging or print collateral.`,
        evidenceRefs: ["ev_maps_profile", "ev_maps_reviews"],
        status: "inferred",
        severity: 0.5,
        confidence: 0.62,
        businessImpact: 0.58,
        recommendedSolution: "Offer custom branded packaging, menu design, or take-home brand collateral.",
      }),
    );
  }

  return finalizeCritic("brand_visual_identity", findings, true, "");
};

// ─── 4. Social Presence & Content Critic ─────────────────────────────────────
const socialPresenceCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];

  // CRITICAL HONESTY RULE: If Instagram exists but was blocked/rate-limited/unknown,
  // NEVER treat it as inactive! Return insufficient_evidence.
  if (f.instagram && ev.instagramAccess !== "reachable") {
    return finalizeCritic(
      "social_presence_content",
      [],
      false,
      `Instagram profile exists (${f.instagram}) but could not be inspected (${ev.instagramAccess}).`,
    );
  }

  if (ev.byId.ev_social_absent) {
    findings.push(
      makeFinding("social_presence_content", {
        opportunityType: "visible_deficiency",
        problemKey: "missing_social_presence",
        claim: "No Instagram, Facebook, or LinkedIn social links were detected on the inspected website.",
        evidenceRefs: ["ev_social_absent"],
        status: "observed",
        severity: 0.65,
        confidence: 0.78,
        businessImpact: 0.65,
        recommendedSolution: "Establish and connect branded social channels with a consistent publishing cadence.",
      }),
    );
  }

  if (
    ev.instagramAccess === "reachable" &&
    typeof f.instagramLastPostDays === "number" &&
    f.instagramLastPostDays > 45 &&
    ev.byId.ev_social_presence
  ) {
    findings.push(
      makeFinding("social_presence_content", {
        opportunityType: "visible_deficiency",
        problemKey: "dormant_social_presence",
        claim: `Instagram account appears dormant (~${f.instagramLastPostDays} days since last post).`,
        evidenceRefs: ["ev_social_presence"],
        status: "observed",
        severity: 0.72,
        confidence: 0.88,
        businessImpact: 0.7,
        recommendedSolution: "Reactivate social presence with a recurring content calendar and visual templates.",
      }),
    );
  }

  if (
    ev.byId.ev_maps_reviews &&
    typeof f.reviewsRating === "number" &&
    f.reviewsRating >= 4.4 &&
    typeof f.reviewsCount === "number" &&
    f.reviewsCount >= 50 &&
    (ev.byId.ev_social_absent || (ev.instagramAccess === "reachable" && (f.instagramFollowers ?? 0) < 1500))
  ) {
    const refs = ["ev_maps_reviews", ev.byId.ev_social_absent ? "ev_social_absent" : "ev_social_presence"];
    findings.push(
      makeFinding("social_presence_content", {
        opportunityType: "growth_opportunity",
        problemKey: "unmonetized_high_rating_demand",
        claim: `Strong customer reputation (${f.reviewsRating}★ across ${f.reviewsCount} reviews) is under-leveraged on social media.`,
        evidenceRefs: refs,
        status: "inferred",
        severity: 0.58,
        confidence: 0.72,
        businessImpact: 0.68,
        recommendedSolution: "Turn customer demand and reviews into local social acquisition campaigns.",
      }),
    );
  }

  const hadObservableSocial = Boolean(ev.byId.ev_social_absent || ev.instagramAccess === "reachable");
  return finalizeCritic(
    "social_presence_content",
    findings,
    hadObservableSocial,
    "Social channels were not verifiable from available public evidence.",
  );
};

// ─── 5. Automation & Technical Systems Critic ────────────────────────────────
const automationTechnicalCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];

  if (!f.techStackObserved || !ev.byId.ev_tech_stack) {
    return finalizeCritic(
      "automation_technical",
      [],
      false,
      "Website technology stack was not observed (never assuming missing tech from uninspected sites).",
    );
  }

  const catText = `${f.category ?? ""} ${f.niche ?? ""}`;

  if (f.techChat === false && ev.byId.ev_maps_reviews && (f.reviewsCount ?? 0) >= 30) {
    findings.push(
      makeFinding("automation_technical", {
        opportunityType: "growth_opportunity",
        problemKey: "missing_live_chat_automation",
        claim: "Website has no detected chat widget or AI inquiry assistant despite active customer volume.",
        evidenceRefs: ["ev_tech_stack", "ev_maps_reviews"],
        status: "inferred",
        severity: 0.55,
        confidence: 0.72,
        businessImpact: 0.62,
        recommendedSolution: "Deploy an AI receptionist/chat assistant to capture and qualify web inquiries 24/7.",
      }),
    );
  }

  if (f.techBooking === false && APPOINTMENT_SERVICE_RE.test(catText) && ev.byId.ev_maps_profile) {
    findings.push(
      makeFinding("automation_technical", {
        opportunityType: "operational_opportunity",
        problemKey: "manual_booking_workflow",
        claim: `${f.category ?? "Appointment-based business"} has no detected online booking automation on its website, indicating manual phone/email scheduling.`,
        evidenceRefs: ["ev_tech_stack", "ev_maps_profile"],
        status: "inferred",
        severity: 0.66,
        confidence: 0.74,
        businessImpact: 0.74,
        recommendedSolution: "Automate appointment scheduling, reminders, and calendar sync.",
      }),
    );
  }

  if (!f.contactFormUrl && f.email && ev.byId.ev_contacts && ev.byId.ev_tech_stack) {
    findings.push(
      makeFinding("automation_technical", {
        opportunityType: "operational_opportunity",
        problemKey: "manual_lead_intake",
        claim: "Website relies on direct email/phone without a structured intake form or CRM capture workflow.",
        evidenceRefs: ["ev_contacts", "ev_tech_stack"],
        status: "inferred",
        severity: 0.52,
        confidence: 0.68,
        businessImpact: 0.6,
        recommendedSolution: "Set up automated lead intake forms routed into a CRM with instant follow-ups.",
      }),
    );
  }

  if (f.techEmailMarketing === false && f.techAnalytics === false) {
    findings.push(
      makeFinding("automation_technical", {
        opportunityType: "operational_opportunity",
        problemKey: "disconnected_crm_marketing",
        claim: "No detected email marketing or analytics integrations on the inspected website.",
        evidenceRefs: ["ev_tech_stack"],
        status: "inferred",
        severity: 0.54,
        confidence: 0.68,
        businessImpact: 0.6,
        recommendedSolution: "Connect website forms, CRM, and automated customer retention workflows.",
      }),
    );
  }

  if (f.techEmailMarketing === false) {
    findings.push(
      makeFinding("automation_technical", {
        opportunityType: "growth_opportunity",
        problemKey: "missing_email_retention_stack",
        claim: "Website has no detected newsletter or email retention tooling.",
        evidenceRefs: ["ev_tech_stack"],
        status: "inferred",
        severity: 0.48,
        confidence: 0.68,
        businessImpact: 0.56,
        recommendedSolution: "Implement automated email capture and repeat-customer lifecycle sequences.",
      }),
    );
  }

  return finalizeCritic("automation_technical", findings, true, "");
};

// ─── 6. Data & Analytics Critic ──────────────────────────────────────────────
const dataAnalyticsCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];

  if (!f.techStackObserved || !ev.byId.ev_tech_stack) {
    return finalizeCritic(
      "data_analytics",
      [],
      false,
      "Website analytics stack was not observed.",
    );
  }

  if (f.techAnalytics === false) {
    findings.push(
      makeFinding("data_analytics", {
        opportunityType: "visible_deficiency",
        problemKey: "missing_analytics_tracking",
        claim: "No web analytics (GA4/GTM/Plausible) detected on the inspected website.",
        evidenceRefs: ["ev_tech_stack"],
        status: "observed",
        severity: 0.66,
        confidence: 0.82,
        businessImpact: 0.65,
        recommendedSolution: "Install GA4 + conversion event tracking and an executive KPI dashboard.",
      }),
    );
  }

  if (f.techAdPixels === false) {
    findings.push(
      makeFinding("data_analytics", {
        opportunityType: "growth_opportunity",
        problemKey: "missing_ad_pixel_retargeting",
        claim: "No Meta or Google Ads conversion/retargeting pixels detected on the website.",
        evidenceRefs: ["ev_tech_stack"],
        status: "observed",
        severity: 0.52,
        confidence: 0.78,
        businessImpact: 0.58,
        recommendedSolution: "Configure ad conversion pixels and retargeting audiences to measure ROI.",
      }),
    );
  }

  if (f.multiLocation === true && ev.byId.ev_growth_signals) {
    findings.push(
      makeFinding("data_analytics", {
        opportunityType: "operational_opportunity",
        problemKey: "manual_reporting_opportunity",
        claim: "Multi-location footprint suggests cross-branch reporting consolidation potential.",
        evidenceRefs: ["ev_growth_signals", "ev_tech_stack"],
        status: "inferred",
        severity: 0.58,
        confidence: 0.65,
        businessImpact: 0.68,
        recommendedSolution: "Build automated multi-location BI dashboards unifying sales and marketing data.",
      }),
    );
  }

  return finalizeCritic("data_analytics", findings, true, "");
};

// ─── 7. Business Operations Critic ───────────────────────────────────────────
const businessOperationsCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];
  const hasOpsSignals = Boolean(ev.byId.ev_growth_signals || ev.byId.ev_maps_reviews);

  if (!hasOpsSignals) {
    return finalizeCritic(
      "business_operations",
      [],
      false,
      "No growth, multi-location, or customer-operations signals observed.",
    );
  }

  if (f.multiLocation === true && ev.byId.ev_growth_signals) {
    findings.push(
      makeFinding("business_operations", {
        opportunityType: "operational_opportunity",
        problemKey: "multi_location_ops_complexity",
        claim: "Business operates multiple locations, creating operational standardization and coordination needs.",
        evidenceRefs: ["ev_growth_signals"],
        status: "inferred",
        severity: 0.62,
        confidence: 0.7,
        businessImpact: 0.74,
        recommendedSolution: "Standardize multi-location SOPs, scheduling, and centralized reporting workflows.",
      }),
    );
  }

  if ((f.hiring === true || f.newLocation === true) && ev.byId.ev_growth_signals) {
    findings.push(
      makeFinding("business_operations", {
        opportunityType: "operational_opportunity",
        problemKey: "hiring_growth_ops_strain",
        claim: `Website displays active expansion signals (${[f.hiring ? "hiring" : "", f.newLocation ? "new location" : ""].filter(Boolean).join(" & ")}).`,
        evidenceRefs: ["ev_growth_signals"],
        status: "observed",
        severity: 0.65,
        confidence: 0.82,
        businessImpact: 0.76,
        recommendedSolution: "Support expansion with scalable onboarding, workflow systems, and operational tooling.",
      }),
    );
  }

  if (
    f.ownerRespondsToReviews === false &&
    typeof f.reviewsCount === "number" &&
    f.reviewsCount >= 30 &&
    ev.byId.ev_maps_reviews
  ) {
    findings.push(
      makeFinding("business_operations", {
        opportunityType: "operational_opportunity",
        problemKey: "unanswered_customer_reviews",
        claim: `Business has ${f.reviewsCount} public reviews with no detected owner responses on Maps.`,
        evidenceRefs: ["ev_maps_reviews"],
        status: "observed",
        severity: 0.5,
        confidence: 0.72,
        businessImpact: 0.55,
        recommendedSolution: "Implement a customer feedback & review-response workflow for the team.",
      }),
    );
  }

  return finalizeCritic("business_operations", findings, true, "");
};

// ─── 8. Photography & Visual Media Critic ────────────────────────────────────
const photographyVisualMediaCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];
  const hasPhotoEvidence = Boolean(
    ev.byId.ev_maps_reviews || ev.byId.ev_website_structure,
  );

  if (!hasPhotoEvidence) {
    return finalizeCritic(
      "photography_visual_media",
      [],
      false,
      "No Google Maps photo status or website image count was observed.",
    );
  }

  if (f.hasPhotos === false && ev.byId.ev_maps_reviews) {
    findings.push(
      makeFinding("photography_visual_media", {
        opportunityType: "visible_deficiency",
        problemKey: "missing_maps_photos",
        claim: "Google Maps listing has no detected business photos.",
        evidenceRefs: ["ev_maps_reviews"],
        status: "observed",
        severity: 0.78,
        confidence: 0.85,
        businessImpact: 0.74,
        recommendedSolution: "Produce a commercial photography shoot covering products, interior, and storefront.",
      }),
    );
  }

  if (
    typeof f.imageCount === "number" &&
    f.imageCount <= 2 &&
    ev.byId.ev_website_structure
  ) {
    findings.push(
      makeFinding("photography_visual_media", {
        opportunityType: "visible_deficiency",
        problemKey: "low_website_visual_imagery",
        claim: `Inspected homepage contains very sparse visual imagery (${f.imageCount} image(s)).`,
        evidenceRefs: ["ev_website_structure"],
        status: "observed",
        severity: 0.68,
        confidence: 0.82,
        businessImpact: 0.68,
        recommendedSolution: "Create a library of crisp, custom commercial and brand photography for web and social.",
      }),
    );
  }

  return finalizeCritic("photography_visual_media", findings, true, "");
};

// ─── 9. Video & Audio Opportunities Critic ───────────────────────────────────
const videoAudioCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];
  const hasEvidence = Boolean(
    ev.byId.ev_website_structure || ev.byId.ev_maps_reviews,
  );

  if (!hasEvidence) {
    return finalizeCritic(
      "video_audio",
      [],
      false,
      "No website media structure or customer-demand context observed.",
    );
  }

  const catText = `${f.category ?? ""} ${f.niche ?? ""}`;
  if (f.hasVideoOrMedia === false && ev.byId.ev_website_structure) {
    findings.push(
      makeFinding("video_audio", {
        opportunityType: "growth_opportunity",
        problemKey: "no_website_video_media",
        claim: "Inspected homepage has no embedded promotional video or rich visual showcase.",
        evidenceRefs: ["ev_website_structure"],
        status: "observed",
        severity: 0.54,
        confidence: 0.78,
        businessImpact: 0.58,
        recommendedSolution: "Produce a short hero brand video or motion showcase for the website.",
      }),
    );
  }

  if (
    (HOSPITALITY_FOOD_RE.test(catText) || RETAIL_PRODUCT_RE.test(catText)) &&
    f.hasPhotos === true &&
    ev.byId.ev_maps_reviews &&
    (f.reviewsCount ?? 0) >= 35 &&
    (f.hasVideoOrMedia === false || ev.byId.ev_social_absent)
  ) {
    const refs = ["ev_maps_reviews"];
    if (ev.byId.ev_website_structure) refs.push("ev_website_structure");
    else if (ev.byId.ev_social_absent) refs.push("ev_social_absent");
    findings.push(
      makeFinding("video_audio", {
        opportunityType: "growth_opportunity",
        problemKey: "missing_promotional_video_strategy",
        claim: `Visual ${f.category ?? "local business"} has strong customer interest (${f.reviewsCount} reviews) but no detected promotional video showcase.`,
        evidenceRefs: refs,
        status: "inferred",
        severity: 0.6,
        confidence: 0.68,
        businessImpact: 0.66,
        recommendedSolution: "Launch short-form promotional video reels showcasing products and atmosphere.",
      }),
    );
  }

  if (
    f.multiLocation === true &&
    ev.byId.ev_growth_signals &&
    ev.byId.ev_maps_profile
  ) {
    findings.push(
      makeFinding("video_audio", {
        opportunityType: "growth_opportunity",
        problemKey: "audio_branding_opportunity",
        claim: "Multi-location consumer brand could leverage consistent commercial audio/voiceover production.",
        evidenceRefs: ["ev_growth_signals", "ev_maps_profile"],
        status: "inferred",
        severity: 0.45,
        confidence: 0.6,
        businessImpact: 0.5,
        recommendedSolution: "Create commercial audio branding, ad voiceovers, or sound design packages.",
      }),
    );
  }

  return finalizeCritic("video_audio", findings, true, "");
};

// ─── 10. Finance & Business Process Critic ───────────────────────────────────
const financeBusinessProcessCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];

  if (!ev.byId.ev_growth_signals) {
    return finalizeCritic(
      "finance_business_process",
      [],
      false,
      "No verified expansion or multi-location financial complexity signals observed (never inventing internal financial issues).",
    );
  }

  if (f.multiLocation === true || f.newLocation === true) {
    findings.push(
      makeFinding("finance_business_process", {
        opportunityType: "operational_opportunity",
        problemKey: "multi_location_financial_consolidation",
        claim: `Observed ${f.newLocation ? "new-location expansion" : "multi-location footprint"} creates multi-entity bookkeeping, cash-flow, and unit-economics needs.`,
        evidenceRefs: ["ev_growth_signals"],
        status: "inferred",
        severity: 0.64,
        confidence: 0.7,
        businessImpact: 0.76,
        recommendedSolution: "Provide multi-location bookkeeping automation, cash-flow forecasting, or fractional CFO advisory.",
      }),
    );
  }

  return finalizeCritic("finance_business_process", findings, true, "");
};

// ─── 11. Writing & Messaging Critic ──────────────────────────────────────────
const writingMessagingCritic: SpecialistCriticFn = (ev) => {
  const f = ev.facts;
  const findings: CriticFinding[] = [];
  const hasCopyEvidence = Boolean(ev.byId.ev_website_structure || ev.byId.ev_seo_metadata);

  if (!hasCopyEvidence) {
    return finalizeCritic(
      "writing_messaging",
      [],
      false,
      "Homepage copy and metadata were not observed.",
    );
  }

  if (ev.byId.ev_website_structure && !f.heroHeadline) {
    findings.push(
      makeFinding("writing_messaging", {
        opportunityType: "visible_deficiency",
        problemKey: "missing_hero_headline",
        claim: "Inspected homepage lacks a clear H1 hero headline communicating its value proposition.",
        evidenceRefs: ["ev_website_structure"],
        status: "observed",
        severity: 0.65,
        confidence: 0.85,
        businessImpact: 0.65,
        recommendedSolution: "Rewrite homepage hero headline and positioning copy for immediate customer clarity.",
      }),
    );
  }

  if (
    ev.byId.ev_seo_metadata &&
    (f.seoHasMetaDescription === false ||
      (typeof f.seoMetaDescriptionLength === "number" && f.seoMetaDescriptionLength < 40))
  ) {
    findings.push(
      makeFinding("writing_messaging", {
        opportunityType: "visible_deficiency",
        problemKey: "weak_value_proposition_copy",
        claim: "Website lacks descriptive positioning copy in its search snippet/meta description.",
        evidenceRefs: ["ev_seo_metadata"],
        status: "observed",
        severity: 0.56,
        confidence: 0.8,
        businessImpact: 0.58,
        recommendedSolution: "Craft clear brand messaging and conversion-focused website copy.",
      }),
    );
  }

  return finalizeCritic("writing_messaging", findings, true, "");
};

export const SPECIALIST_CRITICS: Record<CriticDomain, SpecialistCriticFn> = {
  website_ux_conversion: websiteUxConversionCritic,
  seo_content: seoContentCritic,
  brand_visual_identity: brandVisualIdentityCritic,
  social_presence_content: socialPresenceCritic,
  automation_technical: automationTechnicalCritic,
  data_analytics: dataAnalyticsCritic,
  business_operations: businessOperationsCritic,
  photography_visual_media: photographyVisualMediaCritic,
  video_audio: videoAudioCritic,
  finance_business_process: financeBusinessProcessCritic,
  writing_messaging: writingMessagingCritic,
};

/**
 * Runs ONLY the specialist critics activated by the freelancer's interpreted
 * service profile. Each critic runs independently and returns structured results.
 */
export function runSelectedCritics(
  evidence: EvidenceBundle,
  interpreted: InterpretedFreelancerProfile,
): CriticResult[] {
  return interpreted.activeCritics.map((domain) => {
    const fn = SPECIALIST_CRITICS[domain];
    return fn(evidence, interpreted);
  });
}
