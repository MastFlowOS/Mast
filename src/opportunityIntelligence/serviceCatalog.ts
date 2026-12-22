/**
 * src/opportunityIntelligence/serviceCatalog.ts
 *
 * Phase 2 — Freelancer Service Catalog, Profile Hash, Profile Interpreter &
 * Canonical Profile Resolution.
 *
 * Covers ALL 12 canonical MAST focus areas with concrete, selectable services
 * that determine:
 *   1. Which specialist critics run for this freelancer.
 *   2. Which canonical problem keys match the freelancer's actual scope.
 *
 * Pure deterministic TypeScript (browser + Node safe — uses a pure SHA-256
 * or FNV-1a/SHA-256-compatible deterministic hash without Node-only imports
 * so frontend Settings & Onboarding can import the catalog directly).
 */

import {
  PROFESSION_SLUGS,
  isProfessionSlug,
  professionSlugForLabel,
  type ProfessionSlug,
} from "../lib/professions.js";
import type {
  CriticDomain,
  FreelancerServiceDefinition,
  FreelancerServiceProfile,
  InterpretedFreelancerProfile,
} from "./types.js";

export const FREELANCER_SERVICE_CATALOG: readonly FreelancerServiceDefinition[] = [
  // ─── 1. Programming & Tech ─────────────────────────────────────────────────
  {
    id: "website_development",
    label: "Website Development",
    shortDescription: "Custom responsive websites, redesigns, speed & SSL upgrades",
    professionSlug: "programming_tech",
    critics: ["website_ux_conversion"],
    solvableProblemKeys: [
      "no_website",
      "weak_template_website",
      "invalid_ssl",
      "slow_website_load",
      "missing_mobile_viewport",
      "broken_cta_links",
      "outdated_site_copyright",
      "missing_primary_cta",
      "missing_online_booking",
      "missing_online_ordering",
      "multi_location_ordering_portal",
      "multi_location_booking_portal",
    ],
  },
  {
    id: "ecommerce_development",
    label: "E-Commerce Development",
    shortDescription: "Shopify / WooCommerce / online ordering & checkout storefronts",
    professionSlug: "programming_tech",
    critics: ["website_ux_conversion", "automation_technical"],
    solvableProblemKeys: [
      "missing_ecommerce_storefront",
      "missing_online_ordering",
      "multi_location_ordering_portal",
      "broken_cta_links",
      "weak_template_website",
      "slow_website_load",
    ],
  },
  {
    id: "web_applications",
    label: "Web Applications & Portals",
    shortDescription: "Custom booking portals, client dashboards & interactive web apps",
    professionSlug: "programming_tech",
    critics: ["website_ux_conversion", "automation_technical"],
    solvableProblemKeys: [
      "multi_location_ordering_portal",
      "multi_location_booking_portal",
      "manual_booking_workflow",
      "broken_cta_links",
    ],
  },
  {
    id: "ai_integrations",
    label: "AI Integrations & Chatbots",
    shortDescription: "AI receptionists, lead qualification chat & automated customer Q&A",
    professionSlug: "programming_tech",
    critics: ["automation_technical", "website_ux_conversion"],
    solvableProblemKeys: [
      "missing_live_chat_automation",
      "unanswered_customer_inquiries",
      "manual_lead_intake",
    ],
  },
  {
    id: "business_automation",
    label: "Business Automation",
    shortDescription: "Workflow automation, CRM pipelines & scheduling integrations",
    professionSlug: "programming_tech",
    critics: ["automation_technical", "business_operations"],
    solvableProblemKeys: [
      "manual_booking_workflow",
      "manual_lead_intake",
      "disconnected_crm_marketing",
      "multi_location_ops_complexity",
    ],
  },
  {
    id: "api_integrations",
    label: "API & Systems Integrations",
    shortDescription: "Connecting POS, booking, CRM, analytics & payment APIs",
    professionSlug: "programming_tech",
    critics: ["automation_technical", "data_analytics"],
    solvableProblemKeys: [
      "disconnected_crm_marketing",
      "missing_analytics_tracking",
      "manual_booking_workflow",
      "multi_location_ops_complexity",
    ],
  },
  {
    id: "mobile_applications",
    label: "Mobile Applications",
    shortDescription: "iOS/Android loyalty, multi-location ordering & repeat-engagement apps",
    professionSlug: "programming_tech",
    critics: ["website_ux_conversion", "automation_technical"],
    solvableProblemKeys: [
      "multi_location_loyalty_app_opportunity",
    ],
  },

  // ─── 2. Graphic Design ─────────────────────────────────────────────────────
  {
    id: "logo_design",
    label: "Logo Design",
    shortDescription: "Distinctive logos and scalable brand marks",
    professionSlug: "graphic_design",
    critics: ["brand_visual_identity"],
    solvableProblemKeys: [
      "weak_visual_brand_presence",
      "inconsistent_brand_identity",
    ],
  },
  {
    id: "brand_identity",
    label: "Brand Identity Systems",
    shortDescription: "Complete visual guidelines, typography, color & brand refresh",
    professionSlug: "graphic_design",
    critics: ["brand_visual_identity", "website_ux_conversion"],
    solvableProblemKeys: [
      "weak_visual_brand_presence",
      "inconsistent_brand_identity",
      "weak_template_website",
      "outdated_site_copyright",
    ],
  },
  {
    id: "packaging_design",
    label: "Packaging Design",
    shortDescription: "Retail, food, beverage & physical product packaging systems",
    professionSlug: "graphic_design",
    critics: ["brand_visual_identity"],
    solvableProblemKeys: [
      "retail_packaging_brand_opportunity",
      "weak_visual_brand_presence",
    ],
  },
  {
    id: "social_media_graphics",
    label: "Social Media Graphics",
    shortDescription: "Branded social templates, carousels & campaign visuals",
    professionSlug: "graphic_design",
    critics: ["brand_visual_identity", "social_presence_content"],
    solvableProblemKeys: [
      "dormant_social_presence",
      "missing_social_presence",
      "weak_visual_brand_presence",
    ],
  },
  {
    id: "marketing_materials",
    label: "Marketing & Print Materials",
    shortDescription: "Menus, brochures, signage, flyers & promotional collateral",
    professionSlug: "graphic_design",
    critics: ["brand_visual_identity"],
    solvableProblemKeys: [
      "weak_visual_brand_presence",
      "inconsistent_brand_identity",
      "retail_packaging_brand_opportunity",
    ],
  },
  {
    id: "ui_design",
    label: "UI / Web Design",
    shortDescription: "Conversion-focused interface design & website visual overhauls",
    professionSlug: "graphic_design",
    critics: ["website_ux_conversion", "brand_visual_identity"],
    solvableProblemKeys: [
      "weak_template_website",
      "missing_mobile_viewport",
      "outdated_site_copyright",
      "missing_primary_cta",
      "weak_visual_brand_presence",
    ],
  },

  // ─── 3. Digital Marketing ──────────────────────────────────────────────────
  {
    id: "seo",
    label: "Search Engine Optimization (SEO)",
    shortDescription: "On-page SEO, local search optimization & organic content growth",
    professionSlug: "digital_marketing",
    critics: ["seo_content"],
    solvableProblemKeys: [
      "missing_seo_title",
      "missing_meta_description",
      "weak_seo_metadata",
      "stale_or_missing_blog_content",
      "low_review_visibility_growth",
    ],
  },
  {
    id: "paid_advertising",
    label: "Paid Advertising (Meta / Google Ads)",
    shortDescription: "Paid acquisition funnels, retargeting pixels & ad campaigns",
    professionSlug: "digital_marketing",
    critics: ["data_analytics", "social_presence_content", "seo_content"],
    solvableProblemKeys: [
      "missing_ad_pixel_retargeting",
      "missing_analytics_tracking",
      "unmonetized_high_rating_demand",
    ],
  },
  {
    id: "social_media_marketing",
    label: "Social Media Marketing",
    shortDescription: "Account growth, content calendars & audience engagement",
    professionSlug: "digital_marketing",
    critics: ["social_presence_content"],
    solvableProblemKeys: [
      "missing_social_presence",
      "dormant_social_presence",
      "unmonetized_high_rating_demand",
    ],
  },
  {
    id: "email_marketing",
    label: "Email & Retention Marketing",
    shortDescription: "Lifecycle email flows, newsletters & repeat-customer campaigns",
    professionSlug: "digital_marketing",
    critics: ["seo_content", "automation_technical"],
    solvableProblemKeys: [
      "missing_email_retention_stack",
      "unmonetized_high_rating_demand",
    ],
  },
  {
    id: "content_strategy",
    label: "Content Strategy",
    shortDescription: "Editorial calendars, multi-channel content & brand storytelling",
    professionSlug: "digital_marketing",
    critics: ["seo_content", "social_presence_content", "writing_messaging"],
    solvableProblemKeys: [
      "stale_or_missing_blog_content",
      "dormant_social_presence",
      "weak_value_proposition_copy",
    ],
  },
  {
    id: "conversion_optimization",
    label: "Conversion Rate Optimization (CRO)",
    shortDescription: "Landing page optimization, CTA flows & funnel tracking",
    professionSlug: "digital_marketing",
    critics: ["website_ux_conversion", "data_analytics"],
    solvableProblemKeys: [
      "missing_primary_cta",
      "broken_cta_links",
      "missing_analytics_tracking",
      "missing_online_booking",
    ],
  },

  // ─── 4. Writing & Translation ──────────────────────────────────────────────
  {
    id: "website_copywriting",
    label: "Website Copywriting",
    shortDescription: "Clear headlines, landing page messaging & conversion copy",
    professionSlug: "writing_translation",
    critics: ["writing_messaging", "website_ux_conversion"],
    solvableProblemKeys: [
      "weak_value_proposition_copy",
      "missing_hero_headline",
      "missing_primary_cta",
    ],
  },
  {
    id: "seo_content_writing",
    label: "SEO & Blog Content Writing",
    shortDescription: "Search-optimized articles, local guides & evergreen content",
    professionSlug: "writing_translation",
    critics: ["seo_content", "writing_messaging"],
    solvableProblemKeys: [
      "stale_or_missing_blog_content",
      "missing_meta_description",
      "weak_seo_metadata",
    ],
  },
  {
    id: "email_copywriting",
    label: "Email & Sales Copywriting",
    shortDescription: "Campaign sequences, retention emails & offer messaging",
    professionSlug: "writing_translation",
    critics: ["writing_messaging", "seo_content"],
    solvableProblemKeys: [
      "missing_email_retention_stack",
      "weak_value_proposition_copy",
    ],
  },
  {
    id: "brand_messaging",
    label: "Brand Voice & Messaging",
    shortDescription: "Positioning statements, bios, press kits & brand story",
    professionSlug: "writing_translation",
    critics: ["writing_messaging", "brand_visual_identity"],
    solvableProblemKeys: [
      "weak_value_proposition_copy",
      "missing_hero_headline",
      "inconsistent_brand_identity",
    ],
  },
  {
    id: "translation_localization",
    label: "Translation & Localization",
    shortDescription: "Multilingual websites, menus & regional customer copy",
    professionSlug: "writing_translation",
    critics: ["writing_messaging"],
    solvableProblemKeys: [
      "multilingual_localization_opportunity",
    ],
  },

  // ─── 5. Video & Animation ──────────────────────────────────────────────────
  {
    id: "short_form_video",
    label: "Short-Form Social Video (Reels / TikTok)",
    shortDescription: "Scroll-stopping promotional reels & social video packages",
    professionSlug: "video_animation",
    critics: ["video_audio", "social_presence_content"],
    solvableProblemKeys: [
      "missing_promotional_video_strategy",
      "dormant_social_presence",
      "no_website_video_media",
    ],
  },
  {
    id: "promotional_brand_video",
    label: "Promotional & Brand Video",
    shortDescription: "Hero website videos, commercial spots & brand documentaries",
    professionSlug: "video_animation",
    critics: ["video_audio", "brand_visual_identity"],
    solvableProblemKeys: [
      "no_website_video_media",
      "missing_promotional_video_strategy",
    ],
  },
  {
    id: "video_editing",
    label: "Video Editing & Post-Production",
    shortDescription: "Consistent editing pipelines for active social & YouTube brands",
    professionSlug: "video_animation",
    critics: ["video_audio", "social_presence_content"],
    solvableProblemKeys: [
      "missing_promotional_video_strategy",
      "dormant_social_presence",
    ],
  },
  {
    id: "motion_graphics",
    label: "Motion Graphics & Animation",
    shortDescription: "Explainer animations, animated logos & digital menu boards",
    professionSlug: "video_animation",
    critics: ["video_audio", "brand_visual_identity"],
    solvableProblemKeys: [
      "no_website_video_media",
      "weak_visual_brand_presence",
    ],
  },

  // ─── 6. Music & Audio ──────────────────────────────────────────────────────
  {
    id: "audio_branding_jingles",
    label: "Audio Branding & Commercial Jingles",
    shortDescription: "Sonic logos, ad music & custom hospitality ambiance",
    professionSlug: "music_audio",
    critics: ["video_audio", "brand_visual_identity"],
    solvableProblemKeys: [
      "audio_branding_opportunity",
      "missing_promotional_video_strategy",
    ],
  },
  {
    id: "podcast_audio_production",
    label: "Podcast & Voiceover Production",
    shortDescription: "Commercial voiceovers, podcast editing & audio mastering",
    professionSlug: "music_audio",
    critics: ["video_audio"],
    solvableProblemKeys: [
      "audio_branding_opportunity",
      "no_website_video_media",
    ],
  },
  {
    id: "sound_design_mixing",
    label: "Sound Design & Video Audio Mixing",
    shortDescription: "Professional audio post-production for ads & social video",
    professionSlug: "music_audio",
    critics: ["video_audio"],
    solvableProblemKeys: [
      "audio_branding_opportunity",
      "missing_promotional_video_strategy",
    ],
  },

  // ─── 7. Data ───────────────────────────────────────────────────────────────
  {
    id: "analytics_tracking_setup",
    label: "Web Analytics & Conversion Tracking",
    shortDescription: "GA4, event tracking, attribution & conversion funnels",
    professionSlug: "data",
    critics: ["data_analytics"],
    solvableProblemKeys: [
      "missing_analytics_tracking",
      "missing_ad_pixel_retargeting",
    ],
  },
  {
    id: "bi_dashboards",
    label: "BI Dashboards & Reporting",
    shortDescription: "Executive KPI dashboards, multi-location sales & ops reporting",
    professionSlug: "data",
    critics: ["data_analytics", "business_operations"],
    solvableProblemKeys: [
      "multi_location_ops_complexity",
      "missing_analytics_tracking",
      "manual_reporting_opportunity",
    ],
  },
  {
    id: "data_pipelines_automation",
    label: "Data Pipelines & ETL Automation",
    shortDescription: "Automated data syncing across POS, CRM, ads & spreadsheets",
    professionSlug: "data",
    critics: ["data_analytics", "automation_technical"],
    solvableProblemKeys: [
      "disconnected_crm_marketing",
      "multi_location_ops_complexity",
      "manual_reporting_opportunity",
    ],
  },

  // ─── 8. Business ───────────────────────────────────────────────────────────
  {
    id: "operations_consulting",
    label: "Operations & Process Optimization",
    shortDescription: "Streamlining multi-location workflows, SOPs & booking ops",
    professionSlug: "business",
    critics: ["business_operations"],
    solvableProblemKeys: [
      "multi_location_ops_complexity",
      "manual_booking_workflow",
      "hiring_growth_ops_strain",
    ],
  },
  {
    id: "crm_sales_systems",
    label: "CRM & Lead Management Systems",
    shortDescription: "Structured inquiry pipelines, follow-up automation & CRM setup",
    professionSlug: "business",
    critics: ["business_operations", "automation_technical"],
    solvableProblemKeys: [
      "manual_lead_intake",
      "disconnected_crm_marketing",
      "missing_live_chat_automation",
    ],
  },
  {
    id: "growth_expansion_strategy",
    label: "Growth & Expansion Strategy",
    shortDescription: "Scaling operations for expanding or hiring businesses",
    professionSlug: "business",
    critics: ["business_operations"],
    solvableProblemKeys: [
      "hiring_growth_ops_strain",
      "multi_location_ops_complexity",
      "unmonetized_high_rating_demand",
    ],
  },

  // ─── 9. Personal Growth & Hobbies ──────────────────────────────────────────
  {
    id: "team_coaching_workshops",
    label: "Team Coaching & Customer Experience Workshops",
    shortDescription: "Staff communication, hospitality & review-response training",
    professionSlug: "personal_growth_hobbies",
    critics: ["business_operations"],
    solvableProblemKeys: [
      "unanswered_customer_reviews",
      "hiring_growth_ops_strain",
    ],
  },
  {
    id: "wellness_corporate_programs",
    label: "Corporate Wellness & Community Events",
    shortDescription: "On-site team wellness, workshops & community programming",
    professionSlug: "personal_growth_hobbies",
    critics: ["business_operations"],
    solvableProblemKeys: [
      "hiring_growth_ops_strain",
      "multi_location_ops_complexity",
    ],
  },

  // ─── 10. Photography ───────────────────────────────────────────────────────
  {
    id: "commercial_food_product_photo",
    label: "Commercial Food & Product Photography",
    shortDescription: "High-resolution menu, product & storefront photography",
    professionSlug: "photography",
    critics: ["photography_visual_media"],
    solvableProblemKeys: [
      "missing_maps_photos",
      "low_website_visual_imagery",
      "weak_visual_brand_presence",
    ],
  },
  {
    id: "brand_lifestyle_photography",
    label: "Brand & Lifestyle Photography",
    shortDescription: "Team portraits, atmosphere & authentic brand storytelling shoots",
    professionSlug: "photography",
    critics: ["photography_visual_media", "social_presence_content"],
    solvableProblemKeys: [
      "low_website_visual_imagery",
      "missing_maps_photos",
      "dormant_social_presence",
    ],
  },
  {
    id: "event_real_estate_photo",
    label: "Interior, Venue & Event Photography",
    shortDescription: "Architectural, hospitality interior & event coverage",
    professionSlug: "photography",
    critics: ["photography_visual_media"],
    solvableProblemKeys: [
      "missing_maps_photos",
      "low_website_visual_imagery",
    ],
  },

  // ─── 11. Finance ───────────────────────────────────────────────────────────
  {
    id: "bookkeeping_accounting_systems",
    label: "Bookkeeping & Financial Process Automation",
    shortDescription: "Clean books, multi-location reconciliation & cloud accounting",
    professionSlug: "finance",
    critics: ["finance_business_process", "business_operations"],
    solvableProblemKeys: [
      "multi_location_financial_consolidation",
      "hiring_growth_ops_strain",
      "manual_reporting_opportunity",
    ],
  },
  {
    id: "fractional_cfo_advisory",
    label: "Fractional CFO & Cash-Flow Advisory",
    shortDescription: "Expansion modeling, margin analysis & unit economics",
    professionSlug: "finance",
    critics: ["finance_business_process"],
    solvableProblemKeys: [
      "multi_location_financial_consolidation",
      "hiring_growth_ops_strain",
    ],
  },
  {
    id: "tax_compliance_advisory",
    label: "Tax Planning & Compliance",
    shortDescription: "Proactive tax strategy & entity optimization for growing SMBs",
    professionSlug: "finance",
    critics: ["finance_business_process"],
    solvableProblemKeys: [
      "multi_location_financial_consolidation",
      "hiring_growth_ops_strain",
    ],
  },

  // ─── 12. End-to-End Project ────────────────────────────────────────────────
  {
    id: "full_digital_transformation",
    label: "Full Brand + Web + Growth Launch",
    shortDescription: "End-to-end website, brand identity, booking & marketing setup",
    professionSlug: "end_to_end_project",
    critics: [
      "website_ux_conversion",
      "brand_visual_identity",
      "seo_content",
      "social_presence_content",
      "automation_technical",
    ],
    solvableProblemKeys: [
      "no_website",
      "weak_template_website",
      "invalid_ssl",
      "slow_website_load",
      "missing_mobile_viewport",
      "broken_cta_links",
      "missing_primary_cta",
      "missing_online_booking",
      "missing_online_ordering",
      "multi_location_ordering_portal",
      "multi_location_booking_portal",
      "weak_visual_brand_presence",
      "missing_seo_title",
      "missing_meta_description",
      "missing_social_presence",
      "missing_analytics_tracking",
    ],
  },
  {
    id: "hospitality_growth_package",
    label: "Local Business Conversion & Presence System",
    shortDescription: "Website + local SEO + photography/social + booking funnel",
    professionSlug: "end_to_end_project",
    critics: [
      "website_ux_conversion",
      "seo_content",
      "photography_visual_media",
      "social_presence_content",
    ],
    solvableProblemKeys: [
      "no_website",
      "weak_template_website",
      "missing_online_booking",
      "missing_online_ordering",
      "multi_location_ordering_portal",
      "multi_location_booking_portal",
      "missing_seo_title",
      "missing_meta_description",
      "missing_maps_photos",
      "low_website_visual_imagery",
      "dormant_social_presence",
    ],
  },
];

