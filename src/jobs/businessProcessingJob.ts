import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { getBoss, QUEUES } from "../lib/queue.js";
import { runEngineVerify, runEngineEnrich, runEngineScore } from "../scraperBridge/pythonBridge.js";
import { trySharedPidAdmission, acquireSharedPidAdmissionBlocking } from "../lib/resourceCapacity.js";
import { isValidEmail, isValidPhone, isValidPhoneForCountry, validateLead } from "../lib/leadValidation.js";
import { channelsSatisfied } from "../lib/channelFilter.js";
import {
  evaluateLeadContactVerification,
  isChannelEvidenceAcceptable,
  verifyEmailForBusiness,
  verifyInstagramForBusiness,
} from "../lib/contactVerification.js";
import { extractWebsiteSignalsFromHtml } from "../lib/leadInvestigate.js";
import { resolveInstagramToPersist } from "../lib/instagram.js";
import { buildEvidenceBundle, MAX_EVIDENCE_FRESHNESS_MS } from "../opportunityIntelligence/evidenceCollector.js";
import { computeAndStoreBusinessHealth } from "../scoring/storeBusinessHealth.js";
import {
  backfillLeadsBaselineScores,
  computeAndStoreOpportunityScores,
  loadFreshBaselineScoresForBusiness,
} from "../scoring/storeOpportunityScores.js";
import { enqueueOpportunityAuditForBusiness } from "./opportunityAuditJob.js";
import {
  loggedOutInstagramCircuitBreaker,
  type InstagramScrapeCircuitBreaker,
  type InstagramScrapeGateConfig,
} from "../lib/instagramScrapeCircuitBreaker.js";
import { toJson, isJsonObject } from "../lib/json.js";
import { deriveWebsiteReachable } from "../lib/reachability.js";
import type { Json, Database } from "../types/database.types.js";
import { env } from "../config/env.js";
import { aiEnabled, generateJSON, AI_MODEL, getAiModel } from "../lib/ai.js";
import { singleFlight } from "../lib/singleFlight.js";
import { PROFESSION_SLUGS } from "../scoring/professionWeights.js";
import {
  trackActiveEnrichment,
  trackActiveIntelligence,
  recordSubprocessExecution,
  recordScoreParityCheck,
} from "../lib/enrichmentTelemetry.js";
import {
  isRecoverableAdmissionBlockedTask,
  isRecoverableOrphanedQueuedTask,
  ADMISSION_BLOCKED_TASK_ERROR_PREFIX,
  QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX,
  SCORE_RECHECK_REQUESTED_MARKER,
  AUDIT_SCHEDULE_RETRY_MARKER,
  BUSINESS_TASK_RECOVERY_MIN_AGE_MS,
} from "../lib/businessTaskRecovery.js";
import { extractInstagramHandle } from "../lib/instagram.js";

const _FB_SKIP = new Set([
  "profile.php", "pages", "groups", "events", "watch", "share",
  "sharer", "dialog", "plugins", "help", "policies", "login",
]);

/**
 * Generates canonical identity fingerprints (email:, tel:, ig:, fb:) for
 * newly discovered and validated contact points.
 * Matches existing conventions established by mast-lead-engine/storage/dedup.py.
 */
