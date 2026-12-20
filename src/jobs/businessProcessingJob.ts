import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { getBoss, QUEUES } from "../lib/queue.js";
import { runEngineVerify, runEngineEnrich, runEngineScore } from "../scraperBridge/pythonBridge.js";
import { trySharedPidAdmission, acquireSharedPidAdmissionBlocking } from "../lib/resourceCapacity.js";
import { isValidEmail, isValidPhone, validateLead } from "../lib/leadValidation.js";
import { resolveInstagramToPersist } from "../lib/instagram.js";
import { computeAndStoreBusinessHealth } from "../scoring/storeBusinessHealth.js";
import {
  backfillLeadsBaselineScores,
  computeAndStoreOpportunityScores,
} from "../scoring/storeOpportunityScores.js";
import { enqueueOpportunityAuditForBusiness } from "./opportunityAuditJob.js";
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
import { isRecoverableAdmissionBlockedTask, ADMISSION_BLOCKED_TASK_ERROR_PREFIX } from "../lib/businessTaskRecovery.js";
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
async function claimOrCreateProcessingTask(businessId: string, kind: ProcessingKind): Promise<{ id: string } | null> {
  const { data: existing, error: fetchError } = await supabaseAdmin.from("business_processing_tasks")
    .select("id, status, last_heartbeat_at").eq("business_id", businessId).eq("kind", kind).maybeSingle();
  if (fetchError) throw fetchError;

  if (!existing) {
    const { data: inserted, error: insertError } = await supabaseAdmin.from("business_processing_tasks")
      .insert({ business_id: businessId, kind }).select("id").maybeSingle();
    if (insertError) {
      if (insertError.code === "23505") {
        // Lost a race with a concurrent enqueue for the same business+kind
        // (e.g. two discovery tasks discovering the same business at once)
        // — whoever landed the insert owns it now, defer to it.
        return claimOrCreateProcessingTask(businessId, kind);
      }
      throw insertError;
    }
    return inserted; // brand new row — definitely needs a wake-up
  }

  // Heartbeat-based stale detection: a running task with an old heartbeat
  // belongs to a crashed worker — treat it as needing a fresh wake-up.
  const staleMs = env.STALE_BUSINESS_TASK_TIMEOUT_MS;
  const isStaleRunning =
    existing.status === "running" &&
    existing.last_heartbeat_at != null &&
    Date.now() - Date.parse(existing.last_heartbeat_at) > staleMs;

  if (isStaleRunning) {
    const { data: reopened, error: staleUpdateErr } = await supabaseAdmin.from("business_processing_tasks")
      .update({ status: "queued", error: "stale: assumed crashed worker", completed_at: null })
      .eq("id", existing.id).eq("status", "running")
      .select("id").maybeSingle();
    if (staleUpdateErr) throw staleUpdateErr;
    if (!reopened) return claimOrCreateProcessingTask(businessId, kind);
    return reopened;
  }

  if (existing.status === "queued" || existing.status === "running") return null;

  // "completed" or "failed" — reopen instead of leaving it permanently
  // satisfied by whatever finished it last time.
  const { data: reopened, error: updateError } = await supabaseAdmin.from("business_processing_tasks")
    .update({ status: "queued", error: null, completed_at: null })
    .eq("id", existing.id).eq("status", existing.status)
    .select("id").maybeSingle();
  if (updateError) throw updateError;
  if (!reopened) return claimOrCreateProcessingTask(businessId, kind); // status moved under us — recheck
  return reopened;
}


/** Persist first, then wake a specialised worker.  The row remains queued if
 * publishing fails, which makes this safe to replay from an operations job. */