const SERVICE_BY_ID = new Map<string, FreelancerServiceDefinition>(
  FREELANCER_SERVICE_CATALOG.map((s) => [s.id, s]),
);

export function getServiceById(id: string): FreelancerServiceDefinition | undefined {
  return SERVICE_BY_ID.get(id);
}

export function getServicesForProfession(slug: ProfessionSlug): FreelancerServiceDefinition[] {
  return FREELANCER_SERVICE_CATALOG.filter((s) => s.professionSlug === slug);
}

export function getDefaultServicesForProfession(slug: ProfessionSlug): string[] {
  return getServicesForProfession(slug)
    .slice(0, 3)
    .map((s) => s.id);
}

/**
 * Pure deterministic 64-bit hex hash (double FNV-1a 32-bit -> 16 hex chars)
 * that runs identically in Node and Browser without requiring `node:crypto`.
 */
export function stableShortHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const p2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${p1}${p2}`;
}

/**
 * Computes a deterministic hash representing the freelancer's active service
 * configuration. Changing focus area, services, specializations, or custom
 * description produces a new hash, automatically distinguishing old vs new
 * assessments without mutating historical lead records.
 */
export function computeServiceProfileHash(input: {
  professionSlug: ProfessionSlug;
  services: string[];
  specializations?: string[];
  customDescription?: string | null;
}): string {
  const canonicalServices = [...new Set(input.services.map((s) => s.trim().toLowerCase()).filter(Boolean))].sort();
  const canonicalSpecs = [...new Set((input.specializations ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))].sort();
  const canonicalDesc = (input.customDescription ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  const payload = JSON.stringify({
    v: 1,
    p: input.professionSlug,
    s: canonicalServices,
    sp: canonicalSpecs,
    d: canonicalDesc,
  });
  return `sp_${stableShortHash(payload)}`;
}

export function buildFreelancerServiceProfile(input: {
  professionSlug: ProfessionSlug;
  services?: string[] | null;
  specializations?: string[] | null;
  customDescription?: string | null;
  profileVersion?: number;
}): FreelancerServiceProfile {
  const validServices = (input.services ?? [])
    .map((s) => s.trim())
    .filter((id) => SERVICE_BY_ID.has(id));
  const services =
    validServices.length > 0
      ? [...new Set(validServices)]
      : getDefaultServicesForProfession(input.professionSlug);
  const specializations = [
    ...new Set((input.specializations ?? []).map((s) => s.trim()).filter(Boolean)),
  ].slice(0, 10);
  const customDescription =
    typeof input.customDescription === "string" && input.customDescription.trim().length > 0
      ? input.customDescription.trim().slice(0, 500)
      : null;

  const serviceProfileHash = computeServiceProfileHash({
    professionSlug: input.professionSlug,
    services,
    specializations,
    customDescription,
  });

  return {
    professionSlug: input.professionSlug,
    services,
    specializations,
    customDescription,
    profileVersion: Math.max(1, input.profileVersion ?? 1),
    serviceProfileHash,
  };
}

/**
 * Parses a FreelancerServiceProfile from `profiles.settings` JSONB (or a
 * dedicated `user_service_profiles` row) with clean backwards compatibility
 * for legacy profiles that only set `settings.focusArea`.
 */
export function parseFreelancerServiceProfile(
  settings: Record<string, unknown> | null | undefined,
  fallbackSlug?: string | null,
): FreelancerServiceProfile | null {
  const s = settings ?? {};
  const rawSlug =
    (typeof s.professionSlug === "string" && isProfessionSlug(s.professionSlug) ? s.professionSlug : null) ??
    (typeof s.focusArea === "string" ? professionSlugForLabel(s.focusArea) : null) ??
    (fallbackSlug && isProfessionSlug(fallbackSlug) ? fallbackSlug : null);

  if (!rawSlug) return null;

  let services: string[] = [];
  if (Array.isArray(s.freelancerServices)) {
    services = s.freelancerServices.filter((x): x is string => typeof x === "string");
  } else if (typeof s.freelancerServices === "string" && s.freelancerServices.trim()) {
    try {
      const parsed = JSON.parse(s.freelancerServices);
      if (Array.isArray(parsed)) {
        services = parsed.filter((x): x is string => typeof x === "string");
      } else {
        services = s.freelancerServices.split(",").map((x) => x.trim()).filter(Boolean);
      }
    } catch {
      services = s.freelancerServices.split(",").map((x) => x.trim()).filter(Boolean);
    }
  }

  let specializations: string[] = [];
  if (Array.isArray(s.serviceSpecializations)) {
    specializations = s.serviceSpecializations.filter((x): x is string => typeof x === "string");
  } else if (typeof s.serviceSpecializations === "string" && s.serviceSpecializations.trim()) {
    specializations = s.serviceSpecializations.split(",").map((x) => x.trim()).filter(Boolean);
  }

  const customDescription =
    typeof s.customServiceDescription === "string" ? s.customServiceDescription : null;
  const profileVersion =
    typeof s.serviceProfileVersion === "number"
      ? s.serviceProfileVersion
      : typeof s.serviceProfileVersion === "string" && Number.isFinite(Number(s.serviceProfileVersion))
        ? Number(s.serviceProfileVersion)
        : 1;

  return buildFreelancerServiceProfile({
    professionSlug: rawSlug,
    services,
    specializations,
    customDescription,
    profileVersion,
  });
}

/**
 * Serializes a FreelancerServiceProfile into flat string keys compatible with
 * `profiles.settings` (`SettingsMap = Record<string, string>`).
 */
export function serializeServiceProfileToSettings(
  profile: FreelancerServiceProfile,
  focusAreaLabel: string,
): Record<string, string> {
  return {
    focusArea: focusAreaLabel,
    professionSlug: profile.professionSlug,
    freelancerServices: JSON.stringify(profile.services),
    serviceSpecializations: profile.specializations.join(", "),
    customServiceDescription: profile.customDescription ?? "",
    serviceProfileVersion: String(profile.profileVersion),
    serviceProfileHash: profile.serviceProfileHash,
  };
}

/**
 * SINGLE CANONICAL PROFILE RESOLUTION RULE:
 * Resolves whose freelancer service profile governs opportunity assessment.
 *
 * Precedence:
 *   1. Workspace owner's structured service profile (authoritative for the workspace).
 *   2. Acting team member's profile (only if workspace owner has not configured one).
 *   3. Legacy lead profession snapshot (only when neither owner nor actor has a profile).
 *
 * Historical lead assessments retain their own `service_profile_hash` and are
 * never silently overwritten when a profile changes; mismatching hashes surface
 * clearly as stale/re-auditable.
 */
export function resolveEffectiveServiceProfile(input: {
  workspaceOwnerProfile?: FreelancerServiceProfile | null;
  actorProfile?: FreelancerServiceProfile | null;
  leadProfessionSlug?: string | null;
}): FreelancerServiceProfile | null {
  if (input.workspaceOwnerProfile) return input.workspaceOwnerProfile;
  if (input.actorProfile) return input.actorProfile;
  if (input.leadProfessionSlug && isProfessionSlug(input.leadProfessionSlug)) {
    return buildFreelancerServiceProfile({ professionSlug: input.leadProfessionSlug });
  }
  return null;
}

/**
 * A. Freelancer Profile Interpreter
 *
 * Reads the freelancer's focus area and ACTUAL declared services and
 * determines:
 *   - Which specialist critics are relevant to run.
 *   - Which canonical problem keys this freelancer can actually solve.
 *
 * Never assumes every freelancer in a category offers identical services.
 */
export function interpretFreelancerProfile(
  profile: FreelancerServiceProfile,
): InterpretedFreelancerProfile {
  const activeServices: FreelancerServiceDefinition[] = [];
  const criticSet = new Set<CriticDomain>();
  const solvableProblemMap: Record<string, string[]> = {};

  for (const serviceId of profile.services) {
    const def = SERVICE_BY_ID.get(serviceId);
    if (!def) continue;
    activeServices.push(def);
    for (const critic of def.critics) {
      criticSet.add(critic);
    }
    for (const problemKey of def.solvableProblemKeys) {
      if (!solvableProblemMap[problemKey]) {
        solvableProblemMap[problemKey] = [];
      }
      if (!solvableProblemMap[problemKey].includes(def.id)) {
        solvableProblemMap[problemKey].push(def.id);
      }
    }
  }

  return {
    profile,
    activeCritics: Array.from(criticSet),
    activeServices,
    solvableProblemMap,
  };
}

export function getAllProfessionSlugsWithCatalogCoverage(): ProfessionSlug[] {
  return [...PROFESSION_SLUGS];
}
