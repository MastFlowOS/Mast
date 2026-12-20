import type { FieldTrustEntry, LeadTrust } from "./api";

/**
 * Pure rendering-decision helpers for the Trust & Health panel
 * (src/components/mast/workspace/LeftSidebar.tsx). Kept separate from the
 * component and from api.ts's live network/query code so this logic can be
 * unit tested without pulling in supabase.ts's `import.meta.env` dependency
 * (see src/lib/__tests__/trustPanel.test.ts) — the repo's existing test
 * convention runs plain `tsx --test` with no Vite/browser env shim, so any
 * testable frontend logic needs to live somewhere that doesn't transitively
 * import supabase.ts at the module top level. Only `import type` is used
 * from ./api here, which is erased at compile time and adds no runtime
 * dependency.
 */

export type TrustPanelState = "loading" | "error" | "empty" | "data";

/** Which of the four states the Trust panel should render, in priority order. */
export function resolveTrustPanelState(args: { isLoading: boolean; isError: boolean; data: LeadTrust | null | undefined }): TrustPanelState {
  if (args.isLoading) return "loading";
  if (args.isError) return "error";
  if (!args.data) return "empty";
  return "data";
}

/** Looks up one field's trust entry by key, never fabricating a value when absent. */
export function getFieldTrustEntry(fieldTrust: Record<string, FieldTrustEntry> | null | undefined, key: string): FieldTrustEntry | undefined {
  return fieldTrust?.[key];
}

/** Human-readable "last verified" line, or null when there's nothing to show (never guessed). */
export function formatVerificationLine(lastVerifiedAt: string | null | undefined, lastVerificationKind: string | null | undefined): string | null {
  if (!lastVerifiedAt && !lastVerificationKind) return null;
  const datePart = lastVerifiedAt ? new Date(lastVerifiedAt).toLocaleDateString() : "Unknown date";
  return lastVerificationKind ? `${datePart} · ${lastVerificationKind}` : datePart;
}

/**
 * Disqualification transparency (Priority: Trust & Health follow-up).
 *
 * Pure display mapping over the existing `businesses.is_disqualified` /
 * `businesses.disqualify_reason` values already returned by the Trust
 * endpoint — this never invents or rewrites a reason. If the business isn't
 * disqualified, there is nothing to show. If it is, but no reason was
 * stored, the caller gets an explicit "Reason unavailable" label instead of
 * a fabricated explanation.
 */
export type DisqualificationDisplay = { label: string; reason: string };

export function resolveDisqualificationDisplay(
  trust: Pick<LeadTrust, "isDisqualified" | "disqualifyReason"> | null | undefined,
): DisqualificationDisplay | null {
  if (!trust?.isDisqualified) return null;
  const stored = trust.disqualifyReason?.trim();
  return {
    label: "Disqualified",
    reason: stored ? stored : "Reason unavailable",
  };
}

export type ScoreDisplayStatus =
  | "council_strong"
  | "council_moderate"
  | "council_low"
  | "baseline"
  | "pending"
  | "analyzing"
  | "no_opportunity"
  | "insufficient_evidence"
  | "failed"
  | "unscored";

export type ScoreDisplay = {
  isScored: boolean;
  score: number | null;
  level: string;
  label: string;
  sourceLabel: "Council" | "Baseline" | null;
  status: ScoreDisplayStatus;
};

export type ScoreDisplayMeta = {
  auditStatus?: string | null;
  scoreSource?: string | null;
};

/**
 * Pure display resolver for opportunity score & audit status.
 *
 * Explicitly distinguishes:
 *   - Council verdict (`council_v1`: Strong / Moderate / Low Opportunity)
 *   - Baseline deterministic score (`baseline_v2`)
 *   - Pending / Analyzing audit
 *   - No opportunity
 *   - Insufficient evidence (NEVER displays a numeric score)
 *   - Failed audit (NEVER displays a numeric score)
 *
 * Never invents a numerical score from priority or missing data.
 */
