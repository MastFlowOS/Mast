/**
 * src/opportunityIntelligence/rubricScorer.ts
 *
 * Phase 8 — Deterministic, Versioned 100-Point Opportunity Scoring Engine.
 *
 * Rubric Weights (Total = 100):
 *   - Identified Need     : 30
 *   - Service Fit         : 25
 *   - Business Impact     : 20
 *   - Evidence Confidence : 15
 *   - Actionability       : 10
 *
 * Strict Missing-Evidence Policy:
 *   - Missing data contributes 0 need points (never treated as a weakness).
 *   - `insufficient_evidence` or `failed` ALWAYS yields `opportunityScore = null`.
 *   - Critics NEVER dictate the final numeric score — only adjudicated,
 *     deduplicated, evidence-backed findings enter this deterministic formula.
 */

import { evaluateLeadContactQuality } from "../lib/contactQuality.js";
import { getServiceById } from "./serviceCatalog.js";
import {
  OPPORTUNITY_AUDIT_VERSION,
  OPPORTUNITY_RUBRIC_VERSION,
  type AdjudicationResult,
  type CriticDomain,
  type EvidenceBundle,
  type InterpretedFreelancerProfile,
  type OpportunityAuditResult,
  type OpportunityTypeBreakdown,
  type RubricScoreBreakdown,
} from "./types.js";

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function computeOpportunityTypeBreakdown(
  findings: AdjudicationResult["acceptedFindings"],
): OpportunityTypeBreakdown {
  const counts: OpportunityTypeBreakdown = {
    visible_deficiency: 0,
    growth_opportunity: 0,
    operational_opportunity: 0,
  };
  for (const f of findings) {
    counts[f.opportunityType] += 1;
  }
  return counts;
}

function buildHumanReason(
  adjudication: AdjudicationResult,
  recommendedServiceLabels: string[],
): string {
  if (adjudication.verdict !== "scored" || adjudication.acceptedFindings.length === 0) {
    return adjudication.reason;
  }

  const top = [...adjudication.acceptedFindings]
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "observed" ? -1 : 1;
      return b.severity * b.businessImpact - a.severity * a.businessImpact;
    })
    .slice(0, 2);

  const labelMap: Record<string, string> = {
    visible_deficiency: "Visible deficiency",
    growth_opportunity: "Growth opportunity",
    operational_opportunity: "Operational opportunity",
  };

  const parts = top.map((f) => {
    const prefix = labelMap[f.opportunityType] ?? "Opportunity";
    const inferredTag = f.status === "inferred" ? " (inferred)" : "";
    return `${prefix}${inferredTag}: ${f.claim}`;
  });

  const serviceSuffix =
    recommendedServiceLabels.length > 0
      ? ` — matches ${recommendedServiceLabels.slice(0, 2).join(", ")}.`
      : ".";

  return `${parts.join("; ")}${serviceSuffix}`;
}

/**
 * Computes the deterministic 100-point rubric score strictly from adjudicated
 * findings, evidence bundle, and contact actionability.
 */