export function generateEnrichmentFingerprints(params: {
  email?: string | null;
  emails?: string[] | null;
  phone?: string | null;
  phones?: string[] | null;
  instagram?: string | null;
  facebook?: string | null;
}): string[] {
  const fps = new Set<string>();

  // 1. Emails
  const rawEmails = [params.email, ...(params.emails ?? [])];
  for (const raw of rawEmails) {
    if (typeof raw === "string" && isValidEmail(raw)) {
      const clean = raw.trim().toLowerCase();
      if (clean && clean.includes("@")) {
        fps.add(`email:${clean}`);
      }
    }
  }

  // 2. Phones
  const rawPhones = [params.phone, ...(params.phones ?? [])];
  for (const raw of rawPhones) {
    if (typeof raw === "string" && isValidPhone(raw)) {
      const digits = raw.replace(/\D/g, "");
      if (digits.length >= 10) {
        fps.add(`tel:${digits.slice(-10)}`);
      } else if (digits.length >= 7) {
        fps.add(`tel:${digits}`);
      }
    }
  }

  // 3. Instagram (uses canonical extractInstagramHandle so reserved paths,
  // non-Instagram URLs, and platform template accounts like /wix/ never
  // enter businesses.fingerprints)
  if (typeof params.instagram === "string" && params.instagram.trim()) {
    const handle = extractInstagramHandle(params.instagram);
    if (handle) {
      fps.add(`ig:${handle}`);
    }
  }

  // 4. Facebook
  if (typeof params.facebook === "string" && params.facebook.trim()) {
    let s = params.facebook.trim().toLowerCase();
    const m = s.match(/facebook\.com\/([^/?#]+)/);
    if (m) s = m[1];
    s = s.replace(/\/+$/, "").trim();
    if (s && !_FB_SKIP.has(s)) {
      fps.add(`fb:${s}`);
    }
  }

  return Array.from(fps).sort();
}

export type SyncBusinessEnrichmentParams = Database["public"]["Functions"]["sync_business_enrichment_fingerprints"]["Args"];
export type SyncBusinessEnrichmentResult = Database["public"]["Functions"]["sync_business_enrichment_fingerprints"]["Returns"];

/**
 * Narrow typed RPC wrapper for sync_business_enrichment_fingerprints.
 * Prevents parameter name or type mismatches between TypeScript and PostgreSQL without any `as any` casts.
 */
export async function callSyncBusinessEnrichmentFingerprints(
  client: typeof supabaseAdmin,
  params: SyncBusinessEnrichmentParams,
) {
  return client.rpc("sync_business_enrichment_fingerprints", params);
}

export type ProcessingKind = "enrich" | "score";
export type BusinessProcessingPayload = { taskId: string };

/**
 * P0 — SHARED LIVE PID ADMISSION: thrown when trySharedPidAdmission()
 * (resourceCapacity.ts) denies enrichment/score subprocess admission at the
 * moment of spawn. Deliberately just a plain Error subclass, not a new
 * retry mechanism — handleBusinessProcessingJob()'s existing `catch` block
 * below already resets the durable business_processing_tasks row back to
 * "queued" (never "failed") and rethrows for pg-boss's own retry policy on
 * ANY thrown error, which is exactly the "preserve queue items, don't mark
 * a legitimate candidate rejected, let the scheduler retry later" behavior
 * the P0 admission-control fix requires — reusing it here is the smallest
 * safe way to get that behavior, not a new one.
 */
export class PidAdmissionUnavailableError extends Error {
  constructor(reason: string) {
    super(`enrichment subprocess admission unavailable: ${reason}`);
    this.name = "PidAdmissionUnavailableError";
  }
}

/**
 * Finds (or creates) the durable business_processing_tasks row for this
 * business+kind and returns it only if IT needs a fresh wake-up sent.
 *
 * Audit Broken #2 fix: the old version used
 * `.upsert(..., { onConflict: "business_id,kind", ignoreDuplicates: true })`.
 * Because business_processing_tasks has a unique (business_id, kind)
 * constraint, ON CONFLICT DO NOTHING meant that once a row for this
 * business+kind existed in ANY state — including "completed" — every
 * subsequent legitimate request to (re)process it (most notably
 * enrichBusiness()'s own post-enrichment re-score) silently no-op'd:
 * `data` came back null, so the guard `if (!data || data.status !== "queued")
 * return;` treated "someone already completed this" and "the correct
 * re-score request was just dropped" as the same thing.
 *
 * Here, a "completed"/"failed" row is a genuine new request and gets
 * reopened; a "queued"/"running" row already has a wake-up in flight (or
 * about to be claimed) and is left alone so we don't spam duplicate
 * messages for the same row.
 *
 * HEARTBEAT CRASH RECOVERY: a task stuck in "running" with a heartbeat
 * older than STALE_BUSINESS_TASK_TIMEOUT_MS belongs to a crashed worker.
 * It is treated as "completed" was never reached, i.e. we re-queue it,
 * so the business's enrichment/scoring is not silently lost.
 */
export const STALE_QUEUED_BUSINESS_TASK_MS = 15 * 60 * 1000;

export interface BusinessProcessingEnqueueDeps {
  db?: any;
  getBoss?: typeof getBoss;
  nowMs?: () => number;
  staleRunningMs?: number;
  staleQueuedMs?: number;
  hasActiveJob?: (taskId: string, kind: ProcessingKind) => Promise<boolean>;
  /**
   * Cost Optimization Phase A (A1): When false, an already-"completed" task row
   * is NOT reopened and no duplicate pg-boss job is published. Defaults to true
   * so explicit refreshes and existing callers preserve reopen semantics.
   */
  reopenCompleted?: boolean;
}

export type EnqueueBusinessProcessingOutcome =
  | "enqueued"
  | "already_completed"
  | "already_in_flight"
  | "skipped";

export type EnsureEnrichedStatus =
  | "completed"
  | "already_satisfied"
  | "timed_out"
  | "incomplete";

export interface EnsureEnrichedResult {
  status: EnsureEnrichedStatus;
  /** True ONLY when `business_processing_tasks(kind="enrich")` is confirmed completed. */
  enrichmentCompleted: boolean;
  /** True when `enrichBusiness()` ran inline to completion in this call. */
  ranInline: boolean;
  /** True when a timed-out/failed inline attempt woke async `business.enrich` recovery. */
  recoveryEnqueued: boolean;
}

export interface EnsureEnrichedOptions {
  requiredChannels?: string[];
  /**
   * Cost Optimization Phase A (A2): When true (inline discovery path), `enrichBusiness()`
   * still persists contacts, fingerprints, `business_opportunity_scores`, and
   * `business_health` into the Global Lead Pool, but defers `enqueueBusinessProcessing("score")`
   * until after post-enrichment channel/brand gates and `deliverLead()` succeed.
   */
  deferScoreEnqueue?: boolean;
  /** Optional dependency overrides for deterministic unit testing. */
  deps?: {
    db?: any;
    getBoss?: typeof getBoss;
    enrichBusiness?: (
      businessId: string,
      signal?: AbortSignal,
      options?: { requiredChannels?: string[]; deferScoreEnqueue?: boolean },
    ) => Promise<void>;
    selfClaimTimeoutMs?: number;
    waitTimeoutMs?: number;
    waitIntervalMs?: number;
  };
}

export interface ScoreBusinessDeps {
  db?: any;
  runEngineEnrich?: typeof runEngineEnrich;
  computeAndStoreOpportunityScores?: typeof computeAndStoreOpportunityScores;
  computeAndStoreBusinessHealth?: typeof computeAndStoreBusinessHealth;
  backfillLeadsBaselineScores?: typeof backfillLeadsBaselineScores;
  loadFreshBaselineScoresForBusiness?: typeof loadFreshBaselineScoresForBusiness;
  enqueueOpportunityAuditForBusiness?: typeof enqueueOpportunityAuditForBusiness;
  generateBackgroundOpportunityInsights?: typeof generateBackgroundOpportunityInsights;
  instagramCircuitBreaker?: InstagramScrapeCircuitBreaker;
  instagramGateConfig?: InstagramScrapeGateConfig;
  baselineFreshnessMs?: number;
  nowMs?: () => number;
  enableOpportunityIntelligence?: () => boolean;
  enableBackgroundAiInsights?: () => boolean;
  skipPidAdmission?: boolean;
  /** Optional PID admission hook for deterministic F4 unit testing. */
  acquirePidAdmission?: () => Promise<(() => void) | undefined>;
}

export interface HandleBusinessProcessingJobDeps {
  db?: any;
  getBoss?: typeof getBoss;
  enrichBusiness?: (businessId: string) => Promise<void>;
  scoreBusiness?: (businessId: string) => Promise<unknown>;
  staleRunningMs?: number;
  nowMs?: () => number;
  heartbeatIntervalMs?: number;
  maxScoreFollowupPasses?: number;
}

export interface PostDeliveryReconcileCursorState {
  /** Keyset cursor (`leads.id`) persisted across sweeps so terminal/active rows never starve later records. */
  lastLeadId: number;
}

const defaultPostDeliveryReconcileCursor: PostDeliveryReconcileCursorState = {
  lastLeadId: 0,
};

export function resetPostDeliveryReconcileCursorForTesting(): void {
  defaultPostDeliveryReconcileCursor.lastLeadId = 0;
}

export interface PostDeliveryReconcileDeps {
  db?: any;
  getBoss?: typeof getBoss;
  hasActiveJob?: (taskId: string, kind: ProcessingKind) => Promise<boolean>;
  nowMs?: () => number;
  staleRunningMs?: number;
  minQueuedAgeMs?: number;
  minLeadAgeMs?: number;
  leadLookbackMs?: number;
  maxTasks?: number;
  maxLeads?: number;
  maxLeadPages?: number;
  maxBusinessesPerSweep?: number;
  minAuditRetryCooldownMs?: number;
  cursorState?: PostDeliveryReconcileCursorState;
  enableOpportunityIntelligence?: () => boolean;
}

export interface PostDeliveryReconcileResult {
  orphanedQueuedDispatched: number;
  staleRunningReclaimed: number;
  orphanedLeadsEnqueued: number;
  leadPagesScanned: number;
  nextLeadCursorId: number;
  cursorWrapped: boolean;
}

/**
 * Checks pg-boss's durable queue table for an already-live (`created`, `retry`,
 * or `active`) job matching `taskId`. Only invoked on stale `queued` rows
 * (> STALE_QUEUED_BUSINESS_TASK_MS old), so normal discovery incurs 0 extra
 * queries. Fails open (`false`) only when pg-boss confirms zero live jobs, and
 * fails closed (`true`) if the inspection query itself cannot determine state
 * (except when pg-boss is unreachable, where the caller already handles send).
 */
async function defaultHasActiveBusinessProcessingJob(
  taskId: string,
  kind: ProcessingKind,
): Promise<boolean> {
  const queueName = kind === "enrich" ? QUEUES.businessEnrich : QUEUES.businessScore;
  try {
    const boss = (await getBoss()) as any;
    const db = boss?.db;
    if (db && typeof db.executeSql === "function") {
      const res = await db.executeSql(
        `SELECT 1 FROM pgboss.job
         WHERE name = $1
           AND state IN ('created', 'retry', 'active')
           AND data->>'taskId' = $2
         LIMIT 1`,
        [queueName, taskId],
      );
      return Array.isArray(res?.rows) && res.rows.length > 0;
    }
    return false;
  } catch {
    return false;
  }
}

export async function claimOrCreateProcessingTask(
  businessId: string,
  kind: ProcessingKind,
  deps: BusinessProcessingEnqueueDeps = {},
): Promise<{ id: string } | null> {
  const db = deps.db ?? supabaseAdmin;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const staleMs = deps.staleRunningMs ?? env.STALE_BUSINESS_TASK_TIMEOUT_MS;
  const staleQueuedMs = deps.staleQueuedMs ?? Math.max(STALE_QUEUED_BUSINESS_TASK_MS, staleMs * 3);
  const hasActiveJob = deps.hasActiveJob ?? defaultHasActiveBusinessProcessingJob;

  const { data: existing, error: fetchError } = await db
    .from("business_processing_tasks")
    .select("id, status, last_heartbeat_at, created_at, started_at, error")
    .eq("business_id", businessId)
    .eq("kind", kind)
    .maybeSingle();
  if (fetchError) throw fetchError;

  if (!existing) {
    const { data: inserted, error: insertError } = await db
      .from("business_processing_tasks")
      .insert({ business_id: businessId, kind })
      .select("id")
      .maybeSingle();
    if (insertError) {
      if (insertError.code === "23505") {
        // Lost a race with a concurrent enqueue for the same business+kind
        // (e.g. two discovery tasks discovering the same business at once)
        // — whoever landed the insert owns it now, defer to it.
        return claimOrCreateProcessingTask(businessId, kind, deps);
      }
      throw insertError;
    }
    return inserted; // brand new row — definitely needs a wake-up
  }

  // Heartbeat-based stale detection: a running task with an old heartbeat
  // belongs to a crashed worker — treat it as needing a fresh wake-up.
  const isStaleRunning =
    existing.status === "running" &&
    existing.last_heartbeat_at != null &&
    nowMs - Date.parse(existing.last_heartbeat_at) > staleMs;

  if (isStaleRunning) {
    const { data: reopened, error: staleUpdateErr } = await db
      .from("business_processing_tasks")
      .update({ status: "queued", error: "stale: assumed crashed worker", completed_at: null })
      .eq("id", existing.id)
      .eq("status", "running")
      .select("id")
      .maybeSingle();
    if (staleUpdateErr) throw staleUpdateErr;
    if (!reopened) return claimOrCreateProcessingTask(businessId, kind, deps);
    return reopened;
  }

  // P2 Zombie-Queued Recovery: a `queued` row left behind from a prior crash or
  // expired pg-boss job older than `staleQueuedMs` must NOT permanently block
  // future scoring/auditing. Verify no live pg-boss job exists, then atomically
  // stamp `started_at` via optimistic CAS so at most ONE caller re-dispatches.
  if (existing.status === "queued") {
    const refTs = Math.max(
      Date.parse(existing.created_at ?? "") || 0,
      Date.parse(existing.started_at ?? "") || 0,
      Date.parse(existing.last_heartbeat_at ?? "") || 0,
    );
    const isStaleQueued = refTs > 0 && nowMs - refTs > staleQueuedMs;
    if (!isStaleQueued) return null;

    const active = await hasActiveJob(existing.id, kind);
    if (active) return null;

    const reclaimIso = new Date(nowMs).toISOString();
    let reclaimQuery = db
      .from("business_processing_tasks")
      .update({
        status: "queued",
        started_at: reclaimIso,
        error: null,
        completed_at: null,
      })
      .eq("id", existing.id)
      .eq("status", "queued");

    reclaimQuery = existing.started_at
      ? reclaimQuery.eq("started_at", existing.started_at)
      : reclaimQuery.is("started_at", null);

    const { data: reclaimed, error: reclaimErr } = await reclaimQuery.select("id").maybeSingle();
    if (reclaimErr) throw reclaimErr;
    return reclaimed ?? null;
  }

  if (existing.status === "running") {
    // F3: If a `score` job is already running when another user delivers a lead
    // for the same business, stamp a durable recheck marker on the running row
    // so `handleBusinessProcessingJob` runs a follow-up pass after finishing
    // instead of silently dropping the newly delivered lead's backfill/audit.
    if (kind === "score") {
      if (existing.error === SCORE_RECHECK_REQUESTED_MARKER) {
        return null; // Already marked for a follow-up pass
      }
      const { data: marked, error: markErr } = await db
        .from("business_processing_tasks")
        .update({ error: SCORE_RECHECK_REQUESTED_MARKER })
        .eq("id", existing.id)
        .eq("status", "running")
        .select("id")
        .maybeSingle();
      if (markErr) throw markErr;
      if (!marked) {
        // Task finished or moved out of "running" concurrently — recheck immediately
        // so a newly-completed row gets cleanly reopened for the new lead.
        return claimOrCreateProcessingTask(businessId, kind, deps);
      }
    }
    return null;
  }

  // Cost Optimization Phase A (A1): When caller explicitly opts out of reopening
  // already-completed work (e.g. discovery ensuring background enrichment after
  // inline enrichment or for an already-enriched global business), leave completed
  // rows untouched instead of triggering a duplicate full website crawl.
  if (existing.status === "completed" && deps.reopenCompleted === false) {
    return null;
  }

  // "completed" or "failed" — reopen instead of leaving it permanently
  // satisfied by whatever finished it last time.
  const { data: reopened, error: updateError } = await db
    .from("business_processing_tasks")
    .update({ status: "queued", error: null, completed_at: null })
    .eq("id", existing.id)
    .eq("status", existing.status)
    .select("id")
    .maybeSingle();
  if (updateError) throw updateError;
  if (!reopened) return claimOrCreateProcessingTask(businessId, kind, deps); // status moved under us — recheck
  return reopened;
}


/** Persist first, then wake a specialised worker.  The row remains queued if
 * publishing fails, which makes this safe to replay from an operations job. */
export async function enqueueBusinessProcessing(
  businessId: string,
  kind: ProcessingKind,
  deps: BusinessProcessingEnqueueDeps = {},
): Promise<EnqueueBusinessProcessingOutcome> {
  const db = deps.db ?? supabaseAdmin;
  const task = await claimOrCreateProcessingTask(businessId, kind, deps);
  if (!task) {
    // Distinguish already_completed vs already_in_flight when reopenCompleted === false
    // so discovery callers know whether a downstream `score` job still needs scheduling.
    if (deps.reopenCompleted === false) {
      try {
        const { data: row } = await db
          .from("business_processing_tasks")
          .select("status")
          .eq("business_id", businessId)
          .eq("kind", kind)
          .maybeSingle();
        if (row?.status === "completed") return "already_completed";
      } catch {
        // Non-fatal fallback
      }
    }
    return "already_in_flight"; // already queued or running — no new wake-up needed
  }
  try {
    const boss = await (deps.getBoss ?? getBoss)();
    await boss.send(
      kind === "enrich" ? QUEUES.businessEnrich : QUEUES.businessScore,
      { taskId: task.id },
    );
    return "enqueued";
  } catch (err) {
    // F3: Persist a recoverable transient publish-failure marker on the durable
    // queued row so `reconcilePostDeliveryBusinessProcessing()` reliably re-dispatches
    // it once pg-boss recovers — without breaking inline discovery delivery.
    const errMsg = err instanceof Error ? err.message : String(err);
    try {
      await db
        .from("business_processing_tasks")
        .update({ error: `${QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX}${errMsg.slice(0, 200)}` })
        .eq("id", task.id)
        .eq("status", "queued");
    } catch {
      // Best-effort marker write; clean `error IS NULL` queued rows are also swept.
    }
    console.warn(`[enqueueBusinessProcessing] could not wake worker via pg-boss for task ${task.id} (${kind}):`, err);
    return "skipped";
  }
}

/**
 * Cost Optimization Phase A.1 (F3): Bounded, indexed, idempotent post-delivery
 * reconciliation sweep run periodically in `workers/index.ts`.
 *
 * Recovers three durable failure modes without full-table scans:
 *  1. Orphaned `queued` tasks (`idx_business_processing_claim` on `(status, kind, created_at)`)
 *     whose `boss.send()` failed or whose pg-boss job vanished (`!hasActiveJob`).
 *  2. Stale `running` tasks (`(status, last_heartbeat_at)` index from migration 017)
 *     abandoned by crashed workers after `STALE_BUSINESS_TASK_TIMEOUT_MS`.
 *  3. Recently delivered `leads` (bounded 24h tail, max 100 rows ordered by `id desc`)
 *     that are missing baseline score or Council audit status because the discovery
 *     process crashed between `deliverLead()` and `enqueueBusinessProcessing("score")`.
 */
export async function reconcilePostDeliveryBusinessProcessing(
  deps: PostDeliveryReconcileDeps = {},
): Promise<PostDeliveryReconcileResult> {
  const db = deps.db ?? supabaseAdmin;
  const resolveBoss = deps.getBoss ?? getBoss;
  const hasActiveJob = deps.hasActiveJob ?? defaultHasActiveBusinessProcessingJob;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const staleRunningMs = deps.staleRunningMs ?? env.STALE_BUSINESS_TASK_TIMEOUT_MS;
  const minQueuedAgeMs = deps.minQueuedAgeMs ?? BUSINESS_TASK_RECOVERY_MIN_AGE_MS;
  const minLeadAgeMs = deps.minLeadAgeMs ?? 2 * 60 * 1000;
  const leadLookbackMs = deps.leadLookbackMs ?? 24 * 60 * 60 * 1000;
  const maxTasks = deps.maxTasks ?? 100;
  const maxLeads = deps.maxLeads ?? 100;
  const maxLeadPages = Math.max(1, deps.maxLeadPages ?? 5);
  const maxBusinessesPerSweep = Math.max(1, deps.maxBusinessesPerSweep ?? 50);
  const minAuditRetryCooldownMs = deps.minAuditRetryCooldownMs ?? 5 * 60 * 1000;
  const cursorState = deps.cursorState ?? defaultPostDeliveryReconcileCursor;
  const oiEnabled = deps.enableOpportunityIntelligence
    ? deps.enableOpportunityIntelligence()
    : env.ENABLE_OPPORTUNITY_INTELLIGENCE;

  const result: PostDeliveryReconcileResult = {
    orphanedQueuedDispatched: 0,
    staleRunningReclaimed: 0,
    orphanedLeadsEnqueued: 0,
    leadPagesScanned: 0,
    nextLeadCursorId: cursorState.lastLeadId,
    cursorWrapped: false,
  };

  const nowIso = new Date(nowMs).toISOString();

  // ── 1. Orphaned queued tasks (failed boss.send or missing pg-boss job) ────
  const queuedCutoffIso = new Date(nowMs - minQueuedAgeMs).toISOString();
  const { data: queuedRows, error: queuedErr } = await db
    .from("business_processing_tasks")
    .select("id, business_id, kind, status, error, created_at, started_at")
    .eq("status", "queued")
    .in("kind", ["enrich", "score"])
    .lt("created_at", queuedCutoffIso)
    .order("created_at", { ascending: true })
    .limit(maxTasks);

  if (!queuedErr && Array.isArray(queuedRows) && queuedRows.length > 0) {
    const candidates = queuedRows.filter((row: any) =>
      isRecoverableOrphanedQueuedTask(row, nowMs, minQueuedAgeMs),
    );
    if (candidates.length > 0) {
      const boss = await resolveBoss();
      for (const task of candidates) {
        const active = await hasActiveJob(task.id, task.kind);
        if (active) continue;

        const dispatchMarker = `recovery-dispatched-at=${nowIso}; reason=orphaned_queued`;
        let claimQuery = db
          .from("business_processing_tasks")
          .update({ error: dispatchMarker, started_at: nowIso })
          .eq("id", task.id)
          .eq("status", "queued");
        claimQuery = task.error == null ? claimQuery.is("error", null) : claimQuery.eq("error", task.error);

        const { data: claimed, error: claimErr } = await claimQuery.select("id").maybeSingle();
        if (claimErr || !claimed) continue;

        const queueName = task.kind === "enrich" ? QUEUES.businessEnrich : QUEUES.businessScore;
        try {
          await boss.send(queueName, { taskId: task.id });
          result.orphanedQueuedDispatched += 1;
        } catch (sendErr) {
          // Restore previous marker so the next sweep retries cleanly
          await db
            .from("business_processing_tasks")
            .update({ error: task.error ?? `${QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX}sweep_retry`, started_at: task.started_at ?? null })
            .eq("id", task.id)
            .eq("status", "queued")
            .eq("error", dispatchMarker);
          console.warn(`[reconcilePostDelivery] boss.send failed for queued task ${task.id}:`, sendErr);
        }
      }
    }
  }

  // ── 2. Stale running tasks (crashed worker past STALE_BUSINESS_TASK_TIMEOUT_MS) ──
  const staleCutoffIso = new Date(nowMs - staleRunningMs).toISOString();
  const { data: staleRows, error: staleErr } = await db
    .from("business_processing_tasks")
    .select("id, business_id, kind, status, last_heartbeat_at")
    .eq("status", "running")
    .in("kind", ["enrich", "score"])
    .lt("last_heartbeat_at", staleCutoffIso)
    .order("last_heartbeat_at", { ascending: true })
    .limit(maxTasks);

  if (!staleErr && Array.isArray(staleRows) && staleRows.length > 0) {
    const boss = await resolveBoss();
    for (const task of staleRows) {
      if (!task.last_heartbeat_at) continue;
      const reclaimMarker = `recovery-dispatched-at=${nowIso}; reason=stale_running_reclaimed`;
      const { data: reclaimed, error: reclaimErr } = await db
        .from("business_processing_tasks")
        .update({
          status: "queued",
          started_at: nowIso,
          last_heartbeat_at: null,
          completed_at: null,
          error: reclaimMarker,
        })
        .eq("id", task.id)
        .eq("status", "running")
        .eq("last_heartbeat_at", task.last_heartbeat_at)
        .select("id")
        .maybeSingle();

      if (reclaimErr || !reclaimed) continue;

      const queueName = task.kind === "enrich" ? QUEUES.businessEnrich : QUEUES.businessScore;
      try {
        await boss.send(queueName, { taskId: task.id });
        result.staleRunningReclaimed += 1;
      } catch (sendErr) {
        await db
          .from("business_processing_tasks")
          .update({ error: `${QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX}stale_reclaim_publish_failed` })
          .eq("id", task.id)
          .eq("status", "queued")
          .eq("error", reclaimMarker);
        console.warn(`[reconcilePostDelivery] boss.send failed for stale running task ${task.id}:`, sendErr);
      }
    }
  }

  // ── 3. Recently delivered leads missing score/audit (crash after deliverLead) ──
  // Gate 4 starvation-proof design:
  //  - Scans oldest-first (`ORDER BY id ASC`) with a persistent advancing keyset
  //    cursor (`cursorState.lastLeadId`) across sweeps so permanently NULL,
  //    ineligible, or currently-active rows at the front can NEVER starve later
  //    eligible leads across repeated sweeps.
  //  - Excludes score-ineligible rows (`profession_slug IS NULL`) at the SQL level.
  //  - Batch-fetches `business_processing_tasks` via `.in("business_id", ...)`
  //    (1 query per page instead of 2N sequential queries).
  //  - Distinguishes recoverable audit-schedule errors (`AUDIT_SCHEDULE_RETRY_MARKER`)
  //    from terminal/completed records and counts `maxBusinessesPerSweep` only
  //    against genuinely actionable businesses.
  const minCreatedIso = new Date(nowMs - leadLookbackMs).toISOString();
  const maxCreatedIso = new Date(nowMs - minLeadAgeMs).toISOString();
  const seenBusinessIds = new Set<string>();
  let cursorId = Math.max(0, Number(cursorState.lastLeadId) || 0);
  let wrappedThisSweep = false;
  let reachedBatchCap = false;

  for (let page = 0; page < maxLeadPages && result.orphanedLeadsEnqueued < maxBusinessesPerSweep; page++) {
    let leadQuery = db
      .from("leads")
      .select("id, business_id, profession_slug, opportunity_score, opportunity_audit_status, created_at")
      .not("business_id", "is", null)
      .gte("created_at", minCreatedIso)
      .lte("created_at", maxCreatedIso);

    if (cursorId > 0) {
      leadQuery = leadQuery.gt("id", cursorId);
    }

    if (oiEnabled) {
      leadQuery = leadQuery.or(
        "and(opportunity_score.is.null,profession_slug.not.is.null),opportunity_audit_status.is.null",
      );
    } else {
      leadQuery = leadQuery.is("opportunity_score", null).not("profession_slug", "is", null);
    }

    const { data: pageLeads, error: leadsErr } = await leadQuery
      .order("id", { ascending: true })
      .limit(maxLeads);

    if (leadsErr || !Array.isArray(pageLeads)) break;
    result.leadPagesScanned += 1;

    if (pageLeads.length === 0) {
      if (cursorId > 0) {
        cursorId = 0;
        wrappedThisSweep = true;
      }
      break;
    }

    // Group eligible leads on this page in deterministic ascending lead-ID order,
    // recording each business's latest eligible lead timestamp and its first
    // lead ID on the page (so stopping at `maxBusinessesPerSweep` advances the
    // cursor strictly monotonically without skipping interleaved businesses).
    const latestLeadTsByBiz = new Map<string, number>();
    const firstLeadIdByBiz = new Map<string, number>();
    const orderedPageBizIds: string[] = [];

    for (const lead of pageLeads) {
      const leadId = Number(lead.id);
      if (!lead.business_id) continue;
      const needsScore = lead.opportunity_score == null && Boolean(lead.profession_slug);
      const needsAudit = oiEnabled && lead.opportunity_audit_status == null;
      if (!needsScore && !needsAudit) continue;
      if (seenBusinessIds.has(lead.business_id)) continue;

      const createdTs = lead.created_at ? Date.parse(lead.created_at) : 0;
      const prevTs = latestLeadTsByBiz.get(lead.business_id);
      if (prevTs === undefined) {
        orderedPageBizIds.push(lead.business_id);
        latestLeadTsByBiz.set(lead.business_id, createdTs);
        if (Number.isFinite(leadId)) {
          firstLeadIdByBiz.set(lead.business_id, leadId);
        }
      } else if (createdTs >= prevTs) {
        latestLeadTsByBiz.set(lead.business_id, createdTs);
      }
    }

    // Single batched task lookup for all candidate businesses on this page (zero N+1)
    const tasksByBiz = new Map<
      string,
      {
        enrich?: { status: string; completed_at: string | null; error: string | null };
        score?: { status: string; completed_at: string | null; error: string | null };
      }
    >();

    if (orderedPageBizIds.length > 0) {
      const { data: batchTasks, error: batchTasksErr } = await db
        .from("business_processing_tasks")
        .select("business_id, kind, status, completed_at, error")
        .in("business_id", orderedPageBizIds)
        .in("kind", ["enrich", "score"]);

      if (!batchTasksErr && Array.isArray(batchTasks)) {
        for (const t of batchTasks) {
          if (!t?.business_id) continue;
          const entry = tasksByBiz.get(t.business_id) ?? {};
          if (t.kind === "enrich") entry.enrich = t;
          else if (t.kind === "score") entry.score = t;
          tasksByBiz.set(t.business_id, entry);
        }
      }
    }

    let lastProcessedLeadIdInPage = cursorId;
    for (const businessId of orderedPageBizIds) {
      seenBusinessIds.add(businessId);
      const latestLeadTs = latestLeadTsByBiz.get(businessId) ?? 0;
      const bizTasks = tasksByBiz.get(businessId);
      const enrichTask = bizTasks?.enrich;
      const scoreTask = bizTasks?.score;

      // Active enrichment or scoring already in progress — skip without consuming dispatch cap
      if (enrichTask && (enrichTask.status === "queued" || enrichTask.status === "running")) {
        lastProcessedLeadIdInPage = Math.max(lastProcessedLeadIdInPage, firstLeadIdByBiz.get(businessId) ?? cursorId);
        continue;
      }
      if (scoreTask && (scoreTask.status === "queued" || scoreTask.status === "running")) {
        lastProcessedLeadIdInPage = Math.max(lastProcessedLeadIdInPage, firstLeadIdByBiz.get(businessId) ?? cursorId);
        continue;
      }

      // Idempotency guard vs recoverable audit-schedule error:
      // If `score` completed AFTER the latest lead was created, skip UNLESS
      // `score` recorded a recoverable `AUDIT_SCHEDULE_RETRY_MARKER` past cooldown.
      if (
        scoreTask &&
        scoreTask.status === "completed" &&
        scoreTask.completed_at &&
        Date.parse(scoreTask.completed_at) >= latestLeadTs
      ) {
        const hasRecoverableAuditErr =
          oiEnabled &&
          typeof scoreTask.error === "string" &&
          scoreTask.error.startsWith(AUDIT_SCHEDULE_RETRY_MARKER) &&
          nowMs - Date.parse(scoreTask.completed_at) >= minAuditRetryCooldownMs;
        if (!hasRecoverableAuditErr) {
          lastProcessedLeadIdInPage = Math.max(lastProcessedLeadIdInPage, firstLeadIdByBiz.get(businessId) ?? cursorId);
          continue;
        }
      }

      const outcome = await enqueueBusinessProcessing(businessId, "score", {
        db,
        getBoss: resolveBoss,
        nowMs: () => nowMs,
        staleRunningMs,
        hasActiveJob,
      });
      lastProcessedLeadIdInPage = Math.max(lastProcessedLeadIdInPage, firstLeadIdByBiz.get(businessId) ?? cursorId);
      if (outcome === "enqueued") {
        result.orphanedLeadsEnqueued += 1;
        if (result.orphanedLeadsEnqueued >= maxBusinessesPerSweep) {
          reachedBatchCap = true;
          break;
        }
      }
    }

    const pageLastId = Number(pageLeads[pageLeads.length - 1]?.id ?? cursorId);
    if (reachedBatchCap) {
      cursorId = Math.max(cursorId, lastProcessedLeadIdInPage);
      break;
    }

    if (pageLeads.length < maxLeads) {
      // Reached the end of the 24h window — wrap cursor back to 0 for next cycle
      cursorId = 0;
      wrappedThisSweep = true;
      break;
    }

    // Full page scanned without hitting end — advance persistent cursor to end of page
    cursorId = Math.max(cursorId, Number.isFinite(pageLastId) ? pageLastId : cursorId);
  }

  cursorState.lastLeadId = cursorId;
  result.nextLeadCursorId = cursorId;
  result.cursorWrapped = wrappedThisSweep;

  return result;
}


/**
 * Re-dispatch durable task rows that were left queued after the known
 * transient PID-admission guard rejected their subprocess. pg-boss exhausts
 * its own retries independently from business_processing_tasks, so without
 * this sweep a failed/expired queue job can leave a queued DB row forever.
 *
 * The narrow error prefix avoids retrying unrelated permanent errors.
 * Before publishing, the sweep atomically replaces the error string with a
 * dispatch marker. Since these queues use pg-boss's `standard` policy (which
 * does not dedupe queued jobs by singletonKey), this compare-and-set marker
 * prevents repeat sweeps from enqueueing the same durable task again. If
 * publishing fails, the original error is restored for the next sweep.
 */
export async function requeueAdmissionBlockedBusinessTasks(
  maxTasks = 500,
): Promise<{ candidates: number; enqueued: number }> {
  const cutoff = new Date(Date.now() - 60_000).toISOString();
  const { data, error } = await supabaseAdmin.from("business_processing_tasks")
    .select("id, kind, status, error, created_at")
    .eq("status", "queued")
    .in("kind", ["enrich", "score"])
    .like("error", `${ADMISSION_BLOCKED_TASK_ERROR_PREFIX}%`)
    .lt("created_at", cutoff)
    .order("created_at", { ascending: true })
    .limit(maxTasks);
  if (error) throw error;

  const nowMs = Date.now();
  const candidates = (data ?? []).filter((task) =>
    isRecoverableAdmissionBlockedTask(task, nowMs),
  );
  if (candidates.length === 0) return { candidates: 0, enqueued: 0 };

  const boss = await getBoss();
  let enqueued = 0;
  for (const task of candidates) {
    const previousError = task.error;
    // The SQL prefix filter should guarantee this, but fail closed if the row
    // changed after the query or if an unexpected value slipped through.
    if (!previousError?.startsWith(ADMISSION_BLOCKED_TASK_ERROR_PREFIX)) continue;

    const dispatchMarker =
      `recovery-dispatched-at=${new Date().toISOString()}; previous-error=${previousError}`;
    const { data: claimed, error: markerError } = await supabaseAdmin
      .from("business_processing_tasks")
      .update({ error: dispatchMarker })
      .eq("id", task.id)
      .eq("status", "queued")
      .eq("error", previousError)
      .select("id")
      .maybeSingle();
    if (markerError) throw markerError;
    if (!claimed) continue; // another sweep/worker changed this row first

    const queueName = task.kind === "enrich" ? QUEUES.businessEnrich : QUEUES.businessScore;
    try {
      const jobId = await boss.send(queueName, { taskId: task.id });
      if (jobId) enqueued++;
    } catch (sendError) {
      // Leave failed-to-publish rows eligible for the next sweep. Do not
      // overwrite a task that a worker has already claimed in the meantime.
      const { error: restoreError } = await supabaseAdmin
        .from("business_processing_tasks")
        .update({ error: previousError })
        .eq("id", task.id)
        .eq("status", "queued")
        .eq("error", dispatchMarker);
      if (restoreError) {
        console.error("[businessProcessing] failed to restore recovery marker", {
          taskId: task.id,
          message: restoreError.message,
        });
      }
      throw sendError;
    }
  }

  return { candidates: candidates.length, enqueued };
}

export async function handleBusinessProcessingJob(
  payload: BusinessProcessingPayload,
  deps: HandleBusinessProcessingJobDeps = {},
): Promise<void> {
  const db = deps.db ?? supabaseAdmin;
  const resolveBoss = deps.getBoss ?? getBoss;
  const runEnrich = deps.enrichBusiness ?? enrichBusiness;
  const runScore = deps.scoreBusiness ?? scoreBusiness;
  const staleMs = deps.staleRunningMs ?? env.STALE_BUSINESS_TASK_TIMEOUT_MS;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const heartbeatMs = deps.heartbeatIntervalMs ?? 15_000;
  const maxFollowupPasses = deps.maxScoreFollowupPasses ?? 3;

  const { data: task, error } = await db.from("business_processing_tasks").select("*").eq("id", payload.taskId).single();
  if (error) throw error;

  // Heartbeat-based stale re-claim: if this task is 'running' but its
  // heartbeat is older than STALE_BUSINESS_TASK_TIMEOUT_MS, the original
  // worker crashed — we may safely take it over.
  const isStale =
    task.status === "running" &&
    task.last_heartbeat_at != null &&
    nowMs() - Date.parse(task.last_heartbeat_at) > staleMs;

  let claimQuery = db.from("business_processing_tasks")
    .update({
      status: "running",
      attempts: (task.attempts ?? 0) + 1,
      started_at: new Date(nowMs()).toISOString(),
      last_heartbeat_at: new Date(nowMs()).toISOString(),
      error: null,
    })
    .eq("id", task.id)
    .in("status", isStale ? ["running"] : ["queued"]);

  if (isStale && task.last_heartbeat_at) {
    claimQuery = claimQuery.eq("last_heartbeat_at", task.last_heartbeat_at);
  }

  const { data: claimed } = await claimQuery.select("id").maybeSingle();
  if (!claimed) return;

  // Heartbeat pulse — updates last_heartbeat_at so stale-detector knows
  // this worker is still alive during a long enrichment crawl.
  const heartbeatInterval = setInterval(() => {
    db.from("business_processing_tasks")
      .update({ last_heartbeat_at: new Date(nowMs()).toISOString() })
      .eq("id", task.id)
      .then(() => {/* fire-and-forget */}, (e: unknown) => console.warn("[businessProcessing] heartbeat failed", e));
  }, heartbeatMs);

  try {
    if (task.kind === "enrich") {
      await runEnrich(task.business_id);
      clearInterval(heartbeatInterval);
      await db.from("business_processing_tasks")
        .update({ status: "completed", completed_at: new Date(nowMs()).toISOString(), last_heartbeat_at: null })
        .eq("id", task.id);
      return;
    }

    // F3: For `score` jobs, atomically complete ONLY when no concurrent lead
    // delivery stamped `SCORE_RECHECK_REQUESTED_MARKER` while we were running.
    // If another user received this business mid-run, clear the marker and run
    // a fast follow-up pass so their lead gets backfilled and audited immediately.
    for (let pass = 0; pass <= maxFollowupPasses; pass++) {
      const scoreOut = (await runScore(task.business_id)) as { auditScheduleFailed?: boolean } | void;
      const completionError =
        scoreOut && typeof scoreOut === "object" && scoreOut.auditScheduleFailed
          ? AUDIT_SCHEDULE_RETRY_MARKER
          : null;

      const { data: completedRow } = await db
        .from("business_processing_tasks")
        .update({
          status: "completed",
          completed_at: new Date(nowMs()).toISOString(),
          last_heartbeat_at: null,
          error: completionError,
        })
        .eq("id", task.id)
        .eq("status", "running")
        .is("error", null)
        .select("id")
        .maybeSingle();

      if (completedRow) {
        clearInterval(heartbeatInterval);
        return;
      }

      // Check whether a concurrent delivery requested a follow-up score pass
      const { data: clearedMarker } = await db
        .from("business_processing_tasks")
        .update({
          error: null,
          last_heartbeat_at: new Date(nowMs()).toISOString(),
        })
        .eq("id", task.id)
        .eq("status", "running")
        .eq("error", SCORE_RECHECK_REQUESTED_MARKER)
        .select("id")
        .maybeSingle();

      if (!clearedMarker) {
        // Row was moved/completed externally — exit cleanly
        clearInterval(heartbeatInterval);
        return;
      }

      if (pass >= maxFollowupPasses) {
        // Bounded follow-up cap reached: re-queue cleanly for another worker cycle
        clearInterval(heartbeatInterval);
        await db
          .from("business_processing_tasks")
          .update({
            status: "queued",
            error: null,
            started_at: new Date(nowMs()).toISOString(),
            last_heartbeat_at: null,
          })
          .eq("id", task.id)
          .eq("status", "running");
        try {
          const boss = await resolveBoss();
          await boss.send(QUEUES.businessScore, { taskId: task.id });
        } catch (requeueErr) {
          console.warn(`[handleBusinessProcessingJob] failed to re-queue follow-up score task ${task.id}:`, requeueErr);
        }
        return;
      }
    }
  } catch (err) {
    clearInterval(heartbeatInterval);
    // Resetting to queued lets pg-boss retry the same wake-up and leaves a
    // durable, inspectable record for a dispatcher if the process dies.
    await db.from("business_processing_tasks")
      .update({
        status: "queued",
        error: err instanceof Error ? err.message : String(err),
        last_heartbeat_at: null,
      })
      .eq("id", task.id);
    throw err;
  }
}

const ENRICH_WAIT_INTERVAL_MS = parseInt(process.env.MAST_ENRICH_WAIT_INTERVAL_MS || "200", 10);
const ENRICH_WAIT_TIMEOUT_MS = 20000;

/**
 * AUDIT FIX (Finding 4/5 — unbounded ensureEnriched self-claim stall):
 * enrichBusiness() spawns a Python subprocess via runEngineVerify() and
 * previously awaited it with no timeout and no AbortSignal at all. The
 * "wait for someone else" branch below already has a 20s deadline
 * (ENRICH_WAIT_TIMEOUT_MS), but the "I claim it myself and run it inline"
 * branch — the more common case, since ensureEnriched() is called almost
 * immediately after enqueueBusinessProcessing() fires off the async
 * business.enrich worker, typically before that worker has even polled and
 * claimed the row — had no bound whatsoever. Because this runs inside
 * handleDiscoveryTask's per-lead loop before the next heartbeat() call, a
 * single hung/slow website crawl here could silently stall the heartbeat
 * clock and eat most or all of pg-boss's own default job expire_in window
 * (15 minutes, confirmed against the installed pg-boss@10.1.5 source).
 * This timeout bounds that inline call the same way the "wait" branch is
 * already bounded.
 */
const ENRICH_SELF_CLAIM_TIMEOUT_MS = 20000;
const MAX_ENSURE_RECURSION_DEPTH = 1;

/**
 * Synchronously ensures a business has been through enrichment (website crawl/email extraction).
 *
 * Cost Optimization Phase A (A1/A2):
 *  - Returns a structured `EnsureEnrichedResult` so callers know with certainty
 *    whether inline enrichment genuinely completed (`enrichmentCompleted: true`)
 *    and therefore do NOT need to enqueue a duplicate `business.enrich` job.
 *  - When inline self-claimed enrichment times out or fails, resets the task row
 *    to `queued` AND immediately publishes a `business.enrich` recovery wake-up
 *    so the asynchronous recovery path is guaranteed without double-enqueueing
 *    on the success path.
 */
const NON_PRESERVABLE_DOWNGRADE_REASON_PREFIXES = [
  "owned_domain_unreachable",
  "restricted_non_general_role",
  "venue_operator_role",
  "third_party_marketplace_portal",
  "free_provider_on_non_tenant_website",
  "context_flagged_",
];

/**
 * Merges prior and newly-evaluated `field_provenance` entries without allowing
 * stale `verified` statuses to mask real reachability failures or hardened
 * ownership/role policy downgrades.
 */
export function keepStrongerProvenanceEntry(
  field: "email" | "phone" | "instagram" | "website" | "address",
  prev: Json | undefined,
  nextEntry: Record<string, unknown>,
): Json {
  if (prev && typeof prev === "object" && !Array.isArray(prev)) {
    const prevObj = prev as Record<string, unknown>;
    const prevVal = typeof prevObj.value === "string" ? prevObj.value.trim().toLowerCase() : "";
    const nextVal = typeof nextEntry.value === "string" ? nextEntry.value.trim().toLowerCase() : "";
    const prevStatus = typeof prevObj.status === "string" ? prevObj.status : "";
    const nextStatus = typeof nextEntry.status === "string" ? nextEntry.status : "";
    const nextReason = typeof nextEntry.reason === "string" ? nextEntry.reason : "";

    const isExplicitPolicyOrReachabilityDowngrade =
      NON_PRESERVABLE_DOWNGRADE_REASON_PREFIXES.some((prefix) => nextReason.startsWith(prefix)) ||
      (field === "website" && nextReason === "owned_domain_unreachable");

    // Preserve prior `verified` ONLY when the same value became `unverified` due
    // to missing context on a partial refresh — NEVER when the site is explicitly
    // unreachable or fails hardened ownership/role rules.
    if (
      prevVal &&
      prevVal === nextVal &&
      prevStatus === "verified" &&
      nextStatus === "unverified" &&
      !isExplicitPolicyOrReachabilityDowngrade
    ) {
      return prev;
    }
  }
  return toJson(nextEntry);
}

export async function ensureEnriched(
  businessId: string,
  options?: EnsureEnrichedOptions & { _recursionDepth?: number },
): Promise<EnsureEnrichedResult> {
  const db = options?.deps?.db ?? supabaseAdmin;
  const resolveBoss = options?.deps?.getBoss ?? getBoss;
  const runEnrich = options?.deps?.enrichBusiness ?? enrichBusiness;
  const selfClaimTimeoutMs = options?.deps?.selfClaimTimeoutMs ?? ENRICH_SELF_CLAIM_TIMEOUT_MS;
  const waitTimeoutMs = options?.deps?.waitTimeoutMs ?? ENRICH_WAIT_TIMEOUT_MS;
  const waitIntervalMs = options?.deps?.waitIntervalMs ?? ENRICH_WAIT_INTERVAL_MS;

  // Fast path: if the business in the database already has all requested channels,
  // passes ownership/country/reachability verification (not merely legacy regex
  // syntax), and has no persisted address conflict, return immediately without
  // waiting or running redundant enrichment.
  if (options?.requiredChannels && options.requiredChannels.length > 0) {
    const { data: existingBiz } = await db
      .from("businesses")
      .select("id, name, email, phone, website, instagram, country_code, address, field_provenance, signals")
      .eq("id", businessId)
      .maybeSingle();
    if (existingBiz) {
      const cachedReachable = deriveWebsiteReachable(existingBiz.signals as Record<string, unknown> | undefined);
      const addrConflicting =
        ((existingBiz.field_provenance as Record<string, any> | null | undefined)?.address?.status) === "conflicting";
      const allSatisfied =
        !addrConflicting &&
        channelsSatisfied(
          {
            ...existingBiz,
            website_reachable: cachedReachable ?? null,
          },
          options.requiredChannels,
          "all",
          {
            countryCode: existingBiz.country_code,
          },
        );
      if (allSatisfied) {
        return {
          status: "already_satisfied",
          enrichmentCompleted: false,
          ranInline: false,
          recoveryEnqueued: false,
        };
      }
    }
  }

  let { data: task, error } = await db.from("business_processing_tasks")
    .select("id, status, attempts, last_heartbeat_at").eq("business_id", businessId).eq("kind", "enrich").maybeSingle();
  if (error) throw error;
  if (!task) {
    const created = await claimOrCreateProcessingTask(businessId, "enrich", { db });
    if (!created) {
      return {
        status: "incomplete",
        enrichmentCompleted: false,
        ranInline: false,
        recoveryEnqueued: false,
      };
    }
    const { data: createdTask, error: refetchErr } = await db.from("business_processing_tasks")
      .select("id, status, attempts, last_heartbeat_at").eq("id", created.id).maybeSingle();
    if (refetchErr) throw refetchErr;
    task = createdTask;
  }
  if (!task) {
    return {
      status: "incomplete",
      enrichmentCompleted: false,
      ranInline: false,
      recoveryEnqueued: false,
    };
  }
  if (task.status === "completed") {
    return {
      status: "completed",
      enrichmentCompleted: true,
      ranInline: false,
      recoveryEnqueued: false,
    };
  }

  // If the task was previously left in 'running' by a crashed process / previous run without heartbeat:
  const isStaleRunning =
    task.status === "running" &&
    (!task.last_heartbeat_at || Date.now() - new Date(task.last_heartbeat_at).getTime() > 45000);

  const claimFilter: Array<"queued" | "running"> = isStaleRunning ? ["queued", "running"] : ["queued"];

  const { data: claimed } = await db.from("business_processing_tasks")
    .update({ status: "running", attempts: (task.attempts ?? 0) + 1, started_at: new Date().toISOString(), last_heartbeat_at: new Date().toISOString(), error: null })
    .eq("id", task.id).in("status", claimFilter).select("id, attempts").maybeSingle();

  if (claimed) {
    // AUDIT FIX (Finding 4/5): bound this inline call so it can't stall the
    // caller (handleDiscoveryTask's per-lead loop) indefinitely — see
    // ENRICH_SELF_CLAIM_TIMEOUT_MS above.
    const timeoutController = new AbortController();
    const timeoutHandle = setTimeout(() => timeoutController.abort(), selfClaimTimeoutMs);
    try {
      await runEnrich(businessId, timeoutController.signal, {
        requiredChannels: options?.requiredChannels,
        deferScoreEnqueue: options?.deferScoreEnqueue,
      });
      await db.from("business_processing_tasks").update({ status: "completed", completed_at: new Date().toISOString(), last_heartbeat_at: null }).eq("id", claimed.id);
      return {
        status: "completed",
        enrichmentCompleted: true,
        ranInline: true,
        recoveryEnqueued: false,
      };
    } catch (err) {
      const timedOut = timeoutController.signal.aborted;
      const message = timedOut
        ? `ensureEnriched self-claim timed out after ${selfClaimTimeoutMs}ms`
        : err instanceof Error ? err.message : String(err);
      await db.from("business_processing_tasks").update({ status: "queued", error: message, last_heartbeat_at: null }).eq("id", claimed.id);

      // Phase A (A1): Inline enrichment did NOT complete — wake the async
      // `business.enrich` worker so the queued task is recovered cleanly.
      let recoveryEnqueued = false;
      try {
        const boss = await resolveBoss();
        await boss.send(QUEUES.businessEnrich, { taskId: claimed.id });
        recoveryEnqueued = true;
      } catch (wakeErr) {
        console.warn(`[ensureEnriched] failed to wake async recovery for task ${claimed.id}:`, wakeErr);
      }

      if (!timedOut) throw err;
      // Timed out: task is back in "queued" and recovery was dispatched to the
      // async business.enrich worker without stalling this discovery task's heartbeat.
      return {
        status: "timed_out",
        enrichmentCompleted: false,
        ranInline: false,
        recoveryEnqueued,
      };
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  // Someone else already owns this task — wait for them rather than racing.
  const deadline = Date.now() + waitTimeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, waitIntervalMs));
    const { data: current } = await db.from("business_processing_tasks").select("status").eq("id", task.id).maybeSingle();
    if (!current) {
      return {
        status: "incomplete",
        enrichmentCompleted: false,
        ranInline: false,
        recoveryEnqueued: false,
      };
    }
    if (current.status === "completed") {
      return {
        status: "completed",
        enrichmentCompleted: true,
        ranInline: false,
        recoveryEnqueued: false,
      };
    }
    if (current.status === "queued") {
      const depth = options?._recursionDepth ?? 0;
      if (depth >= MAX_ENSURE_RECURSION_DEPTH) {
        return {
          status: "timed_out",
          enrichmentCompleted: false,
          ranInline: false,
          recoveryEnqueued: false,
        };
      }
      return ensureEnriched(businessId, { ...options, _recursionDepth: depth + 1 });
    }
  }

  return {
    status: "timed_out",
    enrichmentCompleted: false,
    ranInline: false,
    recoveryEnqueued: false,
  };
}

/**
 * Synchronously ensures a business has been through the intelligence pass (Instagram crawl/AI caching).
 */
export async function ensureIntelligence(businessId: string, _recursionDepth: number = 0): Promise<void> {
  let { data: task, error } = await supabaseAdmin.from("business_processing_tasks")
    .select("id, status, attempts").eq("business_id", businessId).eq("kind", "score").maybeSingle();
  if (error) throw error;
  if (!task) {
    const created = await claimOrCreateProcessingTask(businessId, "score");
    if (!created) return;
    const { data: createdTask, error: refetchErr } = await supabaseAdmin.from("business_processing_tasks")
      .select("id, status, attempts").eq("id", created.id).maybeSingle();
    if (refetchErr) throw refetchErr;
    task = createdTask;
  }
  if (!task || task.status === "completed") return; // nothing pending, or already done

  const { data: claimed } = await supabaseAdmin.from("business_processing_tasks")
    .update({ status: "running", attempts: (task.attempts ?? 0) + 1, started_at: new Date().toISOString(), last_heartbeat_at: new Date().toISOString(), error: null })
    .eq("id", task.id).eq("status", "queued").select("id, attempts").maybeSingle();

  if (claimed) {
    try {
      await scoreBusiness(businessId);
      await supabaseAdmin.from("business_processing_tasks").update({ status: "completed", completed_at: new Date().toISOString(), last_heartbeat_at: null }).eq("id", claimed.id);
    } catch (err) {
      await supabaseAdmin.from("business_processing_tasks").update({ status: "queued", error: err instanceof Error ? err.message : String(err), last_heartbeat_at: null }).eq("id", claimed.id);
      throw err;
    }
    return;
  }

  // Someone else already owns this task — wait for them rather than racing.
  const deadline = Date.now() + ENRICH_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, ENRICH_WAIT_INTERVAL_MS));
    const { data: current } = await supabaseAdmin.from("business_processing_tasks").select("status").eq("id", task.id).maybeSingle();
    if (!current || current.status === "completed") return;
    if (current.status === "queued") {
      if (_recursionDepth >= MAX_ENSURE_RECURSION_DEPTH) return;
      return ensureIntelligence(businessId, _recursionDepth + 1);
    }
  }
}

