import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { runEngineScore, type EngineScoreResult } from "../scraperBridge/pythonBridge.js";
import { PROFESSION_SLUGS } from "./professionWeights.js";

/**
 * Formats a concise human-readable baseline reason from Engine 2.0's
 * deterministic explanation summary/reasons. Returns null if none available.
 */
export function formatBaselineOpportunityReason(
  ps: { summary?: string | null; reasons?: unknown } | null | undefined,
): string | null {
  if (!ps) return null;
  const summary = typeof ps.summary === "string" ? ps.summary.trim() : "";
  if (summary) return summary;
  if (Array.isArray(ps.reasons) && ps.reasons.length > 0) {
    const parts = ps.reasons
      .map((r) => {
        if (typeof r === "string") return r.trim();
        if (r && typeof r === "object" && "detail" in r && typeof (r as any).detail === "string") {
          return (r as any).detail.trim();
        }
        return "";
      })
      .filter(Boolean)
      .slice(0, 2);
    if (parts.length > 0) return parts.join(" ");
  }
  return null;
}

/**
 * Computes the Opportunity Score for all profession slugs for one business
 * via Engine 2.0 (`service.py score`) and upserts them into
 * `business_opportunity_scores` along with their deterministic baseline
 * explanation summary and reasons.
 *
 * Engine 2.0 remains the canonical baseline scorer and fallback/comparison
 * signal alongside the Council of Critics.
 */
export async function computeAndStoreOpportunityScores(
  businessId: string,
  scoreRunner = runEngineScore,
  precomputed?: EngineScoreResult,
): Promise<EngineScoreResult> {
  let engineResult: EngineScoreResult;
  const isCompletePrecomputed = Boolean(
    precomputed &&
      precomputed.profession_scores &&
      !Array.isArray(precomputed.profession_scores) &&
      typeof precomputed.profession_scores === "object" &&
      PROFESSION_SLUGS.every((slug) => {
        const ps = precomputed.profession_scores?.[slug];
        return ps != null && typeof ps.score === "number" && Number.isFinite(ps.score);
      }),
  );

  if (isCompletePrecomputed && precomputed) {
    engineResult = precomputed;
  } else {
    const { data: business, error } = await supabaseAdmin
      .from("businesses")
      .select(
        "id, website, instagram, facebook, linkedin, has_photos, reviews_count, reviews_rating, is_disqualified, website_is_weak, ssl_valid, load_time_ms, seo, blog, signals",
      )
      .eq("id", businessId)
      .single();
    if (error) throw error;

    // Engine 2.0 computes all profession scores.
    engineResult = await scoreRunner({
      ...business,
      id: businessId,
      // Flatten signals for the engine's flat-dict intake format
      ...(business.signals != null && typeof business.signals === "object" ? business.signals : {}),
    });
  }

  const nowIso = new Date().toISOString();
  const rowsWithExplanations = PROFESSION_SLUGS.map((slug) => {
    const ps = engineResult.profession_scores?.[slug];
    return {
      business_id: businessId,
      profession_slug: slug,
      opportunity_score: ps?.score ?? 0,
      score_breakdown: ps?.breakdown ?? engineResult.universal_breakdown ?? {},
      explanation_summary: formatBaselineOpportunityReason(ps),
      explanation_reasons: Array.isArray(ps?.reasons) ? ps.reasons : [],
      computed_at: nowIso,
    };
  });

  const { error: upsertError } = await (supabaseAdmin as any)
    .from("business_opportunity_scores")
    .upsert(rowsWithExplanations, { onConflict: "business_id,profession_slug" });

  if (upsertError) {
    // Backwards-compatibility fallback if migration 059 columns are not yet applied.
    const msg = String((upsertError as any)?.message ?? "");
    if (msg.includes("explanation_summary") || msg.includes("explanation_reasons")) {
      const legacyRows = rowsWithExplanations.map(({ explanation_summary: _s, explanation_reasons: _r, ...rest }) => rest);
      const { error: legacyErr } = await supabaseAdmin
        .from("business_opportunity_scores")
        .upsert(legacyRows, { onConflict: "business_id,profession_slug" });
      if (legacyErr) throw legacyErr;
    } else {
      throw upsertError;
    }
  }

  return engineResult;
}

export type BaselineScoreDbClient = Pick<typeof supabaseAdmin, "from">;

export interface FreshBaselineScoreCheckOptions {
  /** `businesses.updated_at` captured BEFORE `scoreBusiness()` runs. */
  businessUpdatedAt?: string | null;
  /** Maximum age of persisted `business_opportunity_scores.computed_at` and `business_health_scores.computed_at` (default 6 hours). */
  freshnessMs?: number;
  /** Small clock-skew allowance between Postgres `NOW()` and Node `Date.now()` (default 2s). */
  clockSkewToleranceMs?: number;
  /** Injectable current timestamp (ms) for deterministic unit tests. */
  nowMs?: number;
  /** Injectable typed Supabase client for unit tests. */
  db?: BaselineScoreDbClient;
}