export async function enqueueBusinessProcessing(businessId: string, kind: ProcessingKind): Promise<void> {
  const task = await claimOrCreateProcessingTask(businessId, kind);
  if (!task) return; // already queued or running — no new wake-up needed
  try {
    const boss = await getBoss();
    await boss.send(
      kind === "enrich" ? QUEUES.businessEnrich : QUEUES.businessScore,
      { taskId: task.id },
    );
  } catch (err) {
    // The task row is safely persisted as 'queued' in business_processing_tasks.
    // If pg-boss is unreachable (e.g. desktop gateway, offline/local development, or pooler disconnection),
    // logging a warning satisfies the contract without crashing inline enrichment or candidate delivery.
    console.warn(`[enqueueBusinessProcessing] could not wake worker via pg-boss for task ${task.id} (${kind}):`, err);
  }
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

export async function handleBusinessProcessingJob(payload: BusinessProcessingPayload): Promise<void> {
  const { data: task, error } = await supabaseAdmin.from("business_processing_tasks").select("*").eq("id", payload.taskId).single();
  if (error) throw error;

  // Heartbeat-based stale re-claim: if this task is 'running' but its
  // heartbeat is older than STALE_BUSINESS_TASK_TIMEOUT_MS, the original
  // worker crashed — we may safely take it over.
  const staleMs = env.STALE_BUSINESS_TASK_TIMEOUT_MS;
  const isStale =
    task.status === "running" &&
    task.last_heartbeat_at != null &&
    Date.now() - Date.parse(task.last_heartbeat_at) > staleMs;

  const { data: claimed } = await supabaseAdmin.from("business_processing_tasks")
    .update({ status: "running", attempts: (task.attempts ?? 0) + 1, started_at: new Date().toISOString(), last_heartbeat_at: new Date().toISOString(), error: null })
    .eq("id", task.id)
    .in("status", isStale ? ["running"] : ["queued"])
    .select("id").maybeSingle();
  if (!claimed) return;

  // Heartbeat pulse — updates last_heartbeat_at so stale-detector knows
  // this worker is still alive during a long enrichment crawl.
  const heartbeatInterval = setInterval(() => {
    supabaseAdmin.from("business_processing_tasks")
      .update({ last_heartbeat_at: new Date().toISOString() })
      .eq("id", task.id)
      .then(() => {/* fire-and-forget */}, (e: unknown) => console.warn("[businessProcessing] heartbeat failed", e));
  }, 15_000);

  try {
    if (task.kind === "enrich") {
      await enrichBusiness(task.business_id);
    } else {
      await scoreBusiness(task.business_id);
    }
    clearInterval(heartbeatInterval);
    await supabaseAdmin.from("business_processing_tasks").update({ status: "completed", completed_at: new Date().toISOString(), last_heartbeat_at: null }).eq("id", task.id);
  } catch (err) {
    clearInterval(heartbeatInterval);
    // Resetting to queued lets pg-boss retry the same wake-up and leaves a
    // durable, inspectable record for a dispatcher if the process dies.
    await supabaseAdmin.from("business_processing_tasks").update({ status: "queued", error: err instanceof Error ? err.message : String(err), last_heartbeat_at: null }).eq("id", task.id);
    throw err;
  }
}

const ENRICH_WAIT_INTERVAL_MS = parseInt(process.env.MAST_ENRICH_WAIT_INTERVAL_MS || "200", 10);
const ENRICH_WAIT_TIMEOUT_MS = 30000;

/**
 * AUDIT FIX (Finding 4/5 — unbounded ensureEnriched self-claim stall):
 * enrichBusiness() spawns a Python subprocess via runEngineVerify() and
 * previously awaited it with no timeout and no AbortSignal at all. The
 * "wait for someone else" branch below already has a 30s deadline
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
const ENRICH_SELF_CLAIM_TIMEOUT_MS = 30000;

/**
 * Synchronously ensures a business has been through enrichment (website crawl/email extraction).
 */
export async function ensureEnriched(businessId: string, options?: { requiredChannels?: string[] }): Promise<void> {
  // Fast path: if the business in the database already has all requested channels,
  // return immediately without waiting or running redundant enrichment.
  if (options?.requiredChannels && options.requiredChannels.length > 0) {
    const { data: existingBiz } = await supabaseAdmin
      .from("businesses")
      .select("id, email, phone, website, instagram")
      .eq("id", businessId)
      .maybeSingle();
    if (existingBiz) {
      const allSatisfied = options.requiredChannels.every((ch) => {
        if (ch === "email") return isValidEmail(existingBiz.email);
        if (ch === "phone") return isValidPhone(existingBiz.phone);
        if (ch === "website") return Boolean(existingBiz.website);
        if (ch === "instagram") return Boolean(resolveInstagramToPersist(null, existingBiz.instagram));
        return true;
      });
      if (allSatisfied) {
        return;
      }
    }
  }

  let { data: task, error } = await supabaseAdmin.from("business_processing_tasks")
    .select("id, status, attempts, last_heartbeat_at").eq("business_id", businessId).eq("kind", "enrich").maybeSingle();
  if (error) throw error;
  if (!task) {
    const created = await claimOrCreateProcessingTask(businessId, "enrich");
    if (!created) return;
    const { data: createdTask, error: refetchErr } = await supabaseAdmin.from("business_processing_tasks")
      .select("id, status, attempts, last_heartbeat_at").eq("id", created.id).maybeSingle();
    if (refetchErr) throw refetchErr;
    task = createdTask;
  }
  if (!task || task.status === "completed") return; // nothing pending, or already done

  // If the task was previously left in 'running' by a crashed process / previous run without heartbeat:
  const isStaleRunning =
    task.status === "running" &&
    (!task.last_heartbeat_at || Date.now() - new Date(task.last_heartbeat_at).getTime() > 45000);

  const claimFilter: Array<"queued" | "running"> = isStaleRunning ? ["queued", "running"] : ["queued"];

  const { data: claimed } = await supabaseAdmin.from("business_processing_tasks")
    .update({ status: "running", attempts: (task.attempts ?? 0) + 1, started_at: new Date().toISOString(), last_heartbeat_at: new Date().toISOString(), error: null })
    .eq("id", task.id).in("status", claimFilter).select("id, attempts").maybeSingle();

  if (claimed) {
    // AUDIT FIX (Finding 4/5): bound this inline call so it can't stall the
    // caller (handleDiscoveryTask's per-lead loop) indefinitely — see
    // ENRICH_SELF_CLAIM_TIMEOUT_MS above.
    const timeoutController = new AbortController();
    const timeoutHandle = setTimeout(() => timeoutController.abort(), ENRICH_SELF_CLAIM_TIMEOUT_MS);
    try {
      await enrichBusiness(businessId, timeoutController.signal, options);
      await supabaseAdmin.from("business_processing_tasks").update({ status: "completed", completed_at: new Date().toISOString(), last_heartbeat_at: null }).eq("id", claimed.id);
    } catch (err) {
      const timedOut = timeoutController.signal.aborted;
      const message = timedOut
        ? `ensureEnriched self-claim timed out after ${ENRICH_SELF_CLAIM_TIMEOUT_MS}ms`
        : err instanceof Error ? err.message : String(err);
      await supabaseAdmin.from("business_processing_tasks").update({ status: "queued", error: message, last_heartbeat_at: null }).eq("id", claimed.id);
      if (!timedOut) throw err;
      // Timed out: leave the task "queued" for the async business.enrich
      // worker to pick up and finish (it has no timeout of its own, but it
      // no longer risks stalling this discovery task's heartbeat).
    } finally {
      clearTimeout(timeoutHandle);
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
      return ensureEnriched(businessId, options);
    }
  }
}

/**
 * Synchronously ensures a business has been through the intelligence pass (Instagram crawl/AI caching).
 */
export async function ensureIntelligence(businessId: string): Promise<void> {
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
      return ensureIntelligence(businessId);
    }
  }
}

