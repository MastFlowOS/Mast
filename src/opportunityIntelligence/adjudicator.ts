/**
 * src/opportunityIntelligence/adjudicator.ts
 *
 * Phase 7 — Deterministic Adjudication Layer.
 *
 * Responsibilities:
 *   1. Validate every evidenceRef exists in EvidenceBundle.byId (rejects hallucinated claims).
 *   2. Reject out-of-scope findings via Service Fit Evaluator.
 *   3. Deduplicate overlapping findings across critics using canonical problemKey.
 *   4. Detect and record contradictions between critics (downgrading confidence).
 *   5. Enforce honest insufficient_evidence vs no_opportunity verdicts.
 */

import { evaluateNicheRelevance } from "../lib/nicheRelevance.js";
import { evaluateServiceFit } from "./serviceFit.js";
import type {
  AdjudicationResult,
  CriticContradiction,
  CriticFinding,
  CriticResult,
  EvidenceBundle,
  InterpretedFreelancerProfile,
  RejectedFinding,
} from "./types.js";

/**
 * Maps distinct critic-specific problem keys that represent the EXACT SAME
 * underlying business problem into a single canonical problem family so
 * cross-critic overlap (e.g. `missing_online_booking` from Website UX and
 * `manual_booking_workflow` from Automation) can never double-count or
 * artificially inflate the opportunity score.
 */
const CANONICAL_PROBLEM_FAMILY: Record<string, string> = {
  missing_online_booking: "online_booking_absence",
  multi_location_booking_portal: "online_booking_absence",
  manual_booking_workflow: "online_booking_absence",
  missing_online_ordering: "online_ordering_absence",
  multi_location_ordering_portal: "online_ordering_absence",
  missing_ecommerce_storefront: "online_ordering_absence",
};

function canonicalProblemFamily(problemKey: string): string {
  return CANONICAL_PROBLEM_FAMILY[problemKey] ?? problemKey;
}

function computeEvidenceCoverage(evidence: EvidenceBundle): number {
  let observedSignals = 0;
  const totalSlots = 4;
  // Slot 1: Google Maps profile/reviews
  if (evidence.byId.ev_maps_profile || evidence.byId.ev_maps_reviews) observedSignals += 1;
  // Slot 2: Website definitively observed (either reachable or confirmed absent on Maps)
  if (evidence.websiteAccess === "reachable" || evidence.websiteAccess === "missing") observedSignals += 1;
  // Slot 3: SEO or tech stack or HTML structure observed
  if (evidence.byId.ev_seo_metadata || evidence.byId.ev_tech_stack || evidence.byId.ev_website_structure) {
    observedSignals += 1;
  }
  // Slot 4: Contacts or Social observed (non-blocked)
  if (evidence.byId.ev_contacts || evidence.instagramAccess === "reachable" || evidence.byId.ev_social_absent) {
    observedSignals += 1;
  }
  return Number((observedSignals / totalSlots).toFixed(2));
}