export interface FreshBaselineScoreCheckResult {
  fresh: boolean;
  reason:
    | "fresh_and_unchanged"
    | "missing_or_incomplete_scores"
    | "missing_computed_at"
    | "stale_scores"
    | "business_modified_after_scoring"
    | "missing_business_health"
    | "stale_business_health"
    | "query_error";
  scoreResult?: EngineScoreResult;
  oldestComputedAt?: string | null;
}

/**
 * Cost Optimization Phase A / A.1 (A3 / F1): Explicitly verifies whether complete,
 * fresh, unmodified baseline scores already exist for `businessId` across ALL 12
 * canonical `PROFESSION_SLUGS` AND `business_health_scores`.
 *
 * Returns `{ fresh: true, scoreResult }` ONLY when:
 *  1. Every canonical profession slug has a finite numeric `opportunity_score`.
 *  2. The oldest `computed_at` across all 12 rows is within `freshnessMs`.
 *  3. `businesses.updated_at` (before `scoreBusiness`) is NOT newer than the
 *     oldest `computed_at` (plus clock-skew tolerance), proving no material
 *     business fields changed after the recent enrichment scoring pass.
 *  4. A corresponding `business_health_scores` row exists with a finite
 *     `health_score` AND a valid, fresh `computed_at` that is also not older
 *     than `businesses.updated_at` (plus clock-skew tolerance).
 *
 * When `fresh === true`, `scoreBusiness()` can skip launching a redundant
 * `service.py score` subprocess and skip redundant 12-row upserts while still
 * running `backfillLeadsBaselineScores(businessId, scoreResult)` cleanly.
 */
export async function loadFreshBaselineScoresForBusiness(
  businessId: string,
  options: FreshBaselineScoreCheckOptions = {},
): Promise<FreshBaselineScoreCheckResult> {
  const db: BaselineScoreDbClient = options.db ?? supabaseAdmin;
  const nowMs = options.nowMs ?? Date.now();
  const freshnessMs = options.freshnessMs ?? 6 * 60 * 60 * 1000;
  const clockSkewToleranceMs = options.clockSkewToleranceMs ?? 2_000;

  type BaselineScoreRow = {
    profession_slug: string;
    opportunity_score: number;
    score_breakdown?: Record<string, number> | null;
    explanation_summary?: string | null;
    explanation_reasons?: unknown;
    computed_at?: string | null;
  };

  let rows: BaselineScoreRow[] = [];

  // Migration 059 adds explanation_summary & explanation_reasons on business_opportunity_scores;
  // fall back cleanly to legacy columns if reading against a pre-059 schema.
  const primaryRes = await db
    .from("business_opportunity_scores")
    .select("profession_slug, opportunity_score, score_breakdown, explanation_summary, explanation_reasons, computed_at")
    .eq("business_id", businessId);

  if (primaryRes.error) {
    const msg = String(primaryRes.error?.message ?? "");
    if (msg.includes("explanation_summary") || msg.includes("explanation_reasons")) {
      const legacyRes = await db
        .from("business_opportunity_scores")
        .select("profession_slug, opportunity_score, score_breakdown, computed_at")
        .eq("business_id", businessId);
      if (legacyRes.error) return { fresh: false, reason: "query_error" };
      rows = (legacyRes.data ?? []) as unknown as BaselineScoreRow[];
    } else {
      return { fresh: false, reason: "query_error" };
    }
  } else {
    rows = (primaryRes.data ?? []) as unknown as BaselineScoreRow[];
  }

  if (!Array.isArray(rows) || rows.length < PROFESSION_SLUGS.length) {
    return { fresh: false, reason: "missing_or_incomplete_scores" };
  }

  const bySlug = new Map<string, BaselineScoreRow>();
  for (const row of rows) {
    if (row && typeof row.profession_slug === "string") {
      bySlug.set(row.profession_slug, row);
    }
  }

  let oldestComputedAtMs = Infinity;
  let oldestComputedAtIso: string | null = null;
  const professionScores: EngineScoreResult["profession_scores"] = {};

  for (const slug of PROFESSION_SLUGS) {
    const row = bySlug.get(slug);
    if (!row || typeof row.opportunity_score !== "number" || !Number.isFinite(row.opportunity_score)) {
      return { fresh: false, reason: "missing_or_incomplete_scores" };
    }
    const ts = row.computed_at ? Date.parse(row.computed_at) : NaN;
    if (!Number.isFinite(ts)) {
      return { fresh: false, reason: "missing_computed_at" };
    }
    if (ts < oldestComputedAtMs) {
      oldestComputedAtMs = ts;
      oldestComputedAtIso = row.computed_at ?? null;
    }
    professionScores[slug] = {
      score: row.opportunity_score,
      breakdown: (row.score_breakdown && typeof row.score_breakdown === "object"
        ? row.score_breakdown
        : {}) as Record<string, number>,
      summary: typeof row.explanation_summary === "string" ? row.explanation_summary : "",
      reasons: Array.isArray(row.explanation_reasons) ? row.explanation_reasons : [],
    };
  }

  if (nowMs - oldestComputedAtMs > freshnessMs) {
    return { fresh: false, reason: "stale_scores", oldestComputedAt: oldestComputedAtIso };
  }

  const bizUpdatedMs = options.businessUpdatedAt ? Date.parse(options.businessUpdatedAt) : NaN;
  if (Number.isFinite(bizUpdatedMs) && bizUpdatedMs > oldestComputedAtMs + clockSkewToleranceMs) {
    return {
      fresh: false,
      reason: "business_modified_after_scoring",
      oldestComputedAt: oldestComputedAtIso,
    };
  }

  // F1: Query the real, strictly typed `business_health_scores` table (never `business_health`)
  // and verify its `health_score` and `computed_at` freshness before allowing reuse.
  const healthRes = await db
    .from("business_health_scores")
    .select("business_id, health_score, breakdown, computed_at")
    .eq("business_id", businessId)
    .maybeSingle();

  if (healthRes.error || !healthRes.data) {
    return {
      fresh: false,
      reason: "missing_business_health",
      oldestComputedAt: oldestComputedAtIso,
    };
  }

  const healthScore = healthRes.data.health_score;
  if (typeof healthScore !== "number" || !Number.isFinite(healthScore)) {
    return {
      fresh: false,
      reason: "missing_business_health",
      oldestComputedAt: oldestComputedAtIso,
    };
  }

  const healthComputedAtMs = healthRes.data.computed_at ? Date.parse(healthRes.data.computed_at) : NaN;
  if (!Number.isFinite(healthComputedAtMs) || nowMs - healthComputedAtMs > freshnessMs) {
    return {
      fresh: false,
      reason: "stale_business_health",
      oldestComputedAt: oldestComputedAtIso,
    };
  }

  if (Number.isFinite(bizUpdatedMs) && bizUpdatedMs > healthComputedAtMs + clockSkewToleranceMs) {
    return {
      fresh: false,
      reason: "business_modified_after_scoring",
      oldestComputedAt: oldestComputedAtIso,
    };
  }

  const universalBreakdown =
    healthRes.data.breakdown && typeof healthRes.data.breakdown === "object" && !Array.isArray(healthRes.data.breakdown)
      ? (healthRes.data.breakdown as Record<string, number>)
      : {};

  return {
    fresh: true,
    reason: "fresh_and_unchanged",
    oldestComputedAt: oldestComputedAtIso,
    scoreResult: {
      business_id: businessId,
      is_disqualified: false,
      health_score: healthScore,
      universal_breakdown: universalBreakdown,
      profession_scores: professionScores,
    },
  };
}

