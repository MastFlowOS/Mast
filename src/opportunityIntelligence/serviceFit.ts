/**
 * src/opportunityIntelligence/serviceFit.ts
 *
 * Phase 6 — Deterministic Service Fit Evaluator.
 *
 * Maps each candidate CriticFinding to the freelancer's ACTUAL declared
 * services using canonical problemKey -> solvableProblemKeys mappings (never
 * naive keyword overlap). Rejects out-of-scope findings so a high-need business
 * never receives a high score for a freelancer who cannot solve its problems.
 */

import { getServiceById } from "./serviceCatalog.js";
import type {
  CriticFinding,
  InterpretedFreelancerProfile,
  RejectedFinding,
} from "./types.js";

export interface ServiceFitEvaluation {
  inScope: CriticFinding[];
  outOfScope: RejectedFinding[];
  matchedServiceLabels: string[];
}

export function evaluateServiceFit(
  findings: CriticFinding[],
  interpreted: InterpretedFreelancerProfile,
): ServiceFitEvaluation {
  const inScope: CriticFinding[] = [];
  const outOfScope: RejectedFinding[] = [];
  const matchedServiceIdSet = new Set<string>();

  for (const finding of findings) {
    const matchingServiceIds = interpreted.solvableProblemMap[finding.problemKey] ?? [];
    if (matchingServiceIds.length === 0) {
      outOfScope.push({
        finding,
        reason: "out_of_scope_for_freelancer_services",
      });
      continue;
    }

    for (const id of matchingServiceIds) {
      matchedServiceIdSet.add(id);
    }

    inScope.push({
      ...finding,
      matchedServices: [...matchingServiceIds],
    });
  }

  const matchedServiceLabels = Array.from(matchedServiceIdSet)
    .map((id) => getServiceById(id)?.label ?? id)
    .filter(Boolean);

  return {
    inScope,
    outOfScope,
    matchedServiceLabels,
  };
}