export function scoreAdjudicatedAudit(params: {
  adjudication: AdjudicationResult;
  evidence: EvidenceBundle;
  interpreted: InterpretedFreelancerProfile;
  criticsRun: CriticDomain[];
  auditedAt?: string;
}): OpportunityAuditResult {
  const { adjudication, evidence, interpreted, criticsRun } = params;
  const auditedAt = params.auditedAt ?? new Date().toISOString();
  const typeBreakdown = computeOpportunityTypeBreakdown(adjudication.acceptedFindings);

  // Non-scored verdicts: NEVER fabricate a numeric score for insufficient_evidence / failed
  if (adjudication.verdict === "insufficient_evidence" || adjudication.verdict === "failed") {
    return {
      auditStatus: adjudication.verdict,
      scoreSource: "council_v1",
      opportunityScore: null,
      scoreBreakdown: null,
      opportunityTypeBreakdown: typeBreakdown,
      opportunityReason: adjudication.reason,
      recommendedServices: [],
      confidence: 0,
      rubricVersion: OPPORTUNITY_RUBRIC_VERSION,
      auditVersion: OPPORTUNITY_AUDIT_VERSION,
      serviceProfileHash: interpreted.profile.serviceProfileHash,
      evidenceHash: evidence.evidenceHash,
      findings: [],
      rejectedFindings: adjudication.rejectedFindings,
      contradictions: adjudication.contradictions,
      criticsRun,
      failureReason: adjudication.verdict === "failed" ? adjudication.reason : null,
      auditedAt,
    };
  }

  if (adjudication.verdict === "no_opportunity" || adjudication.acceptedFindings.length === 0) {
    return {
      auditStatus: "no_opportunity",
      scoreSource: "council_v1",
      opportunityScore: 0,
      scoreBreakdown: {
        identifiedNeed: 0,
        serviceFit: 0,
        businessImpact: 0,
        evidenceConfidence: round1(adjudication.evidenceCoverage * 15),
        actionability: 0,
      },
      opportunityTypeBreakdown: typeBreakdown,
      opportunityReason: adjudication.reason,
      recommendedServices: [],
      confidence: Number(adjudication.evidenceCoverage.toFixed(2)),
      rubricVersion: OPPORTUNITY_RUBRIC_VERSION,
      auditVersion: OPPORTUNITY_AUDIT_VERSION,
      serviceProfileHash: interpreted.profile.serviceProfileHash,
      evidenceHash: evidence.evidenceHash,
      findings: [],
      rejectedFindings: adjudication.rejectedFindings,
      contradictions: adjudication.contradictions,
      criticsRun,
      failureReason: null,
      auditedAt,
    };
  }

  const findings = adjudication.acceptedFindings;
  const hasObservedFinding = findings.some((f) => f.status === "observed");

  // 1. Identified Need (0..30)
  // Observed findings carry 1.0x weight; inferred findings carry 0.65x weight.
  // Diminishing returns curve prevents inflating need from many minor findings.
  const weightedNeedSum = findings.reduce((sum, f) => {
    const statusWeight = f.status === "observed" ? 1.0 : 0.65;
    return sum + clamp(f.severity, 0, 1) * statusWeight;
  }, 0);
  // 1 weak inferred finding (~0.32) -> ~9 pts; 1 strong observed finding (0.85) -> ~19 pts; 2+ strong -> 26..30 pts
  const identifiedNeed = round1(clamp((1 - Math.exp(-1.15 * weightedNeedSum)) * 30, 0, 30));

  // 2. Service Fit (0..25)
  // Service Fit must reflect how strongly the freelancer's services fit an
  // actual substantial need — NOT award ~21/25 merely because one weak inferred
  // proxy passed scope. Scaling by `needStrengthFactor` keeps a single weak
  // inferred finding low (~9/25) while strong observed needs reach 21..25/25.
  const uniqueMatchedServiceIds = new Set<string>();
  let totalServiceFitRatio = 0;
  for (const f of findings) {
    for (const sid of f.matchedServices) uniqueMatchedServiceIds.add(sid);
    totalServiceFitRatio += f.status === "observed" ? 1.0 : 0.72;
  }
  const avgFitQuality = totalServiceFitRatio / findings.length;
  const multiServiceCoverageBonus = Math.min(
    1,
    uniqueMatchedServiceIds.size / Math.max(1, Math.min(2, interpreted.activeServices.length)),
  );
  const needStrengthFactor = clamp(identifiedNeed / 22, 0.25, 1.0);
  const serviceFit = round1(
    clamp((avgFitQuality * 0.75 + multiServiceCoverageBonus * 0.25) * 25 * needStrengthFactor, 0, 25),
  );

  // 3. Business Impact (0..20)
  // Grounded strictly in each finding's evaluated impact (never fabricating
  // revenue or claiming review count proves budget). Inferred-only findings
  // carry a 0.75 conservatism discount relative to observed impact.
  const maxImpact = Math.max(...findings.map((f) => clamp(f.businessImpact, 0, 1)));
  const avgImpact = findings.reduce((s, f) => s + clamp(f.businessImpact, 0, 1), 0) / findings.length;
  const impactObservationFactor = hasObservedFinding ? 1.0 : 0.75;
  const businessImpact = round1(
    clamp((maxImpact * 0.65 + avgImpact * 0.35) * 20 * impactObservationFactor, 0, 20),
  );

  // 4. Evidence Confidence (0..15)
  // Direct observations score stronger than inferences; contradictions penalize.
  const reliabilityScoreMap = { high: 1.0, medium: 0.75, low: 0.45 } as const;
  let confidenceSum = 0;
  for (const f of findings) {
    const refReliabilities = f.evidenceRefs
      .map((id) => evidence.byId[id]?.reliability ?? "low")
      .map((r) => reliabilityScoreMap[r]);
    const avgRefRel =
      refReliabilities.length > 0
        ? refReliabilities.reduce((a, b) => a + b, 0) / refReliabilities.length
        : 0.5;
    const statusFactor = f.status === "observed" ? 1.0 : 0.65;
    confidenceSum += clamp(f.confidence, 0, 1) * avgRefRel * statusFactor;
  }
  const avgFindingConfidence = confidenceSum / findings.length;
  const contradictionPenalty = Math.min(4.5, adjudication.contradictions.length * 2.0);
  const evidenceConfidence = round1(clamp(avgFindingConfidence * 15 - contradictionPenalty, 0, 15));

  // 5. Actionability (0..10)
  // Uses best valid contact channel (no duplicate-channel stacking) + practical
  // solution clarity. Moderated when no finding is directly observed so contact
  // reachability alone never inflates a weak inferred proxy into a high score.
  const contactQuality = evaluateLeadContactQuality({
    email: evidence.facts.email,
    instagram: evidence.facts.instagram,
    phone: evidence.facts.phone,
    website: evidence.facts.website,
    businessName: evidence.facts.name,
  });
  const channelScores = [
    contactQuality.email.status === "verified" || contactQuality.email.status === "matched"
      ? 7.5
      : contactQuality.email.status === "unverified"
        ? 5.5
        : 0,
    contactQuality.phone.status === "matched"
      ? 6.5
      : contactQuality.phone.status === "unverified"
        ? 5.0
        : 0,
    contactQuality.instagram.status === "verified" || contactQuality.instagram.status === "matched"
      ? 6.0
      : contactQuality.instagram.status === "unverified"
        ? 4.0
        : 0,
    evidence.facts.contactFormUrl ? 4.0 : 0,
  ];
  const bestChannelPoints = Math.max(...channelScores, 0);
  const ownerBonus = evidence.facts.ownerName ? 1.5 : 0;
  const solutionClarityBonus = findings.some((f) => f.recommendedSolution.trim().length > 10) ? 1.0 : 0;
  const actionabilityScale = hasObservedFinding ? 1.0 : 0.7;
  const actionability = round1(
    clamp((bestChannelPoints + ownerBonus + solutionClarityBonus) * actionabilityScale, 0, 10),
  );

  const scoreBreakdown: RubricScoreBreakdown = {
    identifiedNeed,
    serviceFit,
    businessImpact,
    evidenceConfidence,
    actionability,
  };

  const totalScore = Math.round(
    clamp(
      identifiedNeed + serviceFit + businessImpact + evidenceConfidence + actionability,
      1,
      100,
    ),
  );

  const recommendedServices = Array.from(uniqueMatchedServiceIds).map(
    (id) => getServiceById(id)?.label ?? id,
  );
  const opportunityReason = buildHumanReason(adjudication, recommendedServices);
  const overallConfidence = Number(clamp(evidenceConfidence / 15, 0, 1).toFixed(2));

  return {
    auditStatus: "scored",
    scoreSource: "council_v1",
    opportunityScore: totalScore,
    scoreBreakdown,
    opportunityTypeBreakdown: typeBreakdown,
    opportunityReason,
    recommendedServices,
    confidence: overallConfidence,
    rubricVersion: OPPORTUNITY_RUBRIC_VERSION,
    auditVersion: OPPORTUNITY_AUDIT_VERSION,
    serviceProfileHash: interpreted.profile.serviceProfileHash,
    evidenceHash: evidence.evidenceHash,
    findings,
    rejectedFindings: adjudication.rejectedFindings,
    contradictions: adjudication.contradictions,
    criticsRun,
    failureReason: null,
    auditedAt,
  };
}