async function enrichBusiness(businessId: string, signal?: AbortSignal, options?: { requiredChannels?: string[] }): Promise<void> {
  return trackActiveEnrichment(async () => {
    const { data: business, error } = await supabaseAdmin.from("businesses")
      .select(
        "name, category, email, phone, website, instagram, facebook, linkedin, emails, phones, field_provenance, has_photos, reviews_count, reviews_rating, is_disqualified, country_code, address, seo, blog, signals",
      )
      .eq("id", businessId).single();
    if (error) throw error;

    const knownChannels: string[] = [];
    if (isValidPhone(business.phone)) knownChannels.push("phone");
    if (isValidEmail(business.email)) knownChannels.push("email");
    if (resolveInstagramToPersist(null, business.instagram)) knownChannels.push("instagram");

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
          },
          signal,
        )) || {};
      } finally {
        recordSubprocessExecution("website_enrich", Date.now() - enrichT0);
        admissionRelease?.();
      }
    }

    // Audit Broken #3 fix
    const safeSite = site || {};
    const siteEmail = isValidEmail(safeSite.email) ? safeSite.email : undefined;
    const sitePhone = isValidPhone(safeSite.phone) ? safeSite.phone : undefined;
    const siteEmails = (safeSite.emails ?? []).filter((email: any) => isValidEmail(email));
    const sitePhones = (safeSite.phones ?? []).filter((phone: any) => isValidPhone(phone));
    // Instagram link ContactWorker found on the business's own website. Only
    // ever fills a missing/invalid stored value (see resolveInstagramToPersist);
    // an extraction miss leaves the column untouched.
    const siteInstagram = resolveInstagramToPersist(business.instagram, safeSite.instagram);

    // Milestone 2: Engine 2.0's ContactWorker/WebsiteWorker report objective
    // extraction facts only (see WebsiteIntel/ContactIntel's own contract
    // docstrings) — there is no per-field source/confidence tag like V1's
    // field_sources to fold in here, so field_provenance is carried forward
    // unchanged rather than guessed at.
    const provenance: Record<string, Json | undefined> = isJsonObject(business.field_provenance) ? { ...business.field_provenance } : {};
    if (site.email_source && siteEmail) {
      provenance["email"] = toJson({ value: siteEmail, source: site.email_source, method: "contact_worker" });
    }
    if (site.phone_source && sitePhone) {
      provenance["phone"] = toJson({ value: sitePhone, source: site.phone_source, method: "contact_worker" });
    }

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
      phone: sitePhone,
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
        p_phone: sitePhone || null,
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
      `email=${Boolean(siteEmail || business.email)} ` +
      `phone=${Boolean(sitePhone || business.phone)} ` +
      `instagram=${Boolean(siteInstagram || business.instagram)} ` +
      `homepage_fetch_failed=${site.homepage_fetch_failed ?? false} ` +
      `contact_page_fetch_failed=${site.contact_page_fetch_failed ?? false}`
    );

    // Validation
    const validation = validateLead({
      name: business.name,
      email: siteEmail || business.email,
      phone: sitePhone || business.phone,
      website: business.website,
      instagram: siteInstagram || business.instagram,
    });
    if (!validation.valid) {
      console.log(`[enrichBusiness] businessId=${businessId} failed validation: ${validation.reason} — dropping`);
      return;
    }

    // Scoring: reuse precomputed scores from runEngineEnrich when available
    // (100% parity across all 12 canonical professions), falling back to
    // standalone computeAndStoreOpportunityScores(businessId) when absent.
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
        // NOTE: Do NOT call backfillLeadsBaselineScores() here — enrichBusiness()
        // is invoked synchronously by ensureEnriched() on the live discovery path
        // before deliverLead(). Baseline lead backfill runs strictly asynchronously
        // inside scoreBusiness() (0 ms synchronous discovery impact).
      }
    } catch (scoreErr) {
      console.warn(`[enrichBusiness] opportunity scoring failed for ${businessId} (non-fatal for delivery):`, scoreErr);
    }

    // Push to intelligence queue
    await enqueueBusinessProcessing(businessId, "score");
  });
}

