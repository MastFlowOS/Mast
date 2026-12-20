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