export function resolveScoreDisplay(
  opportunityScore: number | null | undefined,
  meta?: ScoreDisplayMeta,
): ScoreDisplay {
  const auditStatus = (meta?.auditStatus ?? "").trim().toLowerCase();
  const scoreSource = (meta?.scoreSource ?? "").trim().toLowerCase();

  if (auditStatus === "insufficient_evidence") {
    return {
      isScored: false,
      score: null,
      level: "Insufficient Evidence",
      label: "—",
      sourceLabel: "Council",
      status: "insufficient_evidence",
    };
  }

  if (auditStatus === "failed") {
    return {
      isScored: false,
      score: null,
      level: "Audit Failed",
      label: "—",
      sourceLabel: "Council",
      status: "failed",
    };
  }

  if (auditStatus === "no_opportunity") {
    return {
      isScored: true,
      score: 0,
      level: "No Opportunity",
      label: "0",
      sourceLabel: "Council",
      status: "no_opportunity",
    };
  }

  if (auditStatus === "analyzing") {
    if (opportunityScore != null && Number.isFinite(opportunityScore) && scoreSource === "baseline_v2") {
      const rounded = Math.round(opportunityScore);
      return {
        isScored: true,
        score: rounded,
        level: "Analyzing (Baseline)",
        label: String(rounded),
        sourceLabel: "Baseline",
        status: "analyzing",
      };
    }
    return {
      isScored: false,
      score: null,
      level: "Analyzing",
      label: "—",
      sourceLabel: null,
      status: "analyzing",
    };
  }

  if (opportunityScore != null && Number.isFinite(opportunityScore)) {
    const rounded = Math.round(opportunityScore);
    if (scoreSource === "council_v1" || auditStatus === "scored") {
      const level =
        rounded >= 70
          ? "Strong Opportunity"
          : rounded >= 45
            ? "Moderate Opportunity"
            : "Low Opportunity";
      const status: ScoreDisplayStatus =
        rounded >= 70 ? "council_strong" : rounded >= 45 ? "council_moderate" : "council_low";
      return {
        isScored: true,
        score: rounded,
        level,
        label: String(rounded),
        sourceLabel: "Council",
        status,
      };
    }

    const level =
      rounded >= 80 ? "High Opportunity" : rounded >= 60 ? "Medium Opportunity" : "Opportunity";
    return {
      isScored: true,
      score: rounded,
      level,
      label: String(rounded),
      sourceLabel: scoreSource === "baseline_v2" ? "Baseline" : null,
      status: "baseline",
    };
  }

  if (auditStatus === "pending") {
    return {
      isScored: false,
      score: null,
      level: "Pending Audit",
      label: "—",
      sourceLabel: null,
      status: "pending",
    };
  }

  return {
    isScored: false,
    score: null,
    level: "Unscored",
    label: "—",
    sourceLabel: null,
    status: "unscored",
  };
}

export type ContactBadgeStatus = "verified" | "available" | "missing";

export type ContactBadgeDisplay = {
  label: "Verified" | "Available" | "Missing";
  status: ContactBadgeStatus;
};

/**
 * Resolves contact badge semantics honestly:
 * - "Missing" if no contact value exists.
 * - "Verified" ONLY if a genuine trust entry confirms it (verifiedAt present and confidence >= 0.7).
 * - "Available" when contact value exists but has not been verified.
 * Never labels as "Verified" merely because a value exists.
 */
export function resolveContactVerificationBadge(
  value: string | null | undefined,
  entry?: FieldTrustEntry | null
): ContactBadgeDisplay {
  if (!value || !value.trim()) {
    return { label: "Missing", status: "missing" };
  }

  if (entry?.verifiedAt && (entry.confidence ?? 0) >= 0.7) {
    return { label: "Verified", status: "verified" };
  }

  return { label: "Available", status: "available" };
}
