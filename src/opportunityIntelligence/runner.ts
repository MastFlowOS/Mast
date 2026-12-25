/**
 * src/opportunityIntelligence/runner.ts
 *
 * Pure Council of Critics Orchestrator:
 *   Profile Interpreter -> Selected Specialist Critics -> (Optional Bounded AI
 *   Critic Pass) -> Service Fit + Adjudicator -> Deterministic 100-Point Rubric.
 *
 * Notice:
 *   - Deterministic critics always run first.
 *   - Optional AI findings pass through the EXACT same Adjudicator (any AI
 *     finding lacking valid evidenceRefs or matching no declared service is
 *     strictly rejected, and AI NEVER dictates the numeric score).
 */

import { evaluateNicheRelevance } from "../lib/nicheRelevance.js";
import { interpretFreelancerProfile } from "./serviceCatalog.js";
import { runSelectedCritics } from "./critics.js";
import { adjudicateFindings } from "./adjudicator.js";
import { scoreAdjudicatedAudit } from "./rubricScorer.js";
import type {
  CriticFinding,
  CriticResult,
  EvidenceBundle,
  FreelancerServiceProfile,
  OpportunityAuditResult,
} from "./types.js";

export type OptionalAiCriticRunner = (args: {
  evidence: EvidenceBundle;
  profile: FreelancerServiceProfile;
  deterministicFindings: CriticFinding[];
}) => Promise<CriticResult[]>;

export async function runCouncilAudit(
  evidence: EvidenceBundle,
  profile: FreelancerServiceProfile,
  options?: {
    aiCriticRunner?: OptionalAiCriticRunner | null;
    auditedAt?: string;
  },
): Promise<OpportunityAuditResult> {
  const interpreted = interpretFreelancerProfile(profile);
  const deterministicResults = runSelectedCritics(evidence, interpreted);

  let allResults: CriticResult[] = [...deterministicResults];

  const isNicheMismatch = Boolean(
    evidence.facts.niche &&
      evidence.facts.category &&
      evaluateNicheRelevance(evidence.facts.niche, evidence.facts.category, evidence.facts.name).status === "mismatch",
  );

  if (options?.aiCriticRunner && !evidence.facts.isDisqualified && !isNicheMismatch) {
    try {
      const deterministicFindings = deterministicResults.flatMap((r) => r.findings);
      const aiResults = await options.aiCriticRunner({
        evidence,
        profile,
        deterministicFindings,
      });
      if (Array.isArray(aiResults) && aiResults.length > 0) {
        allResults = [...allResults, ...aiResults];
      }
    } catch {
      // Bounded AI enrichment failure never breaks deterministic adjudication.
    }
  }

  const adjudication = adjudicateFindings(allResults, evidence, interpreted);
  return scoreAdjudicatedAudit({
    adjudication,
    evidence,
    interpreted,
    criticsRun: interpreted.activeCritics,
    auditedAt: options?.auditedAt,
  });
}