/**
 * Backfills baseline Engine 2.0 `opportunity_score` and `opportunity_reason`
 * onto existing `leads` rows referencing `businessId`, WITHOUT overwriting
 * any lead that already has an authoritative Council of Critics verdict
 * (`opportunity_score_source === 'council_v1'`).
 *
 * Non-fatal on legacy schemas missing migration 059 columns (falls back to
 * updating `opportunity_score` alone).
 */
export async function backfillLeadsBaselineScores(
  businessId: string,
  engineResult: EngineScoreResult,
  db: any = supabaseAdmin,
): Promise<number> {
  if (!engineResult?.profession_scores) return 0;

  let leadsRows: Array<{
    id: number;
    profession_slug?: string | null;
    opportunity_score_source?: string | null;
  }> | null = null;

  const primarySelect = await db
    .from("leads")
    .select("id, profession_slug, opportunity_score_source")
    .eq("business_id", businessId);

  if (primarySelect.error) {
    const msg = String(primarySelect.error?.message ?? "");
    if (msg.includes("opportunity_score_source")) {
      const fallbackSelect = await db
        .from("leads")
        .select("id, profession_slug")
        .eq("business_id", businessId);
      if (fallbackSelect.error) return 0;
      leadsRows = fallbackSelect.data ?? [];
    } else {
      return 0;
    }
  } else {
    leadsRows = primarySelect.data ?? [];
  }

  if (!leadsRows || leadsRows.length === 0) return 0;

  let updatedCount = 0;
  for (const lead of leadsRows) {
    // Never overwrite a Council verdict with a baseline score.
    if (lead.opportunity_score_source === "council_v1") continue;

    const slug = (lead.profession_slug || "").trim();
    const ps = slug ? engineResult.profession_scores[slug] : null;
    if (!ps || typeof ps.score !== "number" || !Number.isFinite(ps.score)) continue;

    const reason = formatBaselineOpportunityReason(ps);
    const fullUpdate = await db
      .from("leads")
      .update({
        opportunity_score: Math.round(ps.score),
        opportunity_reason: reason,
        opportunity_score_source: "baseline_v2",
      })
      .eq("id", lead.id);

    if (fullUpdate.error) {
      const msg = String(fullUpdate.error?.message ?? "");
      if (msg.includes("opportunity_reason") || msg.includes("opportunity_score_source")) {
        const legacyUpdate = await db
          .from("leads")
          .update({ opportunity_score: Math.round(ps.score) })
          .eq("id", lead.id);
        if (!legacyUpdate.error) updatedCount += 1;
      }
    } else {
      updatedCount += 1;
    }
  }

  return updatedCount;
}
