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

  // Disqualified businesses always yield no_opportunity
  if (evidence.facts.isDisqualified) {
    for (const cr of criticResults) {
      for (const f of cr.findings) {
        rejectedFindings.push({ finding: f, reason: "business_disqualified" });
      }
    }
    return {
      verdict: "no_opportunity",
      acceptedFindings: [],
      rejectedFindings,
      deduplicatedCount: 0,
      contradictions: [],
      evidenceCoverage,
      reason: "Business is disqualified (e.g. major chain or excluded category).",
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

  // Step 3: Detect contradictions across critics on the same problemKey
  const byProblemKey = new Map<string, CriticFinding[]>();
  for (const f of fit.inScope) {
    const group = byProblemKey.get(f.problemKey) ?? [];
    group.push(f);
    byProblemKey.set(f.problemKey, group);
  }

  const contradictions: CriticContradiction[] = [];
  const acceptedFindings: CriticFinding[] = [];
  let deduplicatedCount = 0;

  for (const [problemKey, group] of byProblemKey) {
    if (group.length === 1) {
      acceptedFindings.push(group[0]);
      continue;
    }

    // Multiple critics flagged the same canonical problemKey -> deduplicate so
    // it NEVER inflates the final score.
    deduplicatedCount += group.length - 1;

    // Check if critics disagree sharply on severity or status (contradiction)
    const severities = group.map((g) => g.severity);
    const maxSev = Math.max(...severities);
    const minSev = Math.min(...severities);
    const statuses = new Set(group.map((g) => g.status));
    const hasConflict = maxSev - minSev >= 0.45 || statuses.size > 1;

    if (hasConflict) {
      contradictions.push({
        problemKey,
        critics: [...new Set(group.map((g) => g.criticDomain))],
        description: `Critics disagreed on severity/status for ${problemKey} (range ${minSev.toFixed(2)}–${maxSev.toFixed(2)}).`,
      });
    }

    // Pick winner: prefer "observed" over "inferred", then highest confidence * severity
    const sorted = [...group].sort((a, b) => {
      if (a.status !== b.status) return a.status === "observed" ? -1 : 1;
      return b.confidence * b.severity - a.confidence * a.severity;
    });

    const mergedRefs = [...new Set(group.flatMap((g) => g.evidenceRefs))];
    const winner = sorted[0];
    acceptedFindings.push({
      ...winner,
      evidenceRefs: mergedRefs,
      // Downgrade confidence slightly if critics contradicted each other
      confidence: hasConflict ? Number(Math.max(0.25, winner.confidence - 0.15).toFixed(2)) : winner.confidence,
    });
  }

  // Step 4: Determine final verdict
  const allCriticsInsufficient =
    criticResults.length > 0 &&
    criticResults.every((cr) => cr.outcome === "insufficient_evidence");

  if (acceptedFindings.length === 0) {
    // If critics lacked observable evidence (e.g. website blocked/unreachable and
    // Instagram blocked/unknown), return insufficient_evidence — NEVER a fake score.
    if (
      allCriticsInsufficient ||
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