async function scoreBusiness(businessId: string): Promise<void> {
  return trackActiveIntelligence(async () => {
    const { data: business, error } = await supabaseAdmin.from("businesses")
      .select("name, website, instagram, email, phone, emails, phones, field_provenance, signals")
      .eq("id", businessId).single();
    if (error) throw error;

    // Milestone 2: Engine 2.0's InstagramWorker replaces the V1
    // IGIntelligence path runEngineVerify() used to drive here.
    let social: any = {};
    if (business.instagram) {
      // P0 — SHARED LIVE PID ADMISSION: same gate as enrichBusiness() above
      // — this runEngineEnrich() call is the ONE subprocess
      // env.ENRICHMENT_PIDS_PER_WORKER budgets for the businessScore queue.
      let admissionRelease;
      const admission = trySharedPidAdmission(env.ENRICHMENT_PIDS_PER_WORKER, "enrichment");
      if (admission.granted) {
        admissionRelease = admission.release;
      } else {
        admissionRelease = await acquireSharedPidAdmissionBlocking(env.ENRICHMENT_PIDS_PER_WORKER, "enrichment", { pollMs: 150 });
      }
      const igT0 = Date.now();
      try {
        social = await runEngineEnrich({ instagram: business.instagram });
      } finally {
        recordSubprocessExecution("instagram_enrich", Date.now() - igT0);
        admissionRelease?.();
      }
    }

    // instagram_last_post_date -> ig_last_post_days is a plain date-math
    // unit conversion (today - last_post_date), not an estimate — InstagramIntel
    // gives the raw date because Engine 2.0's InstagramWorker deliberately
    // never computes derived metrics itself (see InstagramIntel's own Phase
    // 5.5 docstring). ig_activity / ig_legitimacy have no Engine 2.0 source
    // at all — legitimacy specifically is exactly the kind of invented/
    // estimated score InstagramIntel's docstring excludes on principle — so
    // both are left out of updatedSignals below (flagged gap, not
    // fabricated) rather than defaulted to null and silently overwriting
    // whatever a prior pass may have stored.
    const igLastPostDays = social.instagram_last_post_date
      ? Math.floor((Date.now() - new Date(social.instagram_last_post_date).getTime()) / 86_400_000)
      : undefined;

    // Remaining enrichment: update business with Instagram data (including ig_bio)
    const currentSignals = isJsonObject(business.signals) ? { ...business.signals } : {};
    const resolvedFollowers = social.instagram_followers ?? currentSignals.ig_followers ?? null;
    const resolvedBio =
      (typeof social.instagram_bio === "string" && social.instagram_bio.trim() ? social.instagram_bio.trim() : null) ??
      (typeof currentSignals.ig_bio === "string" && currentSignals.ig_bio.trim() ? currentSignals.ig_bio.trim() : null);
    const resolvedLastPostDays = igLastPostDays ?? currentSignals.ig_last_post_days ?? null;

    const updatedSignals = {
      ...currentSignals,
      ig_followers: resolvedFollowers,
      ig_bio: resolvedBio,
      ig_last_post_days: resolvedLastPostDays,
    };

    const { error: updateError } = await supabaseAdmin.from("businesses").update({
      signals: toJson(updatedSignals),
      updated_at: new Date().toISOString(),
    }).eq("id", businessId);
    if (updateError) throw updateError;

    // Non-destructive backfill of freshly enriched Instagram profile data onto
    // leads referencing this business (fill-only: never overwrites user edits
    // and never fabricates missing fields).
    if (resolvedFollowers != null) {
      await supabaseAdmin
        .from("leads")
        .update({ ig_followers: String(resolvedFollowers) })
        .eq("business_id", businessId)
        .is("ig_followers", null);
    }
    if (resolvedBio) {
      await supabaseAdmin
        .from("leads")
        .update({ ig_bio: resolvedBio })
        .eq("business_id", businessId)
        .is("ig_bio", null);
    }
    if (typeof resolvedLastPostDays === "number") {
      await supabaseAdmin
        .from("leads")
        .update({ ig_last_post: `${resolvedLastPostDays}d ago` })
        .eq("business_id", businessId)
        .is("ig_last_post", null);
    }

    // Final scoring & health
    const score2T0 = Date.now();
    const scoreResult = await computeAndStoreOpportunityScores(businessId);
    recordSubprocessExecution("opportunity_score", Date.now() - score2T0);
    await computeAndStoreBusinessHealth(businessId, scoreResult);
    await backfillLeadsBaselineScores(businessId, scoreResult);

    // Opportunity Intelligence (Council of Critics): scheduled strictly AFTER
    // enrichment and baseline scoring complete in this background worker
    // (0 ms synchronous impact on discovery). Non-fatal if disabled or queue down.
    if (env.ENABLE_OPPORTUNITY_INTELLIGENCE) {
      try {
        await enqueueOpportunityAuditForBusiness(businessId);
      } catch (auditErr) {
        console.warn(`[scoreBusiness] Opportunity audit enqueue failed for businessId=${businessId} (non-fatal):`, auditErr);
      }
    }

    // AI intelligence: pre-generate opportunity insights only if both AI and background precomputation are explicitly enabled
    if (aiEnabled() && env.AI_BACKGROUND_OPPORTUNITY_INSIGHTS) {
      try {
        await generateBackgroundOpportunityInsights(businessId);
      } catch (aiErr) {
        console.warn(`[scoreBusiness] AI opportunity insight pre-generation failed for businessId=${businessId}`, aiErr);
      }
    }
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