async function enrichBusiness(
  businessId: string,
  signal?: AbortSignal,
  options?: { requiredChannels?: string[]; deferScoreEnqueue?: boolean },
): Promise<void> {
  return trackActiveEnrichment(async () => {
    const { data: business, error } = await supabaseAdmin.from("businesses")
      .select(
        "name, category, email, phone, website, instagram, facebook, linkedin, emails, phones, field_provenance, has_photos, reviews_count, reviews_rating, is_disqualified, country_code, address, seo, blog, signals, website_is_weak, ssl_valid, load_time_ms",
      )
      .eq("id", businessId).single();
    if (error) throw error;

    const knownChannels: string[] = [];
    if (isValidPhoneForCountry(business.phone, business.country_code)) knownChannels.push("phone");
    if (
      isValidEmail(business.email) &&
      isChannelEvidenceAcceptable(
        verifyEmailForBusiness({
          email: business.email,
          businessName: business.name,
          website: business.website,
        }),
      )
    ) {
      knownChannels.push("email");
    }
    if (
      resolveInstagramToPersist(null, business.instagram) &&
      isChannelEvidenceAcceptable(
        verifyInstagramForBusiness({
          instagram: business.instagram,
          businessName: business.name,
          website: business.website,
        }),
      )
    ) {
      knownChannels.push("instagram");
    }

    // Milestone 2: Engine 2.0's WebsiteWorker/ContactWorker/MergeWorker/ScoringWorker
    // replace the V1 SiteCrawler path runEngineVerify() used to drive here.
    let site: any = {};
    if (business.website) {
      // P0 — SHARED LIVE PID ADMISSION: one runEngineEnrich() call here is
      // exactly the ONE subprocess env.ENRICHMENT_PIDS_PER_WORKER is
      // calibrated against (see that env var's own doc comment) — gate
      // right at this spawn point, re-checking REAL live pids.current
      // shared with the area-worker admission above, rather than trusting
      // only the static businessEnrichConcurrency batchSize measured once
      // at worker startup.
      let admissionRelease;
      const admission = trySharedPidAdmission(env.ENRICHMENT_PIDS_PER_WORKER, "enrichment");
      if (admission.granted) {
        admissionRelease = admission.release;
      } else {
        admissionRelease = await acquireSharedPidAdmissionBlocking(env.ENRICHMENT_PIDS_PER_WORKER, "enrichment", { signal, pollMs: 150 });
      }
      const enrichT0 = Date.now();
      try {
        site = (await runEngineEnrich(
          {
            id: businessId,
            pipeline_id: businessId,
            name: business.name,
            category: business.category ?? undefined,
            website: business.website,
            phone: business.phone ?? undefined,
            email: business.email ?? undefined,
            existing_instagram: business.instagram ?? undefined,
            facebook: business.facebook ?? undefined,
            linkedin: business.linkedin ?? undefined,
            has_photos: business.has_photos ?? undefined,
            reviews_count: business.reviews_count ?? undefined,
            reviews_rating: business.reviews_rating ?? undefined,
            is_disqualified: business.is_disqualified ?? undefined,
            country: business.country_code ?? undefined,
            address: business.address ?? undefined,
            seo: isJsonObject(business.seo) ? (business.seo as Record<string, unknown>) : undefined,
            blog: isJsonObject(business.blog) ? (business.blog as Record<string, unknown>) : undefined,
            signals: isJsonObject(business.signals) ? (business.signals as Record<string, unknown>) : undefined,
            known_channels: knownChannels.length > 0 ? knownChannels : undefined,
            required_channels: options?.requiredChannels,
            skip_instagram_worker: true,
            defer_scoring: Boolean(options?.deferScoreEnqueue),
          },
          signal,
        )) || {};
      } finally {
        recordSubprocessExecution("website_enrich", Date.now() - enrichT0);
        admissionRelease?.();
      }
    }

    // Audit Broken #3 fix + Lead Quality Overhaul (ownership & cross-source verification)
    const safeSite = site || {};
    const emailContextRoles: Record<string, string> =
      safeSite.email_context_roles && typeof safeSite.email_context_roles === "object"
        ? (safeSite.email_context_roles as Record<string, string>)
        : {};
    const emailProvMap: Record<string, string> =
      safeSite.email_provenance && typeof safeSite.email_provenance === "object"
        ? (safeSite.email_provenance as Record<string, string>)
        : {};

    const rawSiteEmails: string[] = Array.from(
      new Set(
        [safeSite.email, ...(Array.isArray(safeSite.emails) ? safeSite.emails : [])]
          .filter((e: unknown): e is string => typeof e === "string" && isValidEmail(e))
          .map((e) => e.trim().toLowerCase()),
      ),
    );
    const verifiedSiteEmailCandidates = rawSiteEmails.map((addr) => ({
      email: addr,
      evidence: verifyEmailForBusiness({
        email: addr,
        businessName: business.name,
        website: safeSite.final_url || business.website,
        source: emailProvMap[addr] ?? safeSite.email_source ?? null,
        contextRole: emailContextRoles[addr] ?? null,
      }),
    }));
    const existingEmailValid = isValidEmail(business.email);
    const existingEmailEvidence = existingEmailValid
      ? verifyEmailForBusiness({
          email: business.email,
          businessName: business.name,
          website: safeSite.final_url || business.website,
          source: "existing_record",
        })
      : null;
    const acceptableEmailPick = verifiedSiteEmailCandidates
      .filter((c) => isChannelEvidenceAcceptable(c.evidence))
      .sort((a, b) => b.evidence.confidence - a.evidence.confidence)[0];
    const fallbackEmailPick = verifiedSiteEmailCandidates[0];
    // Never downgrade an already-verified stored email with weaker incoming evidence.
    const shouldReplaceEmail = Boolean(
      acceptableEmailPick &&
      (
        !existingEmailEvidence ||
        !isChannelEvidenceAcceptable(existingEmailEvidence) ||
        acceptableEmailPick.evidence.confidence >= existingEmailEvidence.confidence
      ),
    );
    const siteEmail = shouldReplaceEmail ? acceptableEmailPick?.email : undefined;
    const siteEmails = verifiedSiteEmailCandidates
      .filter((c) => c.evidence.status !== "invalid" && c.evidence.status !== "conflicting")
      .map((c) => c.email);

    const rawSitePhone = isValidPhoneForCountry(safeSite.phone, business.country_code) ? safeSite.phone : undefined;
    const sitePhones = (safeSite.phones ?? []).filter((phone: any) => isValidPhoneForCountry(phone, business.country_code));

    // Preserve authoritative Google Maps branch phone when valid — NEVER overwrite
    // a branch's Maps phone with a conflicting or corporate website phone.
    const existingMapsPhoneValid = isValidPhoneForCountry(business.phone, business.country_code);
    const sitePhoneToPersist = existingMapsPhoneValid ? business.phone : rawSitePhone;

    // Evaluate all Instagram candidates from the website for business-identity affinity.
    // A newly verified business-owned Instagram replaces a missing OR conflicting legacy handle,
    // while an unrelated handle (e.g. template client / photographer) is never persisted as primary.
    const rawIgCandidates: string[] = Array.from(
      new Set(
        [safeSite.instagram, ...(Array.isArray(safeSite.instagram_candidates) ? safeSite.instagram_candidates : [])]
          .filter((u: unknown): u is string => typeof u === "string" && u.trim().length > 0),
      ),
    );
    const evaluatedIgCandidates = rawIgCandidates.map((url) => ({
      url,
      evidence: verifyInstagramForBusiness({
        instagram: url,
        businessName: business.name,
        website: safeSite.final_url || business.website,
        source: safeSite.instagram_source ?? "website",
        instagramExternalWebsite: safeSite.instagram_external_website ?? null,
      }),
    }));
    const acceptableIgPick = evaluatedIgCandidates
      .filter((c) => isChannelEvidenceAcceptable(c.evidence))
      .sort((a, b) => b.evidence.confidence - a.evidence.confidence)[0];
    const existingIgEvidence = verifyInstagramForBusiness({
      instagram: business.instagram,
      businessName: business.name,
      website: safeSite.final_url || business.website,
    });
    const siteInstagram = acceptableIgPick
      ? isChannelEvidenceAcceptable(existingIgEvidence)
        ? resolveInstagramToPersist(business.instagram, acceptableIgPick.evidence.normalizedValue)
        : acceptableIgPick.evidence.normalizedValue
      : null;

    const websiteAddresses: string[] = Array.isArray(safeSite.website_addresses)
      ? safeSite.website_addresses.filter((a: unknown): a is string => typeof a === "string" && a.trim().length > 0)
      : [];
    const multiLocationHint =
      safeSite.contact_page_hint === "locations" ||
      websiteAddresses.length >= 2 ||
      sitePhones.length >= 2;

    // Audit the ACTUAL persisted values (never overwrite a verified stored email/IG's
    // provenance with an unrelated rejected candidate found during re-crawl).
    const existingEmailIsAcceptable = Boolean(existingEmailEvidence && isChannelEvidenceAcceptable(existingEmailEvidence));
    const chosenEmailForAudit =
      siteEmail ?? (existingEmailIsAcceptable ? business.email : (fallbackEmailPick?.email ?? business.email));
    const chosenEmailSource = chosenEmailForAudit
      ? (emailProvMap[chosenEmailForAudit.toLowerCase()] ?? safeSite.email_source ?? (chosenEmailForAudit === business.email ? "existing_record" : "website"))
      : null;
    const chosenEmailCtxRole = chosenEmailForAudit ? emailContextRoles[chosenEmailForAudit.toLowerCase()] ?? null : null;
    const existingIgIsAcceptable = isChannelEvidenceAcceptable(existingIgEvidence);
    const chosenIgForAudit =
      siteInstagram ?? (existingIgIsAcceptable ? business.instagram : (evaluatedIgCandidates[0]?.url ?? business.instagram));

    const verificationBundle = evaluateLeadContactVerification({
      name: business.name,
      email: chosenEmailForAudit,
      emailSource: chosenEmailSource,
      emailContextRole: chosenEmailCtxRole,
      mapsPhone: business.phone,
      websitePhone: rawSitePhone,
      websitePhones: sitePhones,
      instagram: chosenIgForAudit,
      instagramSource: safeSite.instagram_source ?? (chosenIgForAudit === business.instagram ? "existing_record" : "website"),
      instagramExternalWebsite: safeSite.instagram_external_website ?? null,
      website: business.website,
      websiteSource: "google_maps",
      websiteReachable: typeof safeSite.website_reachable === "boolean" ? safeSite.website_reachable : null,
      finalUrl: safeSite.final_url ?? null,
      mapsAddress: business.address,
      websiteAddresses,
      countryCode: business.country_code,
      isMultiLocationHint: multiLocationHint,
    });

    const provenance: Record<string, Json | undefined> = isJsonObject(business.field_provenance) ? { ...business.field_provenance } : {};

    provenance["email"] = keepStrongerProvenanceEntry("email", provenance["email"], {
      ...verificationBundle.email,
      method: "contact_worker",
    });
    provenance["phone"] = keepStrongerProvenanceEntry("phone", provenance["phone"], {
      ...verificationBundle.phone,
      method: existingMapsPhoneValid ? "google_maps" : "contact_worker",
    });
    provenance["instagram"] = keepStrongerProvenanceEntry("instagram", provenance["instagram"], {
      ...verificationBundle.instagram,
      method: "contact_worker",
    });
    provenance["website"] = keepStrongerProvenanceEntry("website", provenance["website"], {
      ...verificationBundle.website,
      method: "website_worker",
    });
    provenance["address"] = keepStrongerProvenanceEntry("address", provenance["address"], {
      ...verificationBundle.address,
      method: "cross_source_address_check",
    });

    const currentSignals = isJsonObject(business.signals) ? { ...business.signals } : {};
    const nextTechStack =
      site.tech_stack && typeof site.tech_stack === "object"
        ? { ...site.tech_stack, ...(site.detected_platform ? { detected_platform: site.detected_platform } : {}) }
        : site.detected_platform
          ? { detected_platform: site.detected_platform, cms: site.detected_platform }
          : currentSignals.tech_stack;
    const nextGrowthSignals =
      site.growth_signals && typeof site.growth_signals === "object" && Object.keys(site.growth_signals).length > 0
        ? site.growth_signals
        : currentSignals.growth_signals;
    const contactAudit =
      site.homepage_fetch_failed !== undefined ||
      site.contact_page_fetch_failed !== undefined ||
      site.instagram_invalid_candidate_seen !== undefined
        ? {
            homepage_fetch_failed: site.homepage_fetch_failed ?? null,
            contact_page_fetch_failed: site.contact_page_fetch_failed ?? null,
            secondary_page_fetch_failed: site.secondary_page_fetch_failed ?? null,
            secondary_fallback_fetch_failed: site.secondary_fallback_fetch_failed ?? null,
            mailto_extracted: site.mailto_extracted ?? null,
            tel_extracted: site.tel_extracted ?? null,
            instagram_source: site.instagram_source ?? null,
            instagram_invalid_candidate_seen: site.instagram_invalid_candidate_seen ?? null,
            contact_page_hint: site.contact_page_hint ?? null,
            fetch_duration: site.fetch_duration ?? null,
            email_count: site.email_count ?? 0,
            phone_count: site.phone_count ?? 0,
            instagram_found: site.instagram_found ?? false,
            pages_discovered: site.pages_discovered ?? 0,
            pages_fetched: site.pages_fetched ?? 0,
            static_extraction_attempted: site.static_extraction_attempted ?? false,
            static_extraction_yield: site.static_extraction_yield ?? false,
            rendering_fallback_triggered: site.rendering_fallback_triggered ?? false,
            rendering_fallback_yield: site.rendering_fallback_yield ?? false,
            website_title: typeof safeSite.title === "string" ? safeSite.title.slice(0, 200) : null,
            website_description: typeof safeSite.meta_description === "string" ? safeSite.meta_description.slice(0, 300) : null,
            website_addresses: websiteAddresses.length > 0 ? websiteAddresses : undefined,
          }
        : undefined;
    const nextWebsiteReachable = deriveWebsiteReachable(contactAudit ? { contact_audit: contactAudit } : undefined, site.website_reachable);
    const nextSignals =
      nextTechStack !== undefined || nextGrowthSignals !== undefined || contactAudit !== undefined || nextWebsiteReachable !== undefined || Object.keys(currentSignals).length > 0
        ? toJson({
            ...currentSignals,
            ...(nextWebsiteReachable !== undefined ? { website_reachable: nextWebsiteReachable } : {}),
            ...(nextTechStack !== undefined ? { tech_stack: nextTechStack } : {}),
            ...(nextGrowthSignals !== undefined ? { growth_signals: nextGrowthSignals } : {}),
            ...(contactAudit !== undefined ? { contact_audit: contactAudit } : {}),
          })
        : undefined;

    // Phase 7.2: Generate canonical fingerprints from all newly discovered contact points
    const newFingerprints = generateEnrichmentFingerprints({
      email: siteEmail,
      emails: siteEmails,
      phone: sitePhoneToPersist,
      phones: sitePhones,
      instagram: siteInstagram,
      facebook: site.facebook,
    });

    // Phase 7.2: Atomic database synchronization of contact data, arrays, and fingerprints
    const { data: syncData, error: syncError } = await callSyncBusinessEnrichmentFingerprints(
      supabaseAdmin,
      {
        p_business_id: businessId,
        p_email: siteEmail || null,
        p_emails: siteEmails,
        p_phone: sitePhoneToPersist || null,
        p_phones: sitePhones,
        p_instagram: siteInstagram || null,
        p_facebook: site.facebook || null,
        p_linkedin: site.linkedin || null,
        p_fingerprints: newFingerprints,
        p_field_provenance: provenance,
        p_signals: nextSignals,
        p_website_is_weak: site.website_is_weak ?? null,
        p_ssl_valid: site.ssl_valid ?? null,
        p_load_time_ms: site.load_time_ms ?? null,
        p_seo: site.seo && typeof site.seo === "object" ? toJson(site.seo) : null,
        p_blog: site.blog && typeof site.blog === "object" ? toJson(site.blog) : null,
      },
    );

    if (syncError) {
      console.error(`[enrichBusiness] sync_business_enrichment_fingerprints failed for ${businessId}:`, syncError);
      throw new Error(
        `[enrichBusiness] sync_business_enrichment_fingerprints failed for ${businessId}: ${syncError.message || syncError}`,
      );
    }

    console.log(
      `[candidate-audit][${businessId}] stage=node_enrich_complete ` +
      `email=${Boolean(siteEmail || business.email)}(${verificationBundle.email.status}) ` +
      `phone=${Boolean(sitePhoneToPersist || business.phone)}(${verificationBundle.phone.status}) ` +
      `instagram=${Boolean(siteInstagram || business.instagram)}(${verificationBundle.instagram.status}) ` +
      `address=${verificationBundle.address.status} ` +
      `homepage_fetch_failed=${site.homepage_fetch_failed ?? false} ` +
      `contact_page_fetch_failed=${site.contact_page_fetch_failed ?? false}`
    );

    // Validation
    const validation = validateLead({
      name: business.name,
      email: siteEmail || business.email,
      phone: sitePhoneToPersist || business.phone,
      website: business.website,
      instagram: siteInstagram || business.instagram,
    });
    if (!validation.valid) {
      console.log(`[enrichBusiness] businessId=${businessId} failed validation: ${validation.reason} — dropping`);
      return;
    }

    // Persist shared Layer-1 website evidence snapshot for Council reuse (24h TTL)
    // ONLY when homepage_html was fetched, reachable, and yields inspectable content
    // (`websiteAccess === "reachable"`). Never cache empty/blocked/failed fetches as proof.
    if (
      typeof safeSite.homepage_html === "string" &&
      safeSite.homepage_html.length > 0 &&
      safeSite.website_reachable === true &&
      business.website
    ) {
      try {
        const httpSnapshot = extractWebsiteSignalsFromHtml(
          safeSite.homepage_html,
          safeSite.final_url || business.website,
          typeof safeSite.http_status === "number" ? safeSite.http_status : 200,
        );
        const nowIso = new Date().toISOString();
        const expiresIso = new Date(Date.now() + MAX_EVIDENCE_FRESHNESS_MS).toISOString();
        const bundle = buildEvidenceBundle(
          {
            id: businessId,
            name: business.name,
            category: business.category,
            address: business.address,
            website: business.website,
            website_is_weak: safeSite.website_is_weak ?? business.website_is_weak ?? null,
            ssl_valid: safeSite.ssl_valid ?? business.ssl_valid ?? null,
            load_time_ms: safeSite.load_time_ms ?? business.load_time_ms ?? null,
            seo: (safeSite.seo && typeof safeSite.seo === "object" ? safeSite.seo : business.seo) as Record<string, unknown> | null,
            blog: (safeSite.blog && typeof safeSite.blog === "object" ? safeSite.blog : business.blog) as Record<string, unknown> | null,
            signals: (nextSignals ?? currentSignals) as Record<string, unknown> | null,
            reviews_rating: business.reviews_rating,
            reviews_count: business.reviews_count,
            has_photos: business.has_photos,
            instagram: siteInstagram || business.instagram,
            facebook: safeSite.facebook || business.facebook,
            linkedin: safeSite.linkedin || business.linkedin,
            email: siteEmail || business.email,
            phone: sitePhoneToPersist || business.phone,
            is_disqualified: business.is_disqualified,
          },
          {
            httpSnapshot: {
              ...httpSnapshot,
              evidenceSourceUrl: httpSnapshot.finalUrl ?? business.website,
              usedRootDomainFallback: false,
            },
            collectedAt: nowIso,
          },
        );
        if (bundle.websiteAccess === "reachable") {
          await (supabaseAdmin as any).from("business_evidence_snapshots").upsert(
            {
              business_id: businessId,
              evidence_hash: bundle.evidenceHash,
              website_access: bundle.websiteAccess,
              instagram_access: bundle.instagramAccess,
              snapshot: toJson(bundle),
              collected_at: nowIso,
              expires_at: expiresIso,
              updated_at: nowIso,
            },
            { onConflict: "business_id" },
          );
        }
      } catch {
        // Non-fatal shared evidence cache write
      }
    }

    // Phase B PR 2: Defer expensive scoring when running pre-channel-gate inline
    // discovery (`deferScoreEnqueue: true`). Candidates failing post_enrichment_channel_gate
    // never execute ScoringWorker or baseline scoring; eligible delivered leads are scored
    // asynchronously via `business.score` -> `scoreBusiness()`.
    if (!options?.deferScoreEnqueue) {
      const hasPrecomputedScores =
        site?.profession_scores != null &&
        typeof site.profession_scores === "object" &&
        !Array.isArray(site.profession_scores) &&
        typeof site.health_score === "number" &&
        site.universal_breakdown != null;

      try {
        let scoreResult;
        if (hasPrecomputedScores) {
          scoreResult = await computeAndStoreOpportunityScores(businessId, undefined, site);
        } else {
          const scoreT0 = Date.now();
          scoreResult = await computeAndStoreOpportunityScores(businessId);
          recordSubprocessExecution("opportunity_score", Date.now() - scoreT0);
        }
        if (process.env.NODE_ENV !== "production" && site?.profession_scores && scoreResult?.profession_scores) {
          recordScoreParityCheck(businessId, site.profession_scores, scoreResult.profession_scores);
        }
        if (scoreResult) {
          await computeAndStoreBusinessHealth(businessId, scoreResult);
        }
      } catch (scoreErr) {
        console.warn(`[enrichBusiness] opportunity scoring failed for ${businessId} (non-fatal for delivery):`, scoreErr);
      }

      await enqueueBusinessProcessing(businessId, "score");
    }
  });
}

