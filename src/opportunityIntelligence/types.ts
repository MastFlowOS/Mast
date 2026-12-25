/**
 * src/opportunityIntelligence/types.ts
 *
 * Canonical domain contracts for MAST's Opportunity Intelligence Engine
 * (Council of Critics). Pure TypeScript types — zero runtime dependencies.
 */

import type { ProfessionSlug } from "../lib/professions.js";
import type { BusinessModelClassification } from "./businessModel.js";

export const OPPORTUNITY_RUBRIC_VERSION = "council_rubric_v1" as const;
export const OPPORTUNITY_AUDIT_VERSION = "council_engine_v1" as const;

/**
 * The three independent opportunity categories.
 */
export type OpportunityType =
  | "visible_deficiency"
  | "growth_opportunity"
  | "operational_opportunity";

/**
 * Every finding explicitly distinguishes direct observations from inferences.
 * The system must never present an inference as a verified fact.
 */
export type FindingStatus = "observed" | "inferred";

export type AuditVerdict =
  | "scored"
  | "no_opportunity"
  | "insufficient_evidence"
  | "failed";

export type AuditLifecycleStatus =
  | "pending"
  | "analyzing"
  | AuditVerdict;

export type ScoreSource = "baseline_v2" | "council_v1";

/**
 * The 11 modular specialist critic domains.
 * Critics are selected dynamically from the freelancer's declared services —
 * never a fixed council for every freelancer.
 */
export type CriticDomain =
  | "website_ux_conversion"
  | "seo_content"
  | "brand_visual_identity"
  | "social_presence_content"
  | "automation_technical"
  | "data_analytics"
  | "business_operations"
  | "photography_visual_media"
  | "video_audio"
  | "finance_business_process"
  | "writing_messaging";

export type EvidenceReliability = "high" | "medium" | "low";

export interface EvidenceItem {
  /** Deterministic evidence identifier (referenced by CriticFinding.evidenceRefs). */
  id: string;
  /** Originating collector/source (e.g. "google_maps", "website_http", "website_worker", "instagram_worker", "contact_worker"). */
  source: string;
  collectedAt: string;
  reliability: EvidenceReliability;
  businessId: string;
  category:
    | "business_profile"
    | "website"
    | "seo"
    | "tech_stack"
    | "social"
    | "contacts"
    | "reviews"
    | "growth"
    | "visual_audit";
  summary: string;
  data: Record<string, unknown>;
}

export type ChannelAccessState =
  | "reachable"
  | "unreachable"
  | "blocked"
  | "unverifiable"
  | "missing"
  | "unknown";

export interface EvidenceBundle {
  businessId: string;
  collectedAt: string;
  /** Deterministic SHA-256 hash over normalized business evidence (cache key). */
  evidenceHash: string;
  websiteAccess: ChannelAccessState;
  instagramAccess: ChannelAccessState;
  items: EvidenceItem[];
  byId: Record<string, EvidenceItem>;
  /** Normalized structured facts for deterministic critics (never fabricated). */
  facts: {
    name: string;
    category: string | null;
    niche: string | null;
    address: string | null;
    website: string | null;
    websiteIsWeak: boolean | null;
    sslValid: boolean | null;
    loadTimeMs: number | null;
    hasMobileViewport: boolean | null;
    brokenCtaCount: number | null;
    brokenCtas: string[];
    ctaLabels: string[];
    heroHeadline: string | null;
    hasVideoOrMedia: boolean | null;
    imageCount: number | null;
    copyrightYear: number | null;
    seoHasTitle: boolean | null;
    seoHasMetaDescription: boolean | null;
    seoTitleLength: number | null;
    seoMetaDescriptionLength: number | null;
    hasBlog: boolean | null;
    blogLastPostDays: number | null;
    techCms: string | null;
    techEcommerce: string | null;
    techChat: boolean | null;
    techBooking: boolean | null;
    techAnalytics: boolean | null;
    techAdPixels: boolean | null;
    techEmailMarketing: boolean | null;
    techStackObserved: boolean;
    reviewsRating: number | null;
    reviewsCount: number | null;
    hasPhotos: boolean | null;
    ownerRespondsToReviews: boolean | null;
    priceRange: string | null;
    multiLocation: boolean | null;
    hiring: boolean | null;
    newLocation: boolean | null;
    instagram: string | null;
    instagramFollowers: number | null;
    instagramBio: string | null;
    instagramLastPostDays: number | null;
    facebook: string | null;
    linkedin: string | null;
    email: string | null;
    phone: string | null;
    contactFormUrl: string | null;
    hasContactForm?: boolean | null;
    hasContactLink?: boolean | null;
    hasOrderingCapability?: boolean | null;
    websiteInspectable?: boolean;
    evidenceSourceUrl?: string | null;
    usedRootDomainFallback?: boolean;
    detectedLocationCount?: number | null;
    meaningfulCtaCount?: number;
    websiteOwnershipStatus?: "verified" | "third_party_directory" | "unverified";
    emailOwnershipStatus?: "matched" | "public_provider" | "third_party_mismatch" | "invalid" | "missing";
    contactOwnershipIssues?: string[];
    businessModel?: BusinessModelClassification;
    ownerName: string | null;
    isDisqualified: boolean;
    visualAuditBullets: string[];
    visualAuditSummary: string | null;
  };
}