export function adjudicateFindings(
  criticResults: CriticResult[],
  evidence: EvidenceBundle,
  interpreted: InterpretedFreelancerProfile,
): AdjudicationResult {
  const rejectedFindings: RejectedFinding[] = [];
  const evidenceCoverage = computeEvidenceCoverage(evidence);

  // Disqualified businesses or niche mismatches always yield no_opportunity
  const nicheMismatch =
    evidence.facts.niche && evidence.facts.category
      ? evaluateNicheRelevance(evidence.facts.niche, evidence.facts.category, evidence.facts.name)
      : null;

  if (evidence.facts.isDisqualified || nicheMismatch?.status === "mismatch") {
    const rejectReason = evidence.facts.isDisqualified ? "business_disqualified" : "niche_mismatch";
    for (const cr of criticResults) {
      for (const f of cr.findings) {
        rejectedFindings.push({ finding: f, reason: rejectReason });
      }
    }
    return {
      verdict: "no_opportunity",
      acceptedFindings: [],
      rejectedFindings,
      deduplicatedCount: 0,
      contradictions: [],
      evidenceCoverage,
      reason: evidence.facts.isDisqualified
        ? "Business is disqualified (e.g. major chain or excluded category)."
        : `Business category "${evidence.facts.category}" does not match discovery niche "${evidence.facts.niche}" (${nicheMismatch?.reason ?? "mismatch"}).`,
    };
  }

  // Step 1: Validate every evidence reference (hallucination gate)
  const evidenceBacked: CriticFinding[] = [];
  for (const cr of criticResults) {
    for (const f of cr.findings) {
      const validRefs = Array.isArray(f.evidenceRefs)
        ? f.evidenceRefs.filter((ref) => typeof ref === "string" && Boolean(evidence.byId[ref]))
        : [];
      if (validRefs.length === 0 || validRefs.length !== f.evidenceRefs.length) {
        rejectedFindings.push({
          finding: f,
          reason: "missing_or_invalid_evidence_ref",
        });
        continue;
      }
      evidenceBacked.push({ ...f, evidenceRefs: validRefs });
    }
  }

  // Step 2: Validate Service Fit (reject out-of-scope findings)
  const fit = evaluateServiceFit(evidenceBacked, interpreted);
  rejectedFindings.push(...fit.outOfScope);

  // Step 3: Deduplicate across critics by canonical underlying problem family
  // (not merely identical problemKey strings or critic names) and detect conflicts.
  const byCanonicalFamily = new Map<string, CriticFinding[]>();
  for (const f of fit.inScope) {
    const familyKey = canonicalProblemFamily(f.problemKey);
    const group = byCanonicalFamily.get(familyKey) ?? [];
    group.push(f);
    byCanonicalFamily.set(familyKey, group);
  }

  const contradictions: CriticContradiction[] = [];
  const acceptedFindings: CriticFinding[] = [];
  let deduplicatedCount = 0;

  for (const [familyKey, group] of byCanonicalFamily) {
    if (group.length === 1) {
      acceptedFindings.push(group[0]);
      continue;
    }

    // Multiple critics flagged the same underlying problem -> deduplicate so
    // it NEVER inflates the final score.
    deduplicatedCount += group.length - 1;

    // Check if critics disagree sharply on severity or status for the SAME
    // problemKey (cross-key observed/inferred pairs like missing_online_booking
    // + manual_booking_workflow are complementary duplicates, not contradictions).
    const sameKeyOnly = new Set(group.map((g) => g.problemKey)).size === 1;
    const severities = group.map((g) => g.severity);
    const maxSev = Math.max(...severities);
    const minSev = Math.min(...severities);
    const statuses = new Set(group.map((g) => g.status));
    const hasConflict = maxSev - minSev >= 0.45 || (sameKeyOnly && statuses.size > 1);

    if (hasConflict) {
      contradictions.push({
        problemKey: familyKey,
        critics: [...new Set(group.map((g) => g.criticDomain))],
        description: `Critics disagreed on severity/status for ${familyKey} (range ${minSev.toFixed(2)}–${maxSev.toFixed(2)}).`,
      });
    }

    // Pick winner: prefer "observed" over "inferred", then highest confidence * severity
    const sorted = [...group].sort((a, b) => {
      if (a.status !== b.status) return a.status === "observed" ? -1 : 1;
      return b.confidence * b.severity - a.confidence * a.severity;
    });

    const mergedRefs = [...new Set(group.flatMap((g) => g.evidenceRefs))];
    const mergedServices = [...new Set(group.flatMap((g) => g.matchedServices))];
    const winner = sorted[0];
    acceptedFindings.push({
      ...winner,
      evidenceRefs: mergedRefs,
      matchedServices: mergedServices,
      // Downgrade confidence slightly if critics contradicted each other
      confidence: hasConflict ? Number(Math.max(0.25, winner.confidence - 0.15).toFixed(2)) : winner.confidence,
    });
  }

  // Step 4: Determine final verdict
  const allCriticsInsufficient =
    criticResults.length > 0 &&
    criticResults.every((cr) => cr.outcome === "insufficient_evidence");
  const websiteUninspectable =
    evidence.websiteAccess === "blocked" ||
    evidence.websiteAccess === "unreachable" ||
    evidence.websiteAccess === "unverifiable";
  const anyCriticInsufficient = criticResults.some(
    (cr) => cr.outcome === "insufficient_evidence",
  );

  if (acceptedFindings.length === 0) {
    // If critics lacked observable evidence (e.g. website blocked/unreachable/
    // unverifiable while website-dependent critics could not inspect HTML),
    // return insufficient_evidence — NEVER a fake score or misleading 0/no_opportunity.
    if (
      allCriticsInsufficient ||
      (websiteUninspectable && anyCriticInsufficient) ||
      (evidenceCoverage < 0.5 && evidence.websiteAccess !== "reachable" && evidence.websiteAccess !== "missing")
    ) {
      return {
        verdict: "insufficient_evidence",
        acceptedFindings: [],
        rejectedFindings,
        deduplicatedCount,
        contradictions,
        evidenceCoverage,
        reason: `Insufficient verified public evidence to evaluate opportunities (website=${evidence.websiteAccess}, instagram=${evidence.instagramAccess}).`,
      };
    }

    return {
      verdict: "no_opportunity",
      acceptedFindings: [],
      rejectedFindings,
      deduplicatedCount,
      contradictions,
      evidenceCoverage,
      reason:
        fit.outOfScope.length > 0
          ? "Observed signals fell outside your declared freelancer services."
          : "No verified deficiencies, growth gaps, or operational opportunities found matching your services.",
    };
  }

  return {
    verdict: "scored",
    acceptedFindings,
    rejectedFindings,
    deduplicatedCount,
    contradictions,
    evidenceCoverage,
    reason: `Adjudicated ${acceptedFindings.length} evidence-backed opportunity finding(s).`,
  };
}