export async function runScoreBusinessWithDeps(
  businessId: string,
  deps: ScoreBusinessDeps = {},
): Promise<{
  instagramScraped: boolean;
  instagramGateReason: string;
  igDataChanged: boolean;
  baselineScoringSkipped: boolean;
  baselineSkipReason: string;
  auditScheduleFailed: boolean;
}> {
  return scoreBusiness(businessId, deps);
}

async function scoreBusiness(
  businessId: string,
  deps: ScoreBusinessDeps = {},
): Promise<{
  instagramScraped: boolean;
  instagramGateReason: string;
  igDataChanged: boolean;
  baselineScoringSkipped: boolean;
  baselineSkipReason: string;
  auditScheduleFailed: boolean;
}> {
  return trackActiveIntelligence(async () => {
    const db = deps.db ?? supabaseAdmin;
    const enrichRunner = deps.runEngineEnrich ?? runEngineEnrich;
    const scoreStoreRunner = deps.computeAndStoreOpportunityScores ?? computeAndStoreOpportunityScores;
    const healthStoreRunner = deps.computeAndStoreBusinessHealth ?? computeAndStoreBusinessHealth;
    const freshScoreLoader = deps.loadFreshBaselineScoresForBusiness ?? loadFreshBaselineScoresForBusiness;
    const igBreaker = deps.instagramCircuitBreaker ?? loggedOutInstagramCircuitBreaker;
    const igConfig: InstagramScrapeGateConfig = deps.instagramGateConfig ?? {
      enabled: env.ENABLE_LOGGED_OUT_INSTAGRAM_SCRAPE,
      failureThreshold: env.INSTAGRAM_SCRAPE_CB_FAILURE_THRESHOLD,
      cooldownMs: env.INSTAGRAM_SCRAPE_CB_COOLDOWN_MS,
    };
    const nowMs = deps.nowMs ?? (() => Date.now());
    const baselineFreshnessMs = deps.baselineFreshnessMs ?? env.BASELINE_SCORE_FRESHNESS_MS;

    const { data: business, error } = await db.from("businesses")
      .select("name, website, instagram, email, phone, emails, phones, field_provenance, signals, updated_at")
      .eq("id", businessId).single();
    if (error) throw error;

    // Cost Optimization Phase A (A4): Safe Feature Gate + Adaptive Circuit Breaker
    // for logged-out Instagram profile scraping.
    // - Never clears or overwrites `businesses.instagram`.
    // - Preserves `instagramAccess = "unknown"` when gated or blocked (never absent).
    // - Re-enableable via `ENABLE_LOGGED_OUT_INSTAGRAM_SCRAPE=true` when a reliable
    //   source is available, with automatic circuit protection against login walls.
    let social: any = {};
    let instagramScraped = false;
    let instagramGateReason = "no_instagram_url";

    if (business.instagram) {
      const gateDecision = igBreaker.shouldAttempt(igConfig, nowMs());
      instagramGateReason = gateDecision.reason;

      if (gateDecision.allow) {
        // F4: Guarantee probe reservation is ALWAYS released on every exit path.
        // If PID admission fails BEFORE the Instagram scrape ever runs, cancel
        // the attempt without counting local admission pressure as an IG block.
        let admissionRelease: (() => void) | undefined;
        let outcomeRecorded = false;
        let scrapeStarted = false;
        let igT0 = 0;

        try {
          if (deps.acquirePidAdmission) {
            admissionRelease = await deps.acquirePidAdmission();
          } else if (!deps.skipPidAdmission) {
            const admission = trySharedPidAdmission(env.ENRICHMENT_PIDS_PER_WORKER, "enrichment");
            if (admission.granted) {
              admissionRelease = admission.release;
            } else {
              admissionRelease = await acquireSharedPidAdmissionBlocking(env.ENRICHMENT_PIDS_PER_WORKER, "enrichment", { pollMs: 150 });
            }
          }

          instagramScraped = true;
          scrapeStarted = true;
          igT0 = Date.now();
          try {
            social = (await enrichRunner({ instagram: business.instagram })) || {};
            igBreaker.recordOutcome(social, igConfig, nowMs());
            outcomeRecorded = true;
          } catch (igErr) {
            igBreaker.recordOutcome({ threw: true }, igConfig, nowMs());
            outcomeRecorded = true;
            // Non-fatal: a failed logged-out IG scrape must NEVER block baseline
            // lead backfill or Council Opportunity Intelligence audits, and must
            // NEVER erase the business's existing valid Instagram URL.
            console.warn(
              `[scoreBusiness] logged-out Instagram scrape failed for businessId=${businessId} (preserving URL & unknown access):`,
              igErr instanceof Error ? igErr.message : String(igErr),
            );
            social = {};
          }
        } finally {
          if (!outcomeRecorded) {
            igBreaker.cancelAttempt(gateDecision);
          }
          if (scrapeStarted) {
            recordSubprocessExecution("instagram_enrich", Date.now() - igT0);
          }
          admissionRelease?.();
        }
      }
    }

    // instagram_last_post_date -> ig_last_post_days is a plain date-math
    // unit conversion (today - last_post_date), not an estimate — InstagramIntel
    // gives the raw date because Engine 2.0's InstagramWorker deliberately
    // never computes derived metrics itself (see InstagramIntel's own Phase
    // 5.5 docstring).
    const igLastPostDays = social.instagram_last_post_date
      ? Math.floor((nowMs() - new Date(social.instagram_last_post_date).getTime()) / 86_400_000)
      : undefined;

    // Remaining enrichment: merge only genuinely new Instagram data (never
    // overwriting valid existing signals with null/empty blocked responses).
    const currentSignals = isJsonObject(business.signals) ? { ...business.signals } : {};
    const scrapedFollowers =
      typeof social.instagram_followers === "number" && Number.isFinite(social.instagram_followers)
        ? social.instagram_followers
        : null;
    const scrapedBio =
      typeof social.instagram_bio === "string" && social.instagram_bio.trim()
        ? social.instagram_bio.trim()
        : null;
    const scrapedLastPostDays =
      typeof igLastPostDays === "number" && Number.isFinite(igLastPostDays) ? igLastPostDays : null;

    const resolvedFollowers = scrapedFollowers ?? currentSignals.ig_followers ?? null;
    const resolvedBio =
      scrapedBio ??
      (typeof currentSignals.ig_bio === "string" && currentSignals.ig_bio.trim() ? currentSignals.ig_bio.trim() : null);
    const resolvedLastPostDays = scrapedLastPostDays ?? currentSignals.ig_last_post_days ?? null;

    const igDataChanged =
      (scrapedFollowers != null && scrapedFollowers !== currentSignals.ig_followers) ||
      (scrapedBio != null && scrapedBio !== currentSignals.ig_bio) ||
      (scrapedLastPostDays != null && scrapedLastPostDays !== currentSignals.ig_last_post_days);

    // Only write `businesses.signals` when new usable Instagram data was actually
    // acquired — avoids unnecessary writes and avoids bumping `businesses.updated_at`
    // when IG scraping was gated or returned blocked/empty.
    if (igDataChanged) {
      const updatedSignals = {
        ...currentSignals,
        ig_followers: resolvedFollowers,
        ig_bio: resolvedBio,
        ig_last_post_days: resolvedLastPostDays,
      };

      const { error: updateError } = await db.from("businesses").update({
        signals: toJson(updatedSignals),
        updated_at: new Date(nowMs()).toISOString(),
      }).eq("id", businessId);
      if (updateError) throw updateError;
    }

    // Non-destructive backfill of freshly enriched Instagram profile data onto
    // leads referencing this business (fill-only: never overwrites user edits
    // and never fabricates missing fields).
    if (resolvedFollowers != null) {
      await db
        .from("leads")
        .update({ ig_followers: String(resolvedFollowers) })
        .eq("business_id", businessId)
        .is("ig_followers", null);
    }
    if (resolvedBio) {
      await db
        .from("leads")
        .update({ ig_bio: resolvedBio })
        .eq("business_id", businessId)
        .is("ig_bio", null);
    }
    if (typeof resolvedLastPostDays === "number") {
      await db
        .from("leads")
        .update({ ig_last_post: `${resolvedLastPostDays}d ago` })
        .eq("business_id", businessId)
        .is("ig_last_post", null);
    }

    // Cost Optimization Phase A (A3): Explicit freshness & material-input-change
    // check before launching another `service.py score` subprocess + 12-row upsert.
    // If Instagram enrichment produced NO new usable information AND all 12
    // baseline profession scores + business_health are complete, fresh, and newer
    // than `businesses.updated_at`, reuse them directly for lead backfill.
    let scoreResult;
    let baselineScoringSkipped = false;
    let baselineSkipReason = igDataChanged ? "new_instagram_data" : "recomputed";

    if (!igDataChanged) {
      const freshCheck = await freshScoreLoader(businessId, {
        businessUpdatedAt: business.updated_at ?? null,
        freshnessMs: baselineFreshnessMs,
        nowMs: nowMs(),
        db,
      });
      baselineSkipReason = freshCheck.reason;
      if (freshCheck.fresh && freshCheck.scoreResult) {
        scoreResult = freshCheck.scoreResult;
        baselineScoringSkipped = true;
      }
    }

    if (!scoreResult) {
      // Final scoring & health (full recompute when new IG data arrived or scores are missing/stale/modified)
      const score2T0 = Date.now();
      scoreResult = await scoreStoreRunner(businessId);
      recordSubprocessExecution("opportunity_score", Date.now() - score2T0);
      await healthStoreRunner(businessId, scoreResult);
    }

    if (deps.backfillLeadsBaselineScores) {
      await deps.backfillLeadsBaselineScores(businessId, scoreResult, db);
    } else {
      await backfillLeadsBaselineScores(businessId, scoreResult, db);
    }

    // Opportunity Intelligence (Council of Critics): scheduled strictly AFTER
    // enrichment and baseline scoring complete in this background worker
    // (0 ms synchronous impact on discovery). Non-fatal if disabled or queue down.
    const oiEnabled = deps.enableOpportunityIntelligence
      ? deps.enableOpportunityIntelligence()
      : env.ENABLE_OPPORTUNITY_INTELLIGENCE;
    let auditScheduleFailed = false;
    if (oiEnabled) {
      try {
        const auditRes = deps.enqueueOpportunityAuditForBusiness
          ? await deps.enqueueOpportunityAuditForBusiness(businessId)
          : await enqueueOpportunityAuditForBusiness(businessId);
        if (auditRes?.skippedReason === "error") {
          auditScheduleFailed = true;
        }
      } catch (auditErr) {
        auditScheduleFailed = true;
        console.warn(`[scoreBusiness] Opportunity audit enqueue failed for businessId=${businessId} (non-fatal):`, auditErr);
      }
    }

    // AI intelligence: pre-generate opportunity insights only if both AI and background precomputation are explicitly enabled
    if (aiEnabled() && env.AI_BACKGROUND_OPPORTUNITY_INSIGHTS) {
      const allowBgAi = deps.enableBackgroundAiInsights ? deps.enableBackgroundAiInsights() : true;
      if (allowBgAi) {
        try {
          if (deps.generateBackgroundOpportunityInsights) {
            await deps.generateBackgroundOpportunityInsights(businessId);
          } else {
            await generateBackgroundOpportunityInsights(businessId);
          }
        } catch (aiErr) {
          console.warn(`[scoreBusiness] AI opportunity insight pre-generation failed for businessId=${businessId}`, aiErr);
        }
      }
    }

    return {
      instagramScraped,
      instagramGateReason,
      igDataChanged,
      baselineScoringSkipped,
      baselineSkipReason,
      auditScheduleFailed,
    };
  });
}