export interface FreelancerServiceDefinition {
  id: string;
  label: string;
  shortDescription: string;
  professionSlug: ProfessionSlug;
  /** Specialist critics activated when the freelancer declares this service. */
  critics: CriticDomain[];
  /** Canonical problem keys that this concrete service actually solves. */
  solvableProblemKeys: string[];
}

export interface FreelancerServiceProfile {
  /** Primary focus area (1 of 12 canonical profession slugs). */
  professionSlug: ProfessionSlug;
  /** Concrete service IDs declared by this freelancer (must belong to catalog). */
  services: string[];
  /** Optional specializations (e.g. "Shopify", "Restaurants", "B2B SaaS"). */
  specializations: string[];
  /** Optional short custom service description (context only — never dictates numeric scores). */
  customDescription: string | null;
  profileVersion: number;
  /** Deterministic hash over canonical profile fields for cache & staleness tracking. */
  serviceProfileHash: string;
}

export interface InterpretedFreelancerProfile {
  profile: FreelancerServiceProfile;
  activeCritics: CriticDomain[];
  activeServices: FreelancerServiceDefinition[];
  /** Map from canonical problemKey -> list of declared service IDs that solve it. */
  solvableProblemMap: Record<string, string[]>;
}

export interface CriticFinding {
  id: string;
  criticDomain: CriticDomain;
  opportunityType: OpportunityType;
  /** Canonical problem identifier used for cross-critic deduplication & service fit. */
  problemKey: string;
  claim: string;
  /** Must contain >= 1 valid EvidenceItem.id present in EvidenceBundle.byId. */
  evidenceRefs: string[];
  status: FindingStatus;
  /** 0..1 problem severity. */
  severity: number;
  /** 0..1 evidence-grounded confidence. */
  confidence: number;
  /** 0..1 estimated commercial/operational impact. */
  businessImpact: number;
  /** Populated/validated by Service Fit Evaluator. */
  matchedServices: string[];
  recommendedSolution: string;
}

export interface CriticResult {
  criticDomain: CriticDomain;
  outcome: "findings" | "no_opportunity" | "insufficient_evidence";
  findings: CriticFinding[];
  notes?: string;
}

export interface RejectedFinding {
  finding: CriticFinding;
  reason:
    | "missing_or_invalid_evidence_ref"
    | "out_of_scope_for_freelancer_services"
    | "duplicate_problem_key"
    | "business_disqualified"
    | "niche_mismatch";
}

export interface CriticContradiction {
  problemKey: string;
  critics: CriticDomain[];
  description: string;
}

export interface AdjudicationResult {
  verdict: AuditVerdict;
  acceptedFindings: CriticFinding[];
  rejectedFindings: RejectedFinding[];
  deduplicatedCount: number;
  contradictions: CriticContradiction[];
  /** Fraction 0..1 of expected evidence channels that were actually observable. */
  evidenceCoverage: number;
  reason: string;
}

export interface RubricScoreBreakdown {
  /** 0..30 */
  identifiedNeed: number;
  /** 0..25 */
  serviceFit: number;
  /** 0..20 */
  businessImpact: number;
  /** 0..15 */
  evidenceConfidence: number;
  /** 0..10 */
  actionability: number;
}

export interface OpportunityTypeBreakdown {
  visible_deficiency: number;
  growth_opportunity: number;
  operational_opportunity: number;
}

export interface OpportunityAuditResult {
  auditStatus: AuditVerdict;
  scoreSource: "council_v1";
  /** 0..100 when scored/no_opportunity; NULL when insufficient_evidence or failed. */
  opportunityScore: number | null;
  scoreBreakdown: RubricScoreBreakdown | null;
  opportunityTypeBreakdown: OpportunityTypeBreakdown;
  opportunityReason: string;
  recommendedServices: string[];
  /** 0..1 overall verdict confidence. */
  confidence: number;
  rubricVersion: string;
  auditVersion: string;
  serviceProfileHash: string;
  evidenceHash: string;
  findings: CriticFinding[];
  rejectedFindings: RejectedFinding[];
  contradictions: CriticContradiction[];
  criticsRun: CriticDomain[];
  failureReason: string | null;
  auditedAt: string;
}