export async function generateBackgroundOpportunityInsights(businessId: string): Promise<void> {
  const { data: topScore, error: scoreErr } = await supabaseAdmin
    .from("business_opportunity_scores")
    .select("profession_slug, opportunity_score")
    .eq("business_id", businessId)
    .order("opportunity_score", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (scoreErr || !topScore || topScore.opportunity_score < 50) {
    return;
  }

  const slugRaw = topScore.profession_slug as string;
  if (!(PROFESSION_SLUGS as readonly string[]).includes(slugRaw)) return;
  const professionSlug = slugRaw;

  // 1. Cache-existence check: avoid expensive LLM precomputation if a suitably fresh insight exists
  const { data: cached, error: cacheErr } = await supabaseAdmin
    .from("business_opportunity_insights")
    .select("score_snapshot")
    .eq("business_id", businessId)
    .eq("profession_slug", professionSlug)
    .maybeSingle();

  if (!cacheErr && cached && Math.abs((cached.score_snapshot as number) - topScore.opportunity_score) <= 10) {
    return;
  }

  // 2. Coalesce concurrent background generations for the same (business, profession)
  await singleFlight(`opportunities:${businessId}:${professionSlug}`, async () => {
    // Re-check cache inside singleFlight in case concurrent execution just populated it
    const { data: freshCached } = await supabaseAdmin
      .from("business_opportunity_insights")
      .select("score_snapshot")
      .eq("business_id", businessId)
      .eq("profession_slug", professionSlug)
      .maybeSingle();

    if (freshCached && Math.abs((freshCached.score_snapshot as number) - topScore.opportunity_score) <= 10) {
      return;
    }

    const { data: business, error: bizError } = await supabaseAdmin
      .from("businesses")
      .select("id, name, niche, website, instagram, facebook, linkedin, has_photos, reviews_count, reviews_rating, is_disqualified, website_is_weak, ssl_valid, load_time_ms, seo, blog, signals")
      .eq("id", businessId)
      .single();
    if (bizError) throw bizError;

    // Engine 2.0 computes all scores and explanations — no TS reimplementation.
    const engineResult = await runEngineScore({
      ...business,
      id: businessId,
      ...(business.signals != null && typeof business.signals === "object" ? business.signals as Record<string, unknown> : {}),
    });

    const ps = engineResult.profession_scores?.[professionSlug];
    if (!ps || ps.score < 50) return;

    if (freshCached && Math.abs((freshCached.score_snapshot as number) - ps.score) <= 10) {
      return;
    }

    const insight = await generateJSON<{ headline: string; talkingPoints: string[]; openingLine: string }>({
      system:
        "You are MAST's Opportunity Intelligence assistant, helping a freelancer understand why a business " +
        "was surfaced as a sales opportunity. You are given real, already-computed facts. Do not invent " +
        "anything not present in the input. Never use em dashes ('—' or '–'). Avoid generic marketing buzzwords ('elevate', 'streamline', 'synergy'). " +
        "Respond with ONLY a JSON object: " +
        '{"headline": string (<=12 words, why this is a good opportunity, no em dashes), ' +
        '"talkingPoints": string[] (2-4 short, concrete, non-generic points grounded in verified data, no em dashes), ' +
        '"openingLine": string (one natural first-contact opener, no em dashes, no greeting/signature, <=2 sentences)}. ' +
        "Keep tone professional, natural, and specific, never salesy or exaggerated.",
      user: JSON.stringify({
        businessName: business.name,
        niche: business.niche,
        profession: professionSlug,
        opportunityScore: ps.score,
        reasons: ps.reasons,
        summary: ps.summary,
      }),
      maxTokens: 512,
      tier: "fast",
    });

    const row = {
      business_id: businessId,
      profession_slug: professionSlug,
      headline: typeof insight.headline === "string" ? insight.headline.replace(/[—–]/g, " - ") : `A fresh opportunity: ${business.name}`,
      talking_points: Array.isArray(insight.talkingPoints) ? insight.talkingPoints.map((tp) => (typeof tp === "string" ? tp.replace(/[—–]/g, " - ") : tp)) : [],
      opening_line: typeof insight.openingLine === "string" ? insight.openingLine.replace(/[—–]/g, " - ") : "Hi, I came across your business and had a few specific ideas that could help.",
      score_snapshot: ps.score,
      model: getAiModel("fast"),
      generated_at: new Date().toISOString(),
    };

    await supabaseAdmin
      .from("business_opportunity_insights")
      .upsert(row, { onConflict: "business_id,profession_slug" });
  });
}

/** `business.emails`/`business.phones` rows may be bare strings or `{
 * email, role }`-shaped objects (see EngineLead["emails"] in
 * pythonBridge.ts) — this pulls the string out of either shape, or returns
 * `undefined` for anything else so the caller's `.filter()` can drop it. */
function extractStoredEmail(entry: Json): string | undefined {
  if (typeof entry === "string") return entry;
  if (isJsonObject(entry) && typeof entry.email === "string") return entry.email;
  return undefined;
}
