import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { getBoss, QUEUES } from "../lib/queue.js";
import { evaluateEarlyChannelPrune, engineRequiredChannels } from "../discovery/earlyPrune.js";
import { evaluateLeadQuality } from "../lib/leadQualityPolicy.js";
import { evaluateNicheRelevance } from "../lib/nicheRelevance.js";
import { channelsSatisfied, evaluateCandidateChannelGate, mergeEnrichedChannels } from "../lib/channelFilter.js";
import { cleanRawAddress } from "../lib/addressValidation.js";
import {
  evaluateUniversalQualityGate,
  extractPersistedBusinessGateContext,
} from "../lib/universalQualityGate.js";
import { validateLead, isValidPhone, isValidEmail } from "../lib/leadValidation.js";
import { expandPlaceIdForms } from "../lib/placeId.js";
import { getCandidateFunnelTracker, type ContactSource } from "../discovery/candidateFunnelTelemetry.js";
import { buildCandidateCorrelationId, checkUserAlreadyOwnsCandidate, validateDiscoveryCandidate } from "../discovery/candidatePipeline.js";
import { deliverLead, upsertBusinessFromEngineLead, type DeliveryResult } from "../scraperBridge/deliverLead.js";
import { materializeDiscoveryPlan, dispatchQueuedDiscoveryTasks, DISCOVERY_TASK_RETRY_OPTIONS, type DiscoveryPlanRequest } from "../discovery/planner.js";
import { enqueueBusinessProcessing, ensureEnriched, ensureIntelligence } from "./businessProcessingJob.js";
import { env } from "../config/env.js";
import { JobProfiler } from "../lib/perf.js";
import { getProvider, getGenerator } from "../discovery/providerRegistry.js";
import { getPlan, getPlanConcurrency } from "../config/plans.js";
import type { PlanId } from "../config/plans.js";
import type { EngineLead, EngineDoneInfo } from "../scraperBridge/pythonBridge.js";
import { registerRequestAbortController, terminateRequest, type RequestTerminalReason } from "../discovery/requestLifecycle.js";
import { cityTransitionFor, resolveZeroSlotCityScheduling, reconcileDiscoveryCounters, computeCitySlotCap } from "../discovery/cityScheduling.js";
import { isAddressOnStreet, isLowValueStreet, collapseStreetName } from "../discovery/streetClassifier.js";
import { hasCuratedAreas, claimAreaForCity, recordAreaOutcome } from "../discovery/areaRotation.js";
import { getAreasForCity, getAreasForCityOrDefault } from "../lib/geo/cityAreas.js";
import { COUNTRIES } from "../lib/geo/countries.js";
import { getCityGeographicContext } from "../lib/geo/cityMetadata.js";
import { runAreaWorkerPool, type AreaWorkerLogEvent, type AreaWorkerPoolResult } from "../discovery/googleAreaPool.js";
import { type CandidateBudgetCoordinator, CityCandidateBudgetCoordinator } from "../discovery/candidateBudget.js";
import {
  claimDiscoveryStreet,
  completeDiscoveryStreetClaim,
  releaseDiscoveryStreetClaim,
  heartbeatDiscoveryStreetClaim,
  discoveryModeForStreetInventory,
  streetInventoryFreshCount,
  ensureStreetInventory,
  type StreetInventoryOutcome,
  type StreetClaim,
  type StreetScope,
} from "../discovery/streetDiscovery.js";
import { getBrowserSlotPool, acquireBrowserSlotBlocking } from "../lib/workerCapacity.js";
import { deriveWebsiteReachable } from "../lib/reachability.js";
export { deriveWebsiteReachable };
import { getResourceCapacity, getResourceWorkerSlotPool, trySharedPidAdmission, acquireSharedPidAdmissionBlocking } from "../lib/resourceCapacity.js";
import {
  initJobMetrics,
  finalizeJobMetrics,
  recordTimeToFirstLead,
  incrementDiscoveryMetrics,
  incrementFailureMetrics,
} from "../lib/observability.js";
import {
  publishDiscoveryLiveEvent,
  scoutStartedEvent,
  areaStartedEvent,
  areaCompletedEvent,
  candidateDiscoveredEvent,
  candidateRejectedEvent,
  leadDeliveredEvent,
  discoveryCompletedEvent,
  discoveryFailedEvent,
  initializationProgressEvent,
} from "../discovery/liveDiscoveryEvent.js";
import { normalizeBrandDomain, normalizeBrandInstagram, extractBrandFingerprints } from "../lib/brandDedup.js";


const db = supabaseAdmin as any;

export type DiscoveryPlanPayload = DiscoveryPlanRequest & { planId: string };
export type DiscoveryTaskPayload = { taskId: string; planId: string; request: DiscoveryPlanRequest; scoutOffset?: number };

/**
 * RELIABILITY FIX: mirrors planner.ts's DISCOVERY_TASK_RETRY_OPTIONS
 * (retryLimit: 8 → up to 9 total attempts). A discovery_tasks row used to
 * be reset to status "queued" on every failure unconditionally, including
 * the LAST failure pg-boss would ever retry. Once pg-boss's own retry
 * budget was exhausted, nothing was left to pick that "queued" row back up
 * — no live job existed for it anymore — so it sat there forever, and
 * completePlanIfDrained() (which treats "queued" as still-in-flight) could
 * never finish the plan even after every other task genuinely completed.
 * Now the row is only left "queued" while pg-boss still has retries left
 * for it; on the final attempt it's marked "failed" (a terminal status)
 * instead, so the plan can still conclude — a single stubborn city/niche
 * can no longer hang an entire discovery request indefinitely.
 */
const DISCOVERY_TASK_MAX_ATTEMPTS = 9;

/**
 * AUDIT FIX (Finding 3 — concurrency-skip permanently completing pg-boss
 * jobs): how long to wait before re-checking a task that was skipped
 * because its user was already at their concurrency cap. Short enough that
 * a freed-up slot is picked up promptly; long enough not to hammer the
 * `discovery_tasks` running-count query every polling cycle for a user who
 * is legitimately still at cap.
 */
const CONCURRENCY_RECHECK_DELAY_SECONDS = 5;

const noSlotDeferralsByTask = new Map<string, number>();
const taskCarryoverAreas = new Map<string, string[]>();

/**
 * Plan-scoped cross-city brand dedup sets so two concurrent city tasks for the
 * same plan (e.g. Houston + Chicago) cannot both deliver branches of the same
 * chain (e.g. same Instagram handle or brand domain) in one run.
 */
type PlanBrandState = {
  domains: Set<string>;
  instagrams: Set<string>;
  inFlight: Set<string>;
  seenPlaceIds: Set<string>;
  touchedAt: number;
};
const planBrandRegistry = new Map<string, PlanBrandState>();
const PLAN_BRAND_TTL_MS = 60 * 60 * 1000;

export function getOrCreatePlanBrandState(planId: string): PlanBrandState {
  const now = Date.now();
  for (const [k, v] of planBrandRegistry.entries()) {
    if (now - v.touchedAt > PLAN_BRAND_TTL_MS) planBrandRegistry.delete(k);
  }
  let state = planBrandRegistry.get(planId);
  if (!state) {
    state = { domains: new Set(), instagrams: new Set(), inFlight: new Set(), seenPlaceIds: new Set(), touchedAt: now };
    planBrandRegistry.set(planId, state);
  } else {
    state.touchedAt = now;
  }
  return state;
}

export function clearPlanBrandState(planId: string): void {
  planBrandRegistry.delete(planId);
  planSkipSnapshotCache.delete(planId);
}

/**
 * Plan-scoped skip-list cache so cities #2..#N in the same discovery plan
 * reuse the user's known Place IDs, cooldowns, and recently-ineligible Place IDs
 * in 0ms instead of re-querying Supabase on every city start.
 */
type PlanSkipSnapshot = {
  ownedPlaceIds: Set<string>;
  ownedComplete: boolean;
  mergedPlaceIds: Set<string>;
  domains: Set<string>;
  instagrams: Set<string>;
  fetchedAt: number;
};
const planSkipSnapshotCache = new Map<string, PlanSkipSnapshot>();
const PLAN_SKIP_SNAPSHOT_TTL_MS = 10 * 60 * 1000;

export function getCachedPlanSkipSnapshot(planId: string): PlanSkipSnapshot | undefined {
  const now = Date.now();
  for (const [k, v] of planSkipSnapshotCache.entries()) {
    if (now - v.fetchedAt > PLAN_SKIP_SNAPSHOT_TTL_MS) planSkipSnapshotCache.delete(k);
  }
  const hit = planSkipSnapshotCache.get(planId);
  if (!hit || now - hit.fetchedAt > PLAN_SKIP_SNAPSHOT_TTL_MS) {
    if (hit) planSkipSnapshotCache.delete(planId);
    return undefined;
  }
  return hit;
}

export function setCachedPlanSkipSnapshot(planId: string, snapshot: PlanSkipSnapshot): void {
  planSkipSnapshotCache.set(planId, snapshot);
}

function getPriorNoSlotDeferrals(task: any): number {
  const inMemory = noSlotDeferralsByTask.get(String(task.id)) ?? 0;
  const errStr = typeof task?.error === "string" ? task.error : "";
  const match = errStr.match(/^(?:CITY_DEFERRED_NO_SLOT|CITY_YIELDED_SLOTS_FAIRNESS):(\d+)$/);
  const persisted = match ? Number.parseInt(match[1], 10) : 0;
  return Math.max(inMemory, Number.isFinite(persisted) ? persisted : 0);
}

/**
 * Heartbeat interval (ms). Workers pulse this on every iteration of the
 * lead-delivery loop while a task is running, so a stale-task reclaimer
 * can distinguish a live-but-slow worker from a crashed one.
 */
const HEARTBEAT_INTERVAL_MS = 15_000;
const REQUEST_TERMINAL_POLL_MS = 500;
const STREET_HEARTBEAT_INTERVAL_MS = 60_000;

// PROCESS REGISTRY EXPLOSION FIX (log-volume half): the per-candidate
// pipeline trace below (PIPELINE/DISCOVERED/EXITED HERE/reason=/etc, ~10-15
// lines per candidate) is what actually produced "Railway dropped 7,123
// messages" — not the per-city/per-task summary lines, which stay
// unconditional. Gated behind DISCOVERY_PIPELINE_TRACE_LOGS (default off);
// see src/config/env.ts for the full rationale. Lifecycle/target/failure/
// final metrics (CITY_FINISHED, area-worker-pool events, job summaries) are
// untouched by this flag on purpose.
function traceLog(message: string): void {
  if (env.DISCOVERY_PIPELINE_TRACE_LOGS) console.log(message);
}

/**
 * MINIMAL FIX (discovery liveness / city failure classification — forensic
 * audit §9/§10): thrown when the engine's own `runEngineQuery()` call
 * completed cleanly (reported `__done__`, so no ordinary exception was
 * ever raised out of `provider.search()`) but its bridge-computed
 * `terminationReason` was `WATCHDOG_TIMEOUT` or `FAILURE` — i.e. neither a
 * clean success nor genuine exhaustion. Reusing the existing `catch
 * (error)` block's already-bounded pg-boss retry (`willRetry =
 * currentAttempt < DISCOVERY_TASK_MAX_ATTEMPTS`, unchanged) is the
 * smallest safe way to give this city a bounded retry instead of
 * recording a normal "completed" outcome and immediately burning its one
 * scheduling attempt / rotating to the next city — without inventing a
 * second, parallel retry mechanism or redesigning `dispatchQueuedDiscoveryTasks()`'s
 * one-city-at-a-time scheduling at all. See `cityScheduling.ts`'s
 * `cityTransitionFor()` for the classification this reacts to.
 */
class EngineTerminationRetryError extends Error {
  constructor(
    public readonly reason: "WATCHDOG_TIMEOUT" | "SCRAPER_FAILURE",
    message: string,
  ) {
    super(message);
    this.name = "EngineTerminationRetryError";
  }
}

function terminalReasonForPlan(plan: any): RequestTerminalReason | undefined {
  if (!plan) return "SCRAPER_FAILURE";
  if (plan.status === "cancelled") return "USER_CANCELLED";
  if (plan.delivered_count >= plan.requested_count) return "TARGET_REACHED";
  if (plan.status === "completed_partial") return "EXHAUSTED";
  if (plan.status === "failed") return "SCRAPER_FAILURE";
  return undefined;
}

/**
 * Emits a heartbeat for a discovery task row.  Fire-and-forget — a single
 * missed heartbeat is harmless; the stale threshold is intentionally much
 * longer than this interval.
 */
function heartbeat(taskId: string): void {
  db.from("discovery_tasks")
    .update({ last_heartbeat_at: new Date().toISOString() })
    .eq("id", taskId)
    .then(() => {/* intentionally fire-and-forget */})
    .catch((err: unknown) => console.warn("[discoveryTask] heartbeat failed", err));
}

export async function handleDiscoveryPlanJob(payload: DiscoveryPlanPayload): Promise<void> {
  await db.from("discovery_plans").update({ status: "planning" }).eq("id", payload.planId).eq("status", "queued");
  const { data: plan } = await db.from("discovery_plans").select("status").eq("id", payload.planId).maybeSingle();
  if (!plan || plan.status === "cancelled" || plan.status === "completed") return;
  await materializeDiscoveryPlan(payload.planId, payload);

  // Phase 7: Initialize the job metrics row when the plan officially begins.
  // Best-effort — never blocks plan execution.
  try {
    const { data: plan } = await db
      .from("discovery_plans")
      .select("scrape_job_id, user_id, requested_count")
      .eq("id", payload.planId)
      .maybeSingle();
    if (plan) {
      initJobMetrics({
        planId: payload.planId,
        scrapeJobId: plan.scrape_job_id,
        userId: plan.user_id,
        requestedCount: plan.requested_count,
      });
    }
  } catch {
    // Non-fatal.
  }
}


/**
 * PHASE 4B: Bounded candidate-processing concurrency per area attempt.
 * Decouples the Playwright Google Maps search stream from downstream
 * website/intelligence enrichment crawls and delivery operations.
 */
export const MAX_CANDIDATE_CONCURRENCY = 12;

/** One area/city search attempt's full outcome — see runOneAreaAttempt(). */
export type AreaAttemptResult = {
  discovered: number;
  accepted: number;
  rejected: number;
  duplicates: number;
  failed: number;
  skipped: number;
  exhausted: boolean;
  cityReason: string;
  terminalReason?: RequestTerminalReason;
  /**
   * Mirrors the original single-area code path's EngineTerminationRetryError
   * throw condition (WATCHDOG_TIMEOUT/SCRAPER_FAILURE, not genuine
   * exhaustion, plan not already terminal) — returned instead of thrown so
   * a pool caller (Worker Pools B) can isolate the failure to this one area
   * (Step 8) instead of it necessarily taking down the whole task. The
   * legacy single-area call site still throws EngineTerminationRetryError
   * itself when this is true, preserving the exact original behavior.
   */
  shouldRetryTask: boolean;
  pythonPerfData?: Record<string, unknown>;
  bridgeTimings?: EngineDoneInfo["bridgeTimings"];
  progressMarks?: EngineDoneInfo["progressMarks"];
  engineTerminationReason?: EngineDoneInfo["terminationReason"];
};

/**
 * Runs ONE complete discovery search — one SearchQuery set, one
 * provider.search() stream, full lead-processing pipeline (validate →
 * upsert → channel gate → enrich → deliver) — for a single `area` (or
 * `undefined` for a city with no curated areas / a non-Google provider).
 *
 * This is the exact body that lived inline in handleDiscoveryTask before
 * Worker Pools B (Google Maps area worker pool); it is factored out,
 * unchanged in behavior, so it can run either:
 *   • once, for the legacy single-area path (any provider, or a Google
 *     Maps city with GOOGLE_MAPS_AREA_WORKERS=1 — today's default), or
 *   • concurrently, once per claimed area, inside runAreaWorkerPool() for
 *     a Google Maps city with curated areas and GOOGLE_MAPS_AREA_WORKERS
 *     > 1.
 *
 * Deliberately does NOT call recordTaskOutcome / recordAreaOutcome /
 * completePlanIfDrained / dispatchQueuedDiscoveryTasks — those stay at the
 * task level in handleDiscoveryTask, called once (legacy path) or once per
 * area from the pool wrapper (recordAreaOutcome) / once in aggregate
 * (recordTaskOutcome), per Worker Pools B Step 10.
 */
function extractPlaceIdsFromRow(row: any, placeIds: Set<string>): void {
  if (typeof row.place_id === "string" && row.place_id.trim()) {
    for (const form of expandPlaceIdForms(row.place_id.trim())) {
      placeIds.add(form);
    }
  }
  const fingerprints = row.fingerprints as string[] | undefined;
  if (Array.isArray(fingerprints)) {
    for (const fp of fingerprints) {
      if (typeof fp === "string") {
        if (fp.startsWith("place:")) {
          for (const form of expandPlaceIdForms(fp.slice("place:".length))) {
            placeIds.add(form);
          }
        } else if (fp.startsWith("map:")) {
          placeIds.add(fp.slice("map:".length).toLowerCase());
        }
      }
    }
  }
}

function extractBrandIdentifiersFromRow(row: any, domains: Set<string>, instagrams: Set<string>): void {
  const { domain, instagram } = extractBrandFingerprints(row);
  if (domain) domains.add(domain);
  if (instagram) instagrams.add(instagram);
}

export type TruncationStatus = "complete" | "truncated" | "possibly_truncated";

export interface KnownPlaceIdsOptions {
  pageSize?: number;
  maxPages?: number;
  countryScoped?: boolean;
}

export interface KnownPlaceIdsResult {
  placeIds: string[];
  truncationStatus: TruncationStatus;
  totalLoaded: number;
  pageCount: number;
  knownDomains?: Set<string>;
  knownInstagrams?: Set<string>;
}

/**
 * Scoped lookup of existing Google Maps place IDs already owned/discovered
 * for the authenticated user, allowing the scraper to skip known cards before clicking into them.
 * Multi-tenant safe: strictly user-scoped to preserve lead ownership privacy across users.
 *
 * NOTE: 'city' is not a dedicated column on the businesses table (which stores
 * 'country_code' and 'region'), so country_code is honored when countryScoped is enabled while
 * city filtering is omitted from the SQL query to safely prevent column errors.
 */
export async function getKnownPlaceIdsForTask(
  db: any,
  userId: string | undefined,
  countryCode?: string,
  city?: string,
  options?: KnownPlaceIdsOptions,
): Promise<string[]> {
  if (!userId) return [];
  const lookupStart = Date.now();
  let truncationStatus: TruncationStatus = "complete";
  let pageCount = 0;
  try {
    const placeIds = new Set<string>();
    const knownDomains = new Set<string>();
    const knownInstagrams = new Set<string>();
    const pageSize = Math.max(1, options?.pageSize ?? 1000);
    const MAX_PAGES = Math.max(1, options?.maxPages ?? 500); // Defensive ceiling: up to 500,000 leads

    // 1. User-scoped place IDs across all previous plans
    try {
      let from = 0;
      let lastSeenId: string | number | null = null;
      while (pageCount < MAX_PAGES) {
        pageCount++;
        let query = db
          .from("businesses")
          .select("id, place_id, fingerprints, website, instagram, leads!inner(user_id)")
          .eq("leads.user_id", userId);

        // Explicit country scoping policy:
        // By default, known-ID filtering is USER PORTFOLIO-WIDE across all historical plans and countries.
        // Google Maps Place IDs are globally unique, and lead delivery deduplication (deliver_lead_for_user)
        // is user-wide. Omitting country filtering ensures historical businesses with NULL, empty, or inconsistent
        // country codes are NEVER missed pre-click.
        // If options?.countryScoped is explicitly true and countryCode is provided, we query matching country
        // while EXPLICITLY including NULL and empty country codes so missing metadata rows are not dropped.
        if (options?.countryScoped && countryCode) {
          const normCountry = countryCode.trim().toUpperCase();
          if (typeof query.or === "function") {
            query = query.or(`country_code.eq.${normCountry},country_code.is.null,country_code.eq.`);
          } else if (typeof query.eq === "function") {
            query = query.eq("country_code", countryCode);
          }
        }

        // Enforce deterministic pagination ordering by primary key
        if (typeof query.order === "function") {
          query = query.order("id", { ascending: true });
        }

        let data: any;
        let error: any;

        // Keyset pagination using an immutable cursor (`id > lastSeenId`) prevents index-shifting offset drift
        // from concurrent inserts/deletions. Note: Keyset pagination spans separate HTTP requests and does not
        // provide MVCC snapshot consistency across queries; candidates inserted before the cursor during pagination
        // are caught downstream by authoritative deduplication in `deliver_lead_for_user`.
        // Both `.gt` and `.limit` are required for keyset pagination (standard on production Supabase query builders).
        // If either is missing, fall back to `.range()` for test doubles that only support offset pagination.
        if (typeof query.gt === "function" && typeof query.limit === "function") {
          const res = await (lastSeenId != null ? query.gt("id", lastSeenId).limit(pageSize) : query.limit(pageSize));
          data = res.data;
          error = res.error;
        } else if (typeof query.range === "function") {
          const res = await query.range(from, from + pageSize - 1);
          data = res.data;
          error = res.error;
        } else {
          break;
        }

        if (error || !data || data.length === 0) {
          if (error) {
            console.warn("[discoveryPlanJob] businesses user lookup error in getKnownPlaceIdsForTask:", error);
            if ((error as any)?.code === "57014") {
              await loadUserKnownPlaceIdsTwoStepFallback(
                db,
                userId,
                countryCode,
                options,
                placeIds,
                knownDomains,
                knownInstagrams,
              );
            }
          }
          break;
        }

        for (const row of data) {
          extractPlaceIdsFromRow(row, placeIds);
          extractBrandIdentifiersFromRow(row, knownDomains, knownInstagrams);
        }

        if (data.length > 0) {
          const lastRow = data[data.length - 1];
          if (lastRow && lastRow.id != null) {
            lastSeenId = lastRow.id;
          }
        }

        if (data.length < pageSize) {
          truncationStatus = "complete";
          break;
        }

        if (pageCount >= MAX_PAGES) {
          // Exactly reached MAX_PAGES ceiling with a full page.
          // Probe for 1 overflow record to unambiguously distinguish:
          // 1. Exactly (MAX_PAGES * pageSize) records -> complete
          // 2. More than (MAX_PAGES * pageSize) records -> truncated
          // 3. Probe error -> possibly_truncated
          let probeQuery = db
            .from("businesses")
            .select("id, leads!inner(user_id)")
            .eq("leads.user_id", userId);

          if (options?.countryScoped && countryCode) {
            const normCountry = countryCode.trim().toUpperCase();
            if (typeof probeQuery.or === "function") {
              probeQuery = probeQuery.or(`country_code.eq.${normCountry},country_code.is.null,country_code.eq.`);
            } else if (typeof probeQuery.eq === "function") {
              probeQuery = probeQuery.eq("country_code", countryCode);
            }
          }

          if (lastSeenId != null && typeof probeQuery.gt === "function") {
            probeQuery = probeQuery.gt("id", lastSeenId);
          }
          if (typeof probeQuery.order === "function") {
            probeQuery = probeQuery.order("id", { ascending: true });
          }

          let probeRes: any;
          if (typeof probeQuery.limit === "function") {
            probeRes = await probeQuery.limit(1);
          } else if (typeof probeQuery.range === "function") {
            probeRes = await probeQuery.range(from + pageSize, from + pageSize);
          }

          if (probeRes?.error) {
            truncationStatus = "possibly_truncated";
            console.warn(
              `[discoveryPlanJob] MAX_PAGES ceiling reached (${MAX_PAGES} pages); overflow probe error for user=${userId}, status=possibly_truncated:`,
              probeRes.error,
            );
          } else if (probeRes?.data && probeRes.data.length > 0) {
            truncationStatus = "truncated";
            console.warn(
              `[discoveryPlanJob] MAX_PAGES ceiling reached (${MAX_PAGES} pages, ${pageCount * pageSize} rows); confirmed truncated via overflow probe for user=${userId}`,
            );
          } else {
            truncationStatus = "complete";
            console.info(
              `[discoveryPlanJob] MAX_PAGES ceiling reached exactly at user portfolio boundary (${pageCount * pageSize} rows); complete (not truncated) for user=${userId}`,
            );
          }
          break;
        }

        from += pageSize;
      }
    } catch (userErr) {
      console.warn("[discoveryPlanJob] error in user known place IDs lookup (failing open):", userErr);
    }

    const durationMs = Date.now() - lookupStart;
    if (placeIds.size > 0 || durationMs > 100) {
      console.info(`[discoveryPlanJob] known place IDs loaded: user=${userId} count=${placeIds.size} truncation=${truncationStatus} duration_ms=${durationMs}`);
    }

    const result = Array.from(placeIds);
    Object.defineProperties(result, {
      truncationStatus: { value: truncationStatus, enumerable: false, writable: true },
      totalLoaded: { value: result.length, enumerable: false, writable: true },
      pageCount: { value: pageCount, enumerable: false, writable: true },
      knownDomains: { value: knownDomains, enumerable: false, writable: true },
      knownInstagrams: { value: knownInstagrams, enumerable: false, writable: true },
    });
    return result;
  } catch (err) {
    console.warn("[discoveryPlanJob] failed to load known place IDs for pre-click skip (failing open)", err);
    const emptyResult: string[] = [];
    Object.defineProperties(emptyResult, {
      truncationStatus: { value: "complete" as TruncationStatus, enumerable: false, writable: true },
      totalLoaded: { value: 0, enumerable: false, writable: true },
      pageCount: { value: 0, enumerable: false, writable: true },
      knownDomains: { value: new Set<string>(), enumerable: false, writable: true },
      knownInstagrams: { value: new Set<string>(), enumerable: false, writable: true },
    });
    return emptyResult;
  }
}

export async function getKnownPlaceIdsResultForTask(
  db: any,
  userId: string | undefined,
  countryCode?: string,
  city?: string,
  options?: KnownPlaceIdsOptions,
): Promise<KnownPlaceIdsResult> {
  const arr = await getKnownPlaceIdsForTask(db, userId, countryCode, city, options);
  return {
    placeIds: arr,
    truncationStatus: (arr as any).truncationStatus ?? "complete",
    totalLoaded: arr.length,
    pageCount: (arr as any).pageCount ?? 0,
    knownDomains: (arr as any).knownDomains ?? new Set<string>(),
    knownInstagrams: (arr as any).knownInstagrams ?? new Set<string>(),
  };
}

/**
 * Fallback for `getKnownPlaceIdsForTask` when PostgREST's `businesses` +
 * `leads!inner` lateral join hits a PostgreSQL statement timeout (`57014`).
 * Uses two fast indexed queries: (1) `leads.user_id` -> `business_id` list,
 * then (2) chunked `businesses.id IN (...)` lookups with no lateral join.
 */
async function loadUserKnownPlaceIdsTwoStepFallback(
  db: any,
  userId: string,
  countryCode: string | undefined,
  options: KnownPlaceIdsOptions | undefined,
  placeIds: Set<string>,
  knownDomains: Set<string>,
  knownInstagrams: Set<string>,
): Promise<void> {
  try {
    const businessIds: string[] = [];
    const leadPageSize = 1000;
    let offset = 0;
    for (let page = 0; page < 20; page++) {
      const leadQ = db
        .from("leads")
        .select("business_id")
        .eq("user_id", userId);
      if (typeof leadQ.range !== "function") break;
      const { data, error } = await leadQ.range(offset, offset + leadPageSize - 1);
      if (error || !Array.isArray(data) || data.length === 0) break;
      for (const row of data) {
        if (row?.business_id) businessIds.push(String(row.business_id));
      }
      if (data.length < leadPageSize) break;
      offset += leadPageSize;
    }
    if (businessIds.length === 0) return;

    const uniqueIds = Array.from(new Set(businessIds));
    const CHUNK = 250;
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
      const slice = uniqueIds.slice(i, i + CHUNK);
      let bizQ = db
        .from("businesses")
        .select("id, place_id, fingerprints, website, instagram");
      if (typeof bizQ.in !== "function") break;
      bizQ = bizQ.in("id", slice);
      if (options?.countryScoped && countryCode && typeof bizQ.or === "function") {
        const normCountry = countryCode.trim().toUpperCase();
        bizQ = bizQ.or(`country_code.eq.${normCountry},country_code.is.null,country_code.eq.`);
      }
      const { data, error } = await bizQ;
      if (error || !Array.isArray(data)) continue;
      for (const row of data) {
        extractPlaceIdsFromRow(row, placeIds);
        extractBrandIdentifiersFromRow(row, knownDomains, knownInstagrams);
      }
    }
    console.info(
      `[discoveryPlanJob] getKnownPlaceIdsForTask 57014 fallback succeeded: user=${userId} businesses=${uniqueIds.length} place_ids=${placeIds.size}`,
    );
  } catch (fallbackErr) {
    console.warn("[discoveryPlanJob] getKnownPlaceIdsForTask 57014 fallback failed (failing open):", fallbackErr);
  }
}

export interface RecentlyIneligibleOptions {
  freshnessDays?: number;
  limit?: number;
}

/**
 * Loads Google Maps Place IDs for businesses in `countryCode` that ALREADY
 * completed full website enrichment (`last_verification_kind = 'full'`) within
 * the freshness window (default 7 days) and are STILL missing at least one of
 * the run's required channels (or are disqualified).
 *
 * Skipping these Place IDs pre-click prevents repeat runs from re-clicking,
 * re-enriching, and re-rejecting the exact same uncontactable businesses.
 * Only applies to strict ALL-channel matching (never `match_mode = 'any'`),
 * and only skips exact Place IDs (never brand domains/Instagrams).
 */
export async function getRecentlyIneligiblePlaceIdsForTask(
  db: any,
  countryCode?: string,
  requestedChannels?: readonly string[] | null,
  channelMatchMode?: string | null,
  options?: RecentlyIneligibleOptions,
): Promise<string[]> {
  if (!countryCode || !requestedChannels || requestedChannels.length === 0) return [];
  if (channelMatchMode === "any") return [];

  const envDaysRaw = Number(process.env.RECENT_INELIGIBLE_SKIP_DAYS ?? "14");
  const defaultDays = Number.isFinite(envDaysRaw) ? Math.min(30, Math.max(0, envDaysRaw)) : 14;
  const freshnessDays = options?.freshnessDays ?? defaultDays;
  if (freshnessDays <= 0) return [];

  const normCountry = countryCode.trim().toUpperCase();
  const limit = Math.max(1, Math.min(10000, options?.limit ?? 5000));

  const missingClauses: string[] = ["is_disqualified.eq.true"];
  const reqSet = new Set(requestedChannels.map((c) => c.trim().toLowerCase()));
  if (reqSet.has("email")) missingClauses.push("email.is.null", "email.eq.");
  if (reqSet.has("instagram")) missingClauses.push("instagram.is.null", "instagram.eq.");
  if (reqSet.has("phone")) missingClauses.push("phone.is.null", "phone.eq.");
  if (reqSet.has("website")) missingClauses.push("website.is.null", "website.eq.");

  const cutoffIso = new Date(Date.now() - freshnessDays * 24 * 60 * 60 * 1000).toISOString();

  try {
    let query = db
      .from("businesses")
      .select("place_id, fingerprints")
      .eq("country_code", normCountry);
    if (typeof query?.eq !== "function") return [];
    query = query.eq("last_verification_kind", "full");
    if (typeof query?.gte !== "function") return [];
    query = query.gte("last_verified_at", cutoffIso);
    if (typeof query?.or !== "function") return [];
    query = query.or(missingClauses.join(","));
    if (typeof query?.limit !== "function") return [];
    query = query.limit(limit);

    const { data, error } = await query;
    if (error || !Array.isArray(data) || data.length === 0) {
      return [];
    }

    const placeIds = new Set<string>();
    for (const row of data) {
      extractPlaceIdsFromRow(row, placeIds);
    }
    if (placeIds.size > 0) {
      console.info(
        `[discoveryPlanJob] pre-click ineligible skip snapshot loaded: country=${normCountry} channels=${JSON.stringify([...reqSet])} rows=${data.length} place_ids=${placeIds.size}`,
      );
    }
    return Array.from(placeIds);
  } catch {
    return [];
  }
}

export type CooldownSnapshotResult = {
  placeIds: string[];
  domains: Set<string>;
  instagrams: Set<string>;
};

/**
 * Loads businesses that have reached the 5-user per-profession cooldown
 * (`business_profession_cooldowns.cooldown_until > now()`) for the requesting
 * user's profession. Designed to run in parallel with `getKnownPlaceIdsForTask`
 * via `Promise.all` (0ms extra wall-clock latency), backed by the
 * `idx_bpc_active_cooldown` partial index.
 */
export async function getCooldownSnapshotForTask(
  db: any,
  countryCode?: string,
  professionSlug?: string | null,
  options?: { nowIso?: string; pageSize?: number; maxPages?: number },
): Promise<CooldownSnapshotResult> {
  const placeIds = new Set<string>();
  const domains = new Set<string>();
  const instagrams = new Set<string>();
  if (!db || typeof db.from !== "function") {
    return { placeIds: [], domains, instagrams };
  }

  try {
    const nowIso = options?.nowIso ?? new Date().toISOString();
    const pageSize = options?.pageSize ?? 1000;
    const maxPages = options?.maxPages ?? 50;
    const normalizedCountry = countryCode ? String(countryCode).trim().toUpperCase() : "";
    const validCountry = /^[A-Z]{2}$/.test(normalizedCountry) ? normalizedCountry : "";
    const normalizedProfession =
      typeof professionSlug === "string" && professionSlug.trim().length > 0
        ? professionSlug.trim()
        : "__global__";

    let lastId: string | number | null = null;
    for (let page = 0; page < maxPages; page++) {
      let query = db
        .from("businesses")
        .select(
          "id, place_id, fingerprints, website, instagram, business_profession_cooldowns!inner(profession_slug, cooldown_until)",
        )
        .eq("business_profession_cooldowns.profession_slug", normalizedProfession);

      if (typeof query.gt === "function") {
        query = query.gt("business_profession_cooldowns.cooldown_until", nowIso);
      } else {
        // Test double without .gt() support on inner join — fail open cleanly
        break;
      }

      if (validCountry && typeof query.or === "function") {
        query = query.or(`country_code.eq.${validCountry},country_code.is.null,country_code.eq.`);
      }
      if (typeof query.order === "function") {
        query = query.order("id", { ascending: true });
      }
      if (lastId != null && typeof query.gt === "function") {
        query = query.gt("id", lastId);
      }

      const res = typeof query.limit === "function"
        ? await query.limit(pageSize)
        : typeof query.range === "function"
          ? await query.range(page * pageSize, (page + 1) * pageSize - 1)
          : { data: [], error: null };

      if (res?.error || !Array.isArray(res?.data) || res.data.length === 0) {
        break;
      }

      for (const row of res.data) {
        if (row.place_id && typeof row.place_id === "string") {
          for (const form of expandPlaceIdForms(row.place_id)) {
            placeIds.add(form);
          }
        }
        if (Array.isArray(row.fingerprints)) {
          for (const fp of row.fingerprints) {
            if (typeof fp === "string" && fp.startsWith("place:")) {
              const pid = fp.slice("place:".length).trim();
              if (pid) {
                for (const form of expandPlaceIdForms(pid)) {
                  placeIds.add(form);
                }
              }
            }
          }
        }
        const dom = normalizeBrandDomain(row.website);
        if (dom) domains.add(dom);
        const ig = normalizeBrandInstagram(row.instagram);
        if (ig) instagrams.add(ig);
      }

      const lastRow = res.data[res.data.length - 1];
      if (lastRow?.id != null) {
        lastId = lastRow.id;
      } else {
        break;
      }
      if (res.data.length < pageSize) {
        break;
      }
    }
  } catch (err) {
    console.warn("[discoveryPlanJob] cooldown snapshot lookup failed (failing open):", err);
  }

  return {
    placeIds: Array.from(placeIds),
    domains,
    instagrams,
  };
}

async function runOneAreaAttempt(
  ctx: {
    db: any;
    task: any;
    payload: DiscoveryTaskPayload;
    profiler: JobProfiler;
    provider: ReturnType<typeof getProvider>;
    generator: ReturnType<typeof getGenerator>;
    requestAbort: AbortController;
    observeTerminalPlan: (forceFresh?: boolean) => Promise<RequestTerminalReason | undefined>;
    getLastPlanData?: () => any;
    startedAt: number;
    budgetCoordinator?: CandidateBudgetCoordinator;
    nextAttemptId?: () => string | number;
    cachedKnownPlaceIds?: string[];
  },
  area: string | undefined,
  street?: string,
  /**
   * TASK 1 (live discovery event infrastructure) — 1-indexed worker-slot
   * identity (see googleAreaPool.ts's workerLoop/runArea doc comments).
   * `undefined` on the legacy single-area path (no pool — legacy callers
   * pass nothing), normalized to scout 1 below since that path is, by
   * construction, the only worker running for this task.
   */
  scoutId?: number,
  attemptId?: string | number,
  remainingAreaBudgetMs?: number,
): Promise<AreaAttemptResult> {
  const {
    db,
    task,
    payload,
    profiler,
    provider,
    generator,
    requestAbort,
    observeTerminalPlan,
    startedAt,
    budgetCoordinator = new CityCandidateBudgetCoordinator(task.candidate_budget ?? 40),
  } = ctx;
  const effectiveScoutId = scoutId ?? 1;
  const areaLabel = street ?? area;

  if (budgetCoordinator.isExhausted()) {
    return {
      discovered: 0,
      accepted: 0,
      rejected: 0,
      duplicates: 0,
      failed: 0,
      skipped: 0,
      exhausted: false,
      cityReason: "CITY_NO_PROGRESS",
      shouldRetryTask: false,
    };
  }

  const areaAbort = new AbortController();
  const forwardAbort = () => {
    if (!areaAbort.signal.aborted) {
      areaAbort.abort(requestAbort.signal.reason ?? "REQUEST_ABORTED");
    }
  };
  if (requestAbort.signal.aborted) {
    forwardAbort();
  } else {
    requestAbort.signal.addEventListener("abort", forwardAbort, { once: true });
  }

  const workerId = `area-${areaLabel ?? "root"}-${effectiveScoutId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const unregisterWorker = budgetCoordinator.registerActiveWorker(workerId, () => {
    if (!areaAbort.signal.aborted) {
      areaAbort.abort("BUDGET_EXHAUSTED");
    }
  });

  try {

  let discovered = 0;
  let accepted = 0;
  let rejected = 0;
  let duplicates = 0;
  let failed = 0;
  let skipped = 0;
  const earlyPrunedByChannel: Record<string, number> = {};
  let exhausted = false;
  let lastHeartbeat = Date.now();
  let pythonPerfData: Record<string, unknown> | undefined;
  let bridgeTimings: EngineDoneInfo["bridgeTimings"];
  let progressMarks: EngineDoneInfo["progressMarks"];
  let engineTerminationReason: EngineDoneInfo["terminationReason"];

  const searchTarget = {
    niche: task.niche,
    city: task.city,
    countryCode: task.country_code,
    region: payload.request.region,
    area,
    street,
  };
  const searchQueries = generator.generate(searchTarget);
  const planBrandsForAttempt = payload.planId ? getOrCreatePlanBrandState(payload.planId) : undefined;
  const livePlanSkipForAttempt = payload.planId ? getCachedPlanSkipSnapshot(payload.planId) : undefined;
  const knownPlaceIdSet = new Set<string>(
    ctx.cachedKnownPlaceIds
      ? ctx.cachedKnownPlaceIds
      : await getKnownPlaceIdsForTask(db, task.user_id, task.country_code, task.city),
  );
  if (livePlanSkipForAttempt) {
    for (const pidForm of livePlanSkipForAttempt.mergedPlaceIds) {
      knownPlaceIdSet.add(pidForm);
    }
  }
  if (planBrandsForAttempt) {
    for (const pidForm of planBrandsForAttempt.seenPlaceIds) {
      knownPlaceIdSet.add(pidForm);
    }
  }
  const knownPlaceIds = Array.from(knownPlaceIdSet);
  const taskSeenDomains: Set<string> = (ctx as any).taskSeenDomains ?? new Set<string>((ctx.cachedKnownPlaceIds as any)?.knownDomains ?? []);
  const taskSeenInstagrams: Set<string> = (ctx as any).taskSeenInstagrams ?? new Set<string>((ctx.cachedKnownPlaceIds as any)?.knownInstagrams ?? []);
  const taskInFlightBrands: Set<string> = (ctx as any).taskInFlightBrands ?? new Set<string>();
  const pythonTimer = profiler.timer("python_subprocess_total");

  // Outer loop: one iteration per SearchQuery (most providers produce one;
  // multi-query providers like future Yelp may produce several per niche).
  // Each iteration launches a distinct Python subprocess via provider.search(),
  // so each query allocates its own attempt ID.
  outer: for (let qIdx = 0; qIdx < searchQueries.length; qIdx++) {
    const searchQuery = searchQueries[qIdx];
    // Guarantee that separate subprocesses never reuse the same attempt ID, even if
    // an optional static attemptId parameter was supplied by a caller:
    const currentAttemptId = ctx.nextAttemptId
      ? ctx.nextAttemptId()
      : (attemptId != null ? (qIdx === 0 ? String(attemptId) : `${attemptId}_${qIdx + 1}`) : undefined);
    const searchIterable = provider.search(
      searchQuery,
      searchTarget,
      {
        maxResults: Math.min(task.candidate_budget ?? 40, Math.max(1, budgetCoordinator.getRemainingBudget())),
        candidateBudget: task.candidate_budget,
        discoveryOnly: true,
        // Worker Pools B Step 4: EVERY area belonging to this task shares
        // this SAME path (keyed only by taskId, never by area), so early
        // fingerprint dedup catches the same business found by two
        // overlapping areas — never one SQLite db per area.
        taskDbPath: `data/discovery-${payload.taskId}.db`,
        requestId: payload.planId,
        // Forward ONLY channels Node itself would prune on from discovery
        // data (website/phone) so the engine's detail-panel fast abort and
        // early channel check can run. email/instagram are never forwarded:
        // enrichment can still satisfy them. Omitted when empty.
        requiredChannels: engineRequiredChannels(payload.request.channels),
        knownPlaceIds,
        remainingAreaBudgetMs,
      },
      areaAbort.signal,
      (done) => {
        exhausted = done.exhausted;
        engineTerminationReason = done.terminationReason;
        if (done.success === false) {
          // See discoverJob.ts's onDone callback for the full Part 8
          // explanation. `exhausted` is guaranteed false in this branch
          // already; this is log-level visibility only — persisting
          // `success`/`failureReason` into discovery_tasks itself would
          // need a schema change (new columns + the `p_exhausted` RPC
          // below updated to accept them) that's out of scope for this
          // pass. Flagged here rather than silently applied.
          console.warn(
            `[discoveryPlanJob] engine discovery FAILED for task=${payload.taskId} area=${area ?? "n/a"} — ` +
              `reason=${done.failureReason} detail=${done.failureDetail ?? "n/a"}`,
          );
        }
        if (done.perf) pythonPerfData = done.perf;
        bridgeTimings = done.bridgeTimings;
        progressMarks = done.progressMarks;
        pythonTimer.end();
      },
    );

    const searchIterator = searchIterable[Symbol.asyncIterator]();
    const inFlight = new Set<Promise<void>>();

    while (true) {
      if (budgetCoordinator.isExhausted() || areaAbort.signal.aborted || requestAbort.signal.aborted || (await observeTerminalPlan())) {
        break;
      }

      // Backpressure: pause pulling from provider until an in-flight slot opens up
      if (inFlight.size >= MAX_CANDIDATE_CONCURRENCY) {
        await Promise.race(inFlight);
      }

      if (budgetCoordinator.isExhausted() || areaAbort.signal.aborted || requestAbort.signal.aborted || (await observeTerminalPlan())) {
        break;
      }

      let next: IteratorResult<EngineLead>;
      try {
        next = await searchIterator.next();
      } catch (iterErr) {
        console.warn(`[discoveryPlanJob] search iterator read error for task=${payload.taskId}:`, iterErr);
        break;
      }

      if (next.done) {
        break;
      }

      const lead = next.value;

      if (!budgetCoordinator.tryAdmitCandidate()) {
        traceLog(`CANDIDATE_BUDGET_EXHAUSTED city_budget=${budgetCoordinator.initialBudget}`);
        break;
      }

      // ── Heartbeat pulse ──────────────────────────────────────────────────
      if (Date.now() - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
        heartbeat(payload.taskId);
        lastHeartbeat = Date.now();
      }

      // ── Mid-loop cancellation check ─────────────────────────────────────
      const tMid = profiler.timer("mid_loop_cancel_check");
      const terminalCheck = await observeTerminalPlan();
      tMid.end();
      const midCheck = ctx.getLastPlanData ? ctx.getLastPlanData() : null;
      if (midCheck) {
        console.info(`[discovery-plan] progress delivered=${midCheck.delivered_count}/${midCheck.requested_count} (plan-level target denominator)`);
      }
      if (terminalCheck) {
        break;
      }

      discovered += 1;
      const placeId = (typeof lead.place_id === "string" ? lead.place_id : undefined) ||
        lead.fingerprints?.find((fp: string) => fp.startsWith("place:"))?.slice("place:".length) || null;
      const rawPid = lead._pipeline_id ?? `local:${discovered}`;
      const pid = buildCandidateCorrelationId({
        placeId,
        effectiveScoutId,
        attemptId: currentAttemptId,
        rawPid,
        discoveredSeq: discovered,
      });

      // Collect all canonical Place ID forms for this candidate so both
      // concurrent areas (in-flight short-circuit) and subsequent areas
      // (pre-click 0ms skip) never re-click or re-enrich the same business.
      const candidatePidForms = new Set<string>();
      if (placeId) {
        for (const f of expandPlaceIdForms(placeId)) candidatePidForms.add(f);
      }
      for (const fp of lead.fingerprints ?? []) {
        if (fp.startsWith("place:")) {
          const val = fp.slice("place:".length);
          for (const f of expandPlaceIdForms(val)) candidatePidForms.add(f);
        } else if (fp.startsWith("map:")) {
          const val = fp.slice("map:".length);
          for (const f of expandPlaceIdForms(val)) candidatePidForms.add(f);
        }
      }

      const alreadySeenInPlan =
        planBrandsForAttempt !== undefined &&
        candidatePidForms.size > 0 &&
        Array.from(candidatePidForms).some((f) => planBrandsForAttempt.seenPlaceIds.has(f));

      for (const f of candidatePidForms) {
        knownPlaceIds.push(f);
        planBrandsForAttempt?.seenPlaceIds.add(f);
        livePlanSkipForAttempt?.mergedPlaceIds.add(f);
      }

      const funnel = getCandidateFunnelTracker(payload.planId);
      funnel.recordDiscovered(pid);
      traceLog(`PIPELINE ${pid}`);
      traceLog(`DISCOVERED name=${JSON.stringify(lead.name)}`);
      publishDiscoveryLiveEvent(candidateDiscoveredEvent(payload.planId, effectiveScoutId, pid, lead.name, areaLabel));

      if (alreadySeenInPlan) {
        duplicates += 1;
        funnel.recordDuplicateSkipped("in_run_plan_seen_place_id", pid);
        traceLog(`PIPELINE ${pid}`);
        traceLog(`EXITED HERE`);
        traceLog(`reason=duplicate_seen_in_current_plan:placeId=${placeId}`);
        publishDiscoveryLiveEvent(
          candidateRejectedEvent(
            payload.planId,
            effectiveScoutId,
            pid,
            "duplicate_already_owned_by_user",
            areaLabel,
            lead.name,
            "duplicate",
          ),
        );
        continue;
      }

      if (street) {
        const isDirectStreetMatch = lead.address ? isAddressOnStreet(lead.address, street) : false;
        const addrLower = (lead.address ?? "").toLowerCase();
        const cityLower = (task.city ?? "").toLowerCase();
        const regionLower = (payload.request?.region ?? "").toLowerCase();
        const countryLower = (task.country_code ?? "").toLowerCase();
        const isUSAddress = countryLower === "us" && (
          /\b(al|ak|az|ar|ca|co|ct|de|fl|ga|hi|id|il|in|ia|ks|ky|la|me|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy)\b/i.test(addrLower) ||
          /\b\d{5}(?:-\d{4})?\b/.test(addrLower) ||
          addrLower.includes("usa") ||
          addrLower.includes("united states") ||
          countryLower === "us"
        );
        const isCityScopeMatch = !lead.address || (cityLower && addrLower.includes(cityLower)) || (regionLower && addrLower.includes(regionLower)) || isUSAddress || (countryLower && addrLower.includes(countryLower));

        if (!isDirectStreetMatch && !isCityScopeMatch) {
          rejected += 1;
          funnel.recordQualityRejection("outside_geographic_scope", pid);
          traceLog(`PIPELINE ${pid}`);
          traceLog(`EXITED HERE`);
          traceLog(`reason=outside_geographic_scope:street=${street},city=${task.city},address=${lead.address ?? ""}`);
          publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, "outside_geographic_scope", areaLabel));
          continue;
        }
      }
      if (!(lead as any).country_code && task.country_code) {
        (lead as any).country_code = task.country_code;
      }
      const validation = validateDiscoveryCandidate(lead);
      if (!validation.valid) {
        rejected += 1;
        funnel.recordQualityRejection(`validateDiscoveryCandidate:${validation.reason}`, pid);
        traceLog(`PIPELINE ${pid}`);
        traceLog(`EXITED HERE`);
        traceLog(`reason=validateDiscoveryCandidate:${validation.reason}`);
        publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, `validateDiscoveryCandidate:${validation.reason}`, areaLabel));
        continue;
      }

      const candidateNiche = lead.niche ?? task.niche;
      if (candidateNiche) {
        const relevance = evaluateNicheRelevance(
          candidateNiche,
          lead.category,
          lead.name,
          lead.categories && lead.categories.length > 0
            ? { secondaryCategories: lead.categories }
            : undefined,
        );
        if (relevance.status === "mismatch") {
          rejected += 1;
          const reason = `niche_mismatch:${relevance.reason}`;
          funnel.recordQualityRejection(reason, pid);
          traceLog(`PIPELINE ${pid}`);
          traceLog(`EXITED HERE`);
          traceLog(`reason=${reason}`);
          publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, reason, areaLabel, lead.name, "invalid_business"));
          continue;
        }
      }

      const quality = evaluateLeadQuality({ rating: lead.rating, reviews: lead.reviews }, undefined, {
        strictReviews: true,
      });
      if (quality.reject) {
        rejected += 1;
        funnel.recordQualityRejection(quality.reason, pid);
        traceLog(`PIPELINE ${pid}`);
        traceLog(`EXITED HERE`);
        traceLog(`reason=${quality.reason}`);
        publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, quality.reason, areaLabel));
        continue;
      }

      const requestedChannels = payload.request.channels;
      const earlyPrune = evaluateEarlyChannelPrune(lead, requestedChannels);
      if (earlyPrune.prune) {
        rejected += 1;
        funnel.recordMissingChannelRejection(earlyPrune.missing, pid);
        for (const ch of earlyPrune.missing) earlyPrunedByChannel[ch] = (earlyPrunedByChannel[ch] ?? 0) + 1;
        traceLog(`PIPELINE ${pid}`);
        traceLog(`EXITED HERE`);
        traceLog(`reason=${earlyPrune.reason},phone=${JSON.stringify(lead.phone)},website=${JSON.stringify(lead.website)}`);
        publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, earlyPrune.reason, areaLabel));
        continue;
      }

      // ── Brand-level duplicate check (0ms in-memory set) ──
      // If the user already owns a lead with this brand domain or Instagram handle,
      // skip immediately to protect user credits and prevent duplicate branch pitches.
      const initialBrandDomain = normalizeBrandDomain(lead.website);
      const initialBrandIg = normalizeBrandInstagram(lead.instagram);
      if (
        (initialBrandDomain && (taskSeenDomains.has(initialBrandDomain) || taskInFlightBrands.has(`web:${initialBrandDomain}`))) ||
        (initialBrandIg && (taskSeenInstagrams.has(initialBrandIg) || taskInFlightBrands.has(`ig:${initialBrandIg}`)))
      ) {
        duplicates += 1;
        funnel.recordDuplicateSkipped("brand_portfolio_duplicate", pid);
        traceLog(`PIPELINE ${pid}`);
        traceLog(`EXITED HERE`);
        traceLog(`reason=duplicate_brand_already_owned_by_user:domain=${initialBrandDomain},ig=${initialBrandIg}`);
        publishDiscoveryLiveEvent(
          candidateRejectedEvent(
            payload.planId,
            effectiveScoutId,
            pid,
            "duplicate_already_owned_by_user",
            areaLabel,
            lead.name,
            "duplicate",
          ),
        );
        continue;
      }

      if (requestAbort.signal.aborted || (await observeTerminalPlan())) {
        skipped += 1;
        traceLog(`PIPELINE ${pid}`);
        traceLog(`EXITED HERE`);
        traceLog(`reason=plan_terminal_or_aborted_skipped`);
        break;
      }

      // Dispatch candidate ingestion to bounded pool
      const candidateTask = (async () => {
        const inFlightKeys: string[] = [];
        if (initialBrandDomain) {
          const k = `web:${initialBrandDomain}`;
          taskInFlightBrands.add(k);
          inFlightKeys.push(k);
        }
        if (initialBrandIg) {
          const k = `ig:${initialBrandIg}`;
          taskInFlightBrands.add(k);
          inFlightKeys.push(k);
        }

        const cleanupInFlight = () => {
          for (const k of inFlightKeys) {
            taskInFlightBrands.delete(k);
          }
        };

        try {
  // ── Pre-upsert user-owned lead check (0ms in-memory when complete portfolio loaded) ──
          if (payload.request.userId && placeId) {
            const planSkip = getCachedPlanSkipSnapshot(payload.planId);
            let ownedInMemory = false;
            if (planSkip?.ownedComplete) {
              for (const form of expandPlaceIdForms(placeId)) {
                if (planSkip.ownedPlaceIds.has(form)) {
                  ownedInMemory = true;
                  break;
                }
              }
            }
            if (ownedInMemory) {
              cleanupInFlight();
              duplicates += 1;
              funnel.recordDuplicateSkipped("pre_upsert_owned_lead", pid);
              traceLog(`PIPELINE ${pid}`);
              traceLog(`EXITED HERE`);
              traceLog(`reason=duplicate_already_owned_by_user:in_memory_portfolio,pre-upsert`);
              publishDiscoveryLiveEvent(
                candidateRejectedEvent(
                  payload.planId,
                  effectiveScoutId,
                  pid,
                  "duplicate_already_owned_by_user",
                  areaLabel,
                  lead.name,
                  "duplicate",
                ),
              );
              return;
            }
            // Only hit Supabase for pre-upsert owned check if we do NOT have a
            // complete in-memory user portfolio snapshot (deliver_lead_for_user
            // still enforces DB-level uniqueness atomically as the final gate).
            if (!planSkip?.ownedComplete) {
              const preOwned = await checkUserAlreadyOwnsCandidate({
                db,
                userId: payload.request.userId,
                placeId,
              });
              if (preOwned.owned) {
                cleanupInFlight();
                duplicates += 1;
                funnel.recordDuplicateSkipped("pre_upsert_owned_lead", pid);
                traceLog(`PIPELINE ${pid}`);
                traceLog(`EXITED HERE`);
                traceLog(`reason=duplicate_already_owned_by_user:businessId=${preOwned.businessId},pre-upsert`);
                publishDiscoveryLiveEvent(
                  candidateRejectedEvent(
                    payload.planId,
                    effectiveScoutId,
                    pid,
                    "duplicate_already_owned_by_user",
                    areaLabel,
                    lead.name,
                    "duplicate",
                  ),
                );
                return;
              }
            }
          }

          let businessId: string;
          try {
            const tUpsert = profiler.timer("business_upsert");
            businessId = await upsertBusinessFromEngineLead(lead, payload.request.region, undefined, payload.request.scrapeJobId);
            tUpsert.end();
          } catch (upsertErr) {
            cleanupInFlight();
            const message = upsertErr instanceof Error ? upsertErr.message : String(upsertErr);
            if (message.includes("Ambiguous business match")) {
              rejected += 1;
              funnel.recordDuplicateSkipped("ambiguous_business_match", pid);
              traceLog(`PIPELINE ${pid}`);
              traceLog(`EXITED HERE`);
              traceLog(`reason=ambiguous_business_match:error=${JSON.stringify(message)}`);
              publishDiscoveryLiveEvent(
                candidateRejectedEvent(payload.planId, effectiveScoutId, pid, "ambiguous_business_match", areaLabel, lead.name, "duplicate"),
              );
              return;
            }
            console.error(`[discoveryPlanJob] business upsert failed for pid=${pid} name=${lead.name}`, upsertErr);
            failed += 1;
            traceLog(`PIPELINE ${pid}`);
            traceLog(`EXITED HERE`);
            traceLog(`reason=upsert_failed:error=${JSON.stringify(message)}`);
            publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, "system_error_upsert_failed", areaLabel));
            return;
          }

          if (requestAbort.signal.aborted || (await observeTerminalPlan())) {
            cleanupInFlight();
            skipped += 1;
            traceLog(`PIPELINE ${pid}`);
            traceLog(`EXITED HERE`);
            traceLog(`reason=plan_terminal_or_aborted_skipped`);
            return;
          }

          traceLog(`BUSINESS_UPSERTED businessId=${businessId}`);

          // ── Early user duplicate check: skip before expensive enrichment ──
          // When a complete in-memory user portfolio snapshot was loaded AND we
          // already checked `placeId` pre-upsert, avoid a redundant per-candidate
          // Supabase round-trip (`deliver_lead_for_user` still enforces DB-level
          // uniqueness atomically on delivery).
          const postUpsertPlanSkip = getCachedPlanSkipSnapshot(payload.planId);
          const alreadyCheckedOwnedInMemory = Boolean(postUpsertPlanSkip?.ownedComplete && placeId);
          if (payload.request.userId && !alreadyCheckedOwnedInMemory) {
            const { data: existingUserLead } = await db
              .from("leads")
              .select("id")
              .eq("user_id", payload.request.userId)
              .eq("business_id", businessId)
              .maybeSingle();

            if (existingUserLead) {
              cleanupInFlight();
              duplicates += 1;
              funnel.recordDuplicateSkipped("post_upsert_owned_lead", pid);
              traceLog(`PIPELINE ${pid}`);
              traceLog(`EXITED HERE`);
              traceLog(`reason=duplicate_already_owned_by_user:businessId=${businessId},already owned by user`);
              publishDiscoveryLiveEvent(
                candidateRejectedEvent(
                  payload.planId,
                  effectiveScoutId,
                  pid,
                  "duplicate_already_owned_by_user",
                  areaLabel,
                  lead.name,
                  "duplicate",
                ),
              );
              return;
            }
          }

          funnel.recordEligibleForEnrichment(pid);

          let deliverable = lead;
          let inlineEnrichmentCompleted = false;
          let inlineEnrichmentRecoveryQueued = false;
          const needsEnrichmentToDecide =
            requestedChannels.some((c) => c === "email" || c === "instagram") ||
            (!channelsSatisfied(lead, requestedChannels) && Boolean(lead.website));

          if (needsEnrichmentToDecide) {
            const tEnsureStart = Date.now();
            traceLog(`ENSURE_ENRICHED_START`);
            try {
              const tEnsure = profiler.timer("ensure_enriched");
              const enrichOutcome = await ensureEnriched(businessId, {
                requiredChannels: requestedChannels,
                deferScoreEnqueue: true,
              });
              tEnsure.end();
              inlineEnrichmentCompleted = Boolean(enrichOutcome?.enrichmentCompleted);
              inlineEnrichmentRecoveryQueued = Boolean(enrichOutcome?.recoveryEnqueued);
              traceLog(`ENSURE_ENRICHED_END duration=${Date.now() - tEnsureStart}ms status=${enrichOutcome?.status ?? "unknown"}`);
            } catch (enrichErr) {
              const message = enrichErr instanceof Error ? enrichErr.message : String(enrichErr);
              console.warn(`[discoveryTask] ensureEnriched/ensureIntelligence non-fatal error for businessId=${businessId}`, enrichErr);
              funnel.recordEnrichmentFailure("ensureEnriched_threw", pid);
              traceLog(`ENSURE_ENRICHED_END duration=${Date.now() - tEnsureStart}ms (non-fatal error: ${message})`);
            }

            const { data: enriched } = await db.from("businesses")
              .select("name, category, address, email, phone, instagram, website, field_provenance, website_is_weak, ssl_valid, load_time_ms, seo, blog, signals, raw_data")
              .eq("id", businessId).maybeSingle();
            const contactAudit = (enriched?.signals as Record<string, unknown> | undefined)?.contact_audit as Record<string, unknown> | undefined;
            const persistedCtx = extractPersistedBusinessGateContext(
              enriched as Record<string, unknown> | null,
              lead.categories,
            );
            const websiteReachable = deriveWebsiteReachable(enriched?.signals as Record<string, unknown> | undefined) ?? persistedCtx.websiteReachable ?? undefined;
            const candidateCountry = (lead as any).country_code ?? task.country_code ?? null;

            deliverable = {
              ...mergeEnrichedChannels(
                lead,
                enriched
                  ? {
                      ...enriched,
                      website_reachable: websiteReachable ?? null,
                    }
                  : enriched,
                { countryCode: candidateCountry },
              ),
              ...(lead.address ? { address: cleanRawAddress(lead.address) || lead.address } : {}),
              ...(websiteReachable !== undefined ? { website_reachable: websiteReachable } : {}),
              ...(enriched?.website_is_weak !== undefined ? { website_is_weak: enriched.website_is_weak } : {}),
              ...(enriched?.ssl_valid !== undefined ? { ssl_valid: enriched.ssl_valid } : {}),
              ...(enriched?.load_time_ms !== undefined ? { load_time_ms: enriched.load_time_ms } : {}),
              ...(enriched?.seo !== undefined ? { seo: enriched.seo as Record<string, unknown> } : {}),
              ...(enriched?.blog !== undefined ? { blog: enriched.blog as Record<string, unknown> } : {}),
            };
            const channelMatchMode = (payload.request?.channelMatch as "all" | "any_of_priority") ?? "all";
            const universalVerdict = enriched
              ? evaluateUniversalQualityGate({
                  requestedNiche: candidateNiche,
                  name: enriched.name ?? lead.name,
                  category: enriched.category ?? lead.category,
                  secondaryCategories: persistedCtx.secondaryCategories,
                  websiteTitle: persistedCtx.websiteTitle,
                  websiteDescription: persistedCtx.websiteDescription,
                  rating: lead.rating,
                  reviews: lead.reviews,
                  mapsAddress: lead.address,
                  storedAddress: enriched.address ?? null,
                  websiteAddresses: persistedCtx.websiteAddresses,
                  addressProvenanceStatus: persistedCtx.addressProvenanceStatus,
                  isMultiLocationHint: persistedCtx.isMultiLocationHint,
                  countryCode: candidateCountry,
                  email: deliverable.email,
                  phone: deliverable.phone,
                  instagram: deliverable.instagram,
                  website: deliverable.website,
                  websiteReachable: websiteReachable ?? null,
                  fieldProvenance: (deliverable.field_provenance as Record<string, unknown> | null | undefined) ?? null,
                  requestedChannels,
                  channelMatchMode,
                  isDisqualified: Boolean(lead.is_disqualified),
                  closed: Boolean(lead.closed),
                  rejectReviewRequiredNiche: true,
                  skipQualityCheck: true,
                })
              : ({
                  accepted: false,
                  category: "channel_gate" as const,
                  reason: "missing_enriched_business_row",
                  missingChannels: requestedChannels,
                  channelFailures: [],
                });

            if (!universalVerdict.accepted && (universalVerdict.category === "niche_mismatch" || universalVerdict.category === "niche_review_required")) {
              cleanupInFlight();
              rejected += 1;
              const reason = `post_enrichment_niche_mismatch:${universalVerdict.nicheEvaluation?.reason ?? universalVerdict.reason}`;
              funnel.recordQualityRejection(reason, pid);
              traceLog(`PIPELINE ${pid}`);
              traceLog(`EXITED HERE`);
              traceLog(`reason=${reason}`);
              publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, reason, areaLabel, lead.name, "invalid_business"));
              return;
            }
            if (!universalVerdict.accepted && universalVerdict.category === "address_conflict") {
              cleanupInFlight();
              rejected += 1;
              funnel.recordQualityRejection(universalVerdict.reason, pid);
              traceLog(`PIPELINE ${pid}`);
              traceLog(`EXITED HERE`);
              traceLog(`reason=${universalVerdict.reason}`);
              publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, universalVerdict.reason, areaLabel, lead.name, "invalid_business"));
              return;
            }

            const satisfied = Boolean(enriched) && universalVerdict.accepted;
            traceLog(`CHANNELS_AFTER_ENRICHMENT email=${!!enriched?.email}, phone=${!!enriched?.phone}, instagram=${!!enriched?.instagram}, website=${!!enriched?.website}`);
            traceLog(`CHANNELS_SATISFIED=${satisfied}`);
            if (!satisfied) {
              cleanupInFlight();
              rejected += 1;
              const missingNow = !universalVerdict.accepted ? (universalVerdict.missingChannels ?? []) : [];
              const failureSummary = !universalVerdict.accepted
                ? (universalVerdict.channelFailures ?? []).map((f) => `${f.channel}:${f.status}(${f.reason})`).join(",")
                : "";
              funnel.recordMissingChannelRejection(missingNow, pid);
              traceLog(`PIPELINE ${pid}`);
              traceLog(`EXITED HERE`);
              traceLog(`reason=post_enrichment_channel_gate:requested=${JSON.stringify(requestedChannels)},failures=${failureSummary},reachable=${websiteReachable},homepage_fetch_failed=${contactAudit?.homepage_fetch_failed ?? false},row=${JSON.stringify(enriched)}`);
              console.log(`[candidate-audit][${pid}] stage=post_enrichment_channel_gate decision=rejected requested=${JSON.stringify(requestedChannels)} failures=${failureSummary} reachable=${websiteReachable} homepage_fetch_failed=${contactAudit?.homepage_fetch_failed ?? false}`);
              publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, `post_enrichment_channel_gate:requested=${JSON.stringify(requestedChannels)}`, areaLabel));
              return;
            }

            // Post-enrichment brand-level dedup (catches brands discovered via website crawl)
            const enrichedBrandDomain = normalizeBrandDomain(deliverable.website);
            const enrichedBrandIg = normalizeBrandInstagram(deliverable.instagram);
            if (
              (enrichedBrandDomain && (taskSeenDomains.has(enrichedBrandDomain) || (taskInFlightBrands.has(`web:${enrichedBrandDomain}`) && !inFlightKeys.includes(`web:${enrichedBrandDomain}`)))) ||
              (enrichedBrandIg && (taskSeenInstagrams.has(enrichedBrandIg) || (taskInFlightBrands.has(`ig:${enrichedBrandIg}`) && !inFlightKeys.includes(`ig:${enrichedBrandIg}`))))
            ) {
              duplicates += 1;
              cleanupInFlight();
              funnel.recordDuplicateSkipped("brand_portfolio_duplicate", pid);
              traceLog(`PIPELINE ${pid}`);
              traceLog(`EXITED HERE`);
              traceLog(`reason=duplicate_brand_already_owned_by_user:domain=${enrichedBrandDomain},ig=${enrichedBrandIg}`);
              publishDiscoveryLiveEvent(
                candidateRejectedEvent(
                  payload.planId,
                  effectiveScoutId,
                  pid,
                  "duplicate_already_owned_by_user",
                  areaLabel,
                  deliverable.name,
                  "duplicate",
                ),
              );
              return;
            }

            if (channelMatchMode === "any_of_priority") {
              const missingNow = requestedChannels.filter((c) => !channelsSatisfied(deliverable, [c]));
              (deliverable as any).missing_channels = missingNow;
            }

            const sources: ContactSource[] = [];
            if (lead.phone && isValidPhone(lead.phone)) sources.push("google_maps");
            if (enriched?.phone && isValidPhone(enriched.phone) && enriched.phone !== lead.phone) sources.push("website_homepage");
            if (enriched?.email && isValidEmail(enriched.email)) sources.push("website_homepage");
            if (sources.length === 0) sources.push(lead.maps_link ? "google_maps" : "website_homepage");
            funnel.recordContactExtracted(sources, pid);
          } else {
            // Phase 3: Even when inline enrichment is skipped (e.g. phone-only or
            // website-only requests already present on Maps), enforce the exact
            // same universal quality gate before delivery.
            const candidateCountry = (lead as any).country_code ?? task.country_code ?? null;
            const channelMatchMode = (payload.request?.channelMatch as "all" | "any_of_priority") ?? "all";
            const directCtx = extractPersistedBusinessGateContext(
              lead as unknown as Record<string, unknown>,
              lead.categories,
            );
            const directVerdict = evaluateUniversalQualityGate({
              requestedNiche: candidateNiche,
              name: lead.name,
              category: lead.category,
              secondaryCategories: directCtx.secondaryCategories,
              websiteTitle: directCtx.websiteTitle,
              websiteDescription: directCtx.websiteDescription,
              rating: lead.rating,
              reviews: lead.reviews,
              mapsAddress: lead.address,
              websiteAddresses: directCtx.websiteAddresses,
              addressProvenanceStatus: directCtx.addressProvenanceStatus,
              isMultiLocationHint: directCtx.isMultiLocationHint,
              countryCode: candidateCountry,
              email: deliverable.email,
              phone: deliverable.phone,
              instagram: deliverable.instagram,
              website: deliverable.website,
              websiteReachable: directCtx.websiteReachable,
              fieldProvenance: (deliverable.field_provenance as Record<string, unknown> | null | undefined) ?? null,
              requestedChannels,
              channelMatchMode,
              isDisqualified: Boolean(lead.is_disqualified),
              closed: Boolean(lead.closed),
              rejectReviewRequiredNiche: true,
              skipQualityCheck: true,
            });
            if (!directVerdict.accepted) {
              cleanupInFlight();
              rejected += 1;
              if (directVerdict.category === "channel_gate") {
                funnel.recordMissingChannelRejection(directVerdict.missingChannels ?? requestedChannels, pid);
              } else {
                funnel.recordQualityRejection(directVerdict.reason, pid);
              }
              traceLog(`PIPELINE ${pid}`);
              traceLog(`EXITED HERE`);
              traceLog(`reason=direct_universal_gate:${directVerdict.reason}`);
              publishDiscoveryLiveEvent(
                candidateRejectedEvent(
                  payload.planId,
                  effectiveScoutId,
                  pid,
                  directVerdict.reason,
                  areaLabel,
                  lead.name,
                  "invalid_business",
                ),
              );
              return;
            }
          }

          // Cost Optimization Phase A / A.1 (A1 / F2): Candidate passed channel & brand gates.
          // Only enqueue background `business.enrich` when inline enrichment did NOT
          // already complete (and did not already dispatch async timeout recovery).
          // Pass `reopenCompleted: false` so an already-completed enrichment is never
          // reopened into a duplicate full website crawl.
          //
          // CRITICAL (F2): Only treat `backgroundEnrichChainedToScore = true` when THIS
          // invocation explicitly queued a background `business.enrich` job (`"enqueued"`
          // or `inlineEnrichmentRecoveryQueued`). NEVER assume an `"already_in_flight"`
          // enrichment will chain into `business.score` — it may belong to an unrelated
          // inline `ensureEnriched(..., { deferScoreEnqueue: true })` run that gets rejected!
          let backgroundEnrichChainedToScore = inlineEnrichmentRecoveryQueued;
          if (!inlineEnrichmentCompleted && !inlineEnrichmentRecoveryQueued) {
            const tEnqueue = profiler.timer("enqueue_enrich");
            const enrichEnqueueOutcome = await enqueueBusinessProcessing(businessId, "enrich", { reopenCompleted: false });
            tEnqueue.end();
            backgroundEnrichChainedToScore = enrichEnqueueOutcome === "enqueued";
          }

          if (requestAbort.signal.aborted || (await observeTerminalPlan())) {
            cleanupInFlight();
            skipped += 1;
            traceLog(`PIPELINE ${pid}`);
            traceLog(`EXITED HERE`);
            traceLog(`reason=plan_terminal_or_aborted_skipped`);
            return;
          }

          traceLog(`DELIVER_LEAD_START`);
          funnel.recordReachingDelivery(pid);
          let delivery: DeliveryResult;
          try {
            const tDeliver = profiler.timer("deliver_lead");
            delivery = await deliverLead(deliverable, {
              userId: payload.request.userId,
              professionSlug: payload.request.professionSlug,
              discoveryMode: "live",
              scrapeJobId: payload.request.scrapeJobId,
              dailyLimit: payload.request.dailyLimit,
              monthlyLimit: payload.request.monthlyLimit,
              discoveryPlanId: payload.planId,
            }, payload.request.region, businessId);
            tDeliver.end();
          } catch (deliverErr) {
            cleanupInFlight();
            const message = deliverErr instanceof Error ? deliverErr.message : String(deliverErr);
            console.error(`[discoveryPlanJob] deliverLead failed for pid=${pid} businessId=${businessId}`, deliverErr);
            failed += 1;
            traceLog(`PIPELINE ${pid}`);
            traceLog(`EXITED HERE`);
            traceLog(`reason=deliver_lead_failed:error=${JSON.stringify(message)}`);
            publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, "system_error_deliver_failed", areaLabel));
            return;
          }
          traceLog(`DELIVER_LEAD_END result=${JSON.stringify(delivery)}`);

          if (delivery.limitReached) {
            cleanupInFlight();
            skipped += 1;
            traceLog(`PIPELINE ${pid}`);
            traceLog(`EXITED HERE`);
            traceLog(`reason=plan_limit_reached:no leads row inserted,delivery=${JSON.stringify(delivery)}`);
            publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, "plan_limit_reached", areaLabel));
            await observeTerminalPlan(true);
            return;
          }
          if (!delivery.wasNewForUser) {
            cleanupInFlight();
            traceLog(`PIPELINE ${pid}`);
            traceLog(`EXITED HERE`);
            traceLog(`reason=duplicate_already_owned_by_user:businessId=${businessId},no new leads row inserted`);
            funnel.recordDuplicateSkipped("authoritative_delivery_dedup", pid);
            publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, "duplicate_already_owned_by_user", areaLabel));
            duplicates += 1;
            return;
          }

          // Cost Optimization Phase A / A.1 (A2 / F2): Enqueue downstream `business.score`
          // (baseline lead backfill + Opportunity Intelligence audit scheduling)
          // ONLY after authoritative delivery succeeds (`delivery.wasNewForUser`)
          // and whenever THIS invocation did not freshly enqueue a background `business.enrich`
          // job guaranteed to chain into `business.score`.
          if (!backgroundEnrichChainedToScore) {
            try {
              await enqueueBusinessProcessing(businessId, "score");
            } catch (scoreEnqErr) {
              console.warn(`[discoveryPlanJob] non-fatal post-delivery score enqueue failed for businessId=${businessId}:`, scoreEnqErr);
            }
          }

          // Register brand domain and Instagram handle to permanently protect this task from duplicate branches
          if (initialBrandDomain) taskSeenDomains.add(initialBrandDomain);
          if (initialBrandIg) taskSeenInstagrams.add(initialBrandIg);
          const finalBrandDomain = normalizeBrandDomain(deliverable.website);
          const finalBrandIg = normalizeBrandInstagram(deliverable.instagram);
          if (finalBrandDomain) taskSeenDomains.add(finalBrandDomain);
          if (finalBrandIg) taskSeenInstagrams.add(finalBrandIg);
          if (placeId) {
            const liveSkip = getCachedPlanSkipSnapshot(payload.planId);
            if (liveSkip) {
              for (const form of expandPlaceIdForms(placeId)) {
                liveSkip.ownedPlaceIds.add(form);
                liveSkip.mergedPlaceIds.add(form);
              }
            }
          }
          cleanupInFlight();

          funnel.recordDelivered(pid);

          traceLog(`INSERT_LEAD_START`);
          traceLog(`INSERT_LEAD_END leadId=<unavailable from discoveryPlanJob.ts — DeliveryResult has no leads.id field>`);

          profiler.mark("first_lead_delivered");
          const elapsedMs = Date.now() - startedAt;
          recordTimeToFirstLead(payload.planId, elapsedMs);
          accepted += 1;
          publishDiscoveryLiveEvent(leadDeliveredEvent(payload.planId, effectiveScoutId, pid, lead.name, areaLabel));
          const elapsedSec = elapsedMs / 1000;
          const leadsPerMin = elapsedSec > 0 ? ((accepted / elapsedSec) * 60).toFixed(1) : "0.0";
          const rawPerMin = elapsedSec > 0 ? ((discovered / elapsedSec) * 60).toFixed(1) : "0.0";
          console.info(
            `[discovery-sla] scope=${street ? "per_street" : "per_area"} plan=${payload.planId} task=${payload.taskId} accepted=${accepted} ` +
              `target=${payload.request?.quantity ?? "n/a"} discovered=${discovered} rejected=${rejected} duplicates=${duplicates} ` +
              `elapsed_ms=${elapsedMs} leads_per_min=${leadsPerMin} raw_per_min=${rawPerMin}`,
          );
          console.log(`FINISHED`);
          await observeTerminalPlan(true);
        } catch (taskErr) {
          cleanupInFlight();
          const message = taskErr instanceof Error ? taskErr.message : String(taskErr);
          console.error(`[discoveryPlanJob] unhandled candidate task failure for pid=${pid}:`, taskErr);
          failed += 1;
          publishDiscoveryLiveEvent(candidateRejectedEvent(payload.planId, effectiveScoutId, pid, "system_error_task_failed", areaLabel));
        }
      })();

      const wrapped = candidateTask.finally(() => {
        inFlight.delete(wrapped);
      });
      inFlight.add(wrapped);
    } // end while (true)

    // Safely dispose iterator if aborted / broken out
    try {
      await searchIterator.return?.(undefined);
    } catch {
      // Iterator return error ignored on cleanup
    }

    // Drain all in-flight candidate tasks before query transition
    await Promise.all(inFlight);

    // Break outer search-query loop if plan is satisfied or cancelled
    const { data: afterQuery } = await db.from("discovery_plans")
      .select("delivered_count, requested_count, status").eq("id", payload.planId).maybeSingle();
    if (requestAbort.signal.aborted || terminalReasonForPlan(afterQuery)) {
      await observeTerminalPlan(true);
      break;
    }
  } // end outer search-query loop

  // Determine completion reason for metrics.
  const { data: finalPlan } = await db.from("discovery_plans")
    .select("delivered_count, requested_count, status").eq("id", payload.planId).maybeSingle();
  const terminalReason = terminalReasonForPlan(finalPlan);
  // MINIMAL FIX (discovery liveness / city failure classification —
  // forensic audit §9/§10): `engineTerminationReason` (captured from the
  // bridge's onDone callback above) is now threaded into
  // `cityTransitionFor()` so a watchdog kill or scraper failure is never
  // silently folded into `CITY_EXHAUSTED`/`CITY_NO_PROGRESS` just
  // because `exhausted` is `false` on every failed run.
  const cityReason = terminalReason ?? cityTransitionFor(
    { candidatesFound: discovered, acceptedLeads: accepted },
    exhausted,
    engineTerminationReason,
  );
  const shouldRetryTask = !terminalReason && (cityReason === "WATCHDOG_TIMEOUT" || cityReason === "SCRAPER_FAILURE");

  // Prune observability: counts by missing channel only — never names,
  // phones, websites or other candidate data. Logged once per attempt, and
  // only when something was pruned. Each pruned candidate is counted once
  // (it `continue`s before upsert/enqueue/deliver, so no later stage can
  // count it again).
  if (Object.keys(earlyPrunedByChannel).length > 0) {
    const earlyPrunedTotal = Object.values(earlyPrunedByChannel).reduce((a, b) => a + b, 0);
    console.info(
      `[discoveryPlanJob] early_prune task=${payload.taskId} discovered=${discovered} ` +
        `accepted=${accepted} early_pruned=${earlyPrunedTotal} rejected=${rejected} by_channel=${JSON.stringify(earlyPrunedByChannel)}`,
    );
  }
    return { discovered, accepted, rejected, duplicates, failed, skipped, exhausted, cityReason, terminalReason, shouldRetryTask, pythonPerfData, bridgeTimings, progressMarks, engineTerminationReason };
  } finally {
    unregisterWorker();
    requestAbort.signal.removeEventListener("abort", forwardAbort);
  }
}

/** Atomically reserves the same browser/resource/PID capacity gates used by area workers. */
async function acquireDiscoveryWorkerSlots(browserSlotPool: ReturnType<typeof getBrowserSlotPool>): Promise<(() => void) | undefined> {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const releaseBrowser = browserSlotPool.tryAcquire();
    if (!releaseBrowser) {
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    const releaseResource = getResourceWorkerSlotPool().tryAcquire();
    if (!releaseResource) {
      releaseBrowser();
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    const sharedPidAdmission = trySharedPidAdmission(env.PIDS_PER_AREA_WORKER, "area_worker");
    if (!sharedPidAdmission.granted) {
      releaseResource();
      releaseBrowser();
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      sharedPidAdmission.release();
      releaseResource();
      releaseBrowser();
    };
  }
  return undefined;
}

/**
 * TASK 1 (live discovery event infrastructure) — every AreaWorkerLogEvent
 * already carries a real `slot` (0-indexed worker-loop identity, see
 * googleAreaPool.ts's own doc comment) on worker_started/worker_finished/
 * worker_skipped_no_slot. This translates those two lifecycle points into
 * the canonical DiscoveryLiveEvent stream — `scout_started` fires once per
 * slot (first area claim only, tracked via `startedScoutSlots`), and
 * `area_started`/`area_completed` fire for every area, real area/street
 * label included, real outcome included. No new data invented; the log
 * lines below (pre-existing) are untouched, this just ALSO publishes.
 *
 * POOL-EXPAND LIVE EVENTS — exported so poolExpandJob.ts's own
 * runAreaWorkerPool onEvent wiring can reuse this EXACT translation
 * (same scoutId derivation, same scout_started/area_started/area_completed
 * semantics) instead of a second, independently-maintained copy.
 */
export function publishAreaPoolLifecycleEvent(
  planId: string,
  startedScoutSlots: Set<number>,
  event: AreaWorkerLogEvent,
  label: (area: string) => string | undefined,
  scoutOffset: number = 0,
): void {
  // TASK 2 (live scout state) — `worker_finished` now also carries `slot`
  // (see googleAreaPool.ts), so this no longer needs the `scoutId ?? 0`
  // fallback that previously left every area_completed event unattributed
  // (scoutId 0 does not correspond to any real scout in the 1-indexed
  // scheme `scoutStartedEvent`/`areaStartedEvent` already use). Both
  // branches below now read the same real slotIndex.
  const rawId = "slot" in event ? event.slot + scoutOffset : undefined;
  const scoutId = rawId !== undefined ? rawId + 1 : undefined;
  if (event.type === "worker_started") {
    if (scoutId !== undefined && !startedScoutSlots.has(scoutId)) {
      startedScoutSlots.add(scoutId);
      publishDiscoveryLiveEvent(scoutStartedEvent(planId, scoutId, label(event.area)));
    }
    publishDiscoveryLiveEvent(areaStartedEvent(planId, scoutId ?? 0, label(event.area)));
  } else if (event.type === "worker_finished") {
    const isDegraded = Boolean(event.outcome.failed);
    const degradedReason = event.outcome.error;
    publishDiscoveryLiveEvent(
      areaCompletedEvent(planId, scoutId ?? 0, label(event.area), {
        discovered: event.outcome.discovered,
        accepted: event.outcome.accepted,
        rejected: event.outcome.rejected,
        duplicates: event.outcome.duplicates,
        exhausted: event.outcome.exhausted,
        failed: event.outcome.failed,
        error: event.outcome.error,
      }, undefined, {
        isDegraded,
        reason: degradedReason,
      }),
    );
  }
}

/** Street-mode logging translates the generic pool event back to street identity. */
function logStreetPoolEvent(
  payload: DiscoveryTaskPayload,
  task: any,
  claims: ReadonlyMap<string, StreetClaim>,
  event: AreaWorkerLogEvent,
  startedScoutSlots: Set<number>,
): void {
  const street = "area" in event ? claims.get(event.area) : undefined;
  const label = street?.streetName ?? street?.streetKey ?? "n/a";
  switch (event.type) {
    case "pool_start":
      console.info(`[street-pool] task=${payload.taskId} city=${task.city} inventory=${event.availableAreas} started=${event.poolSize}`);
      break;
    case "worker_started":
      console.info(`[street-worker] task=${payload.taskId} street=${label} started`);
      console.info(`[street-claim] city=${task.city} street=${label} worker_slot=worker_${event.slot + 1} result=CLAIMED`);
      break;
    case "worker_finished":
      console.info(`[street-worker] task=${payload.taskId} street=${label} finished accepted=${event.outcome.accepted} failed=${event.outcome.failed}`);
      break;
    case "worker_skipped_no_slot":
      console.info(`[street-pool] task=${payload.taskId} city=${task.city} skipped reason=no_capacity`);
      break;
    case "worker_skipped_no_area":
      console.info(`[street-pool] task=${payload.taskId} city=${task.city} stopped reason=no_eligible_street`);
      break;
    case "pool_stopped":
      console.info(`[street-pool] task=${payload.taskId} city=${task.city} stopped reason=${event.reason}`);
      break;
  }
  publishAreaPoolLifecycleEvent(
    payload.planId,
    startedScoutSlots,
    event,
    (area) => claims.get(area)?.streetName ?? claims.get(area)?.streetKey,
    payload.scoutOffset ?? 0,
  );
}

/** Worker Pools B Step 11 — concise, grep-able pool/worker log lines. */
function logAreaPoolEvent(payload: DiscoveryTaskPayload, task: any, event: AreaWorkerLogEvent, startedScoutSlots: Set<number>): void {
  switch (event.type) {
    case "pool_start":
      console.info(
        `[google-area-pool] task=${payload.taskId} city=${task.city} ` +
          `configured=${event.configured} available_areas=${event.availableAreas} ` +
          `capacity=${event.capacity} started=${event.poolSize}`,
      );
      break;
    case "worker_started":
      console.info(`[google-area-worker] task=${payload.taskId} area=${event.area} started`);
      break;
    case "worker_finished":
      console.info(
        `[google-area-worker] task=${payload.taskId} area=${event.area} finished ` +
          `accepted=${event.outcome.accepted} discovered=${event.outcome.discovered} failed=${event.outcome.failed}`,
      );
      break;
    case "worker_skipped_no_slot":
      console.info(`[google-area-pool] task=${payload.taskId} city=${task.city} slot=${event.slot} skipped reason=no_capacity`);
      break;
    case "worker_skipped_no_area":
      console.info(`[google-area-pool] task=${payload.taskId} city=${task.city} skipped reason=no_distinct_area_left`);
      break;
    case "pool_stopped":
      console.info(`[google-area-pool] task=${payload.taskId} city=${task.city} stopped reason=${event.reason}`);
      break;
  }
  publishAreaPoolLifecycleEvent(payload.planId, startedScoutSlots, event, (area) => area, payload.scoutOffset ?? 0);
}

/**
 * Checks whether a discovery task is leased to or targeted for a desktop worker.
 * If so, cloud workers must not claim or process it.
 */
export function isDesktopTaskLeased(task: any, leaseTtlMs = 60_000): boolean {
  if (!task) return false;
  const executionTarget = task.execution_target ?? task.task_summary?.execution_target;
  const hasDesktopLease = Boolean(task.task_summary?.lease_token);
  if (executionTarget === "desktop" || hasDesktopLease) {
    if (task.status === "queued" && executionTarget === "desktop") {
      return true;
    }
    if (task.status === "running") {
      if (!task.last_heartbeat_at) return true;
      const elapsed = Date.now() - new Date(task.last_heartbeat_at).getTime();
      return elapsed < leaseTtlMs;
    }
  }
  return false;
}

export async function handleDiscoveryTask(payload: DiscoveryTaskPayload): Promise<void> {
  // Phase 2: job-level profiler
  const profiler = new JobProfiler();
  // Queue wait = time from when pg-boss created the job to now (worker pickup)
  // pg-boss v10 stores this as `createdon` (lowercase, Date object)
  const jobCreatedOn: Date | undefined = (payload as any).createdon ?? (payload as any).createdOn;
  const queueWaitMs = jobCreatedOn instanceof Date
    ? Date.now() - jobCreatedOn.getTime()
    : undefined;
  if (queueWaitMs !== undefined) {
    profiler.recordRaw("queue_wait", queueWaitMs);
  }
  profiler.mark("worker_pickup");

  const { data: task, error: taskError } = await db.from("discovery_tasks").select("*").eq("id", payload.taskId).single();
  if (taskError) throw taskError;

  // ── Desktop execution target check ──────────────────────────────────────
  // If the task is targeted for desktop execution or is actively leased to a
  // desktop worker, a cloud worker must never execute it.
  if (isDesktopTaskLeased(task)) {
    console.info(`[discoveryTask] task=${payload.taskId} is reserved for desktop worker. Cloud worker skipping.`);
    return;
  }

  // ── Stale-task crash recovery ───────────────────────────────────────────
  // A task stuck in "running" with a heartbeat older than STALE_TASK_TIMEOUT_MS
  // belongs to a crashed worker.  Re-claim it so pg-boss's retry can proceed
  // rather than leaving it stranded indefinitely.
  const staleThresholdMs = env.STALE_TASK_TIMEOUT_MS;
  const isStaleRunning =
    task.status === "running" &&
    task.last_heartbeat_at != null &&
    Date.now() - Date.parse(task.last_heartbeat_at) > staleThresholdMs;
  const isQueued = task.status === "queued";

  if (!isQueued && !isStaleRunning) {
    // Another live worker owns this task — do not steal it.
    return;
  }

  // ── Concurrency-cap pre-check (before claiming) ────────────────────────
  // Check the user's running task count against their plan cap BEFORE marking
  // the task as running.  If already at cap, skip this task (another user's
  // tasks will be served in the meantime — this is the primary fairness
  // enforcement) and explicitly schedule a fresh check shortly after.
  const userId = task.user_id as string | null;
  const planTierId = (task as any).plan_tier_id as string | null;
  const concurrencyCap = getPlanConcurrency(
    (planTierId as PlanId) ?? "free",
    env.PLAN_CONCURRENCY_OVERRIDES,
  );

  if (userId) {
    const { count: runningCount } = await (db
      .from("discovery_tasks")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("status", "running") as any);

    if ((runningCount ?? 0) >= concurrencyCap) {
      // AUDIT FIX (Finding 3): pg-boss v10 unconditionally marks a job
      // complete whenever its handler resolves without throwing (confirmed
      // directly against the installed pg-boss@10.1.5 source — there is no
      // "resolved but please redeliver" branch). The old comment here
      // ("pg-boss will re-deliver") described behavior pg-boss v10 does not
      // have: a bare `return` permanently completed THIS pg-boss job while
      // the `discovery_tasks` row itself was left "queued" — orphaned, since
      // dispatchQueuedDiscoveryTasks() runs exactly once per plan and no
      // other code path will ever send a job for this row again. That
      // orphaned "queued" row then satisfies completePlanIfDrained()'s
      // in-flight check forever, so the plan (and its scrape_job) could
      // never reach a terminal state. Explicitly schedule a fresh
      // discovery.task job for this same row instead of relying on a
      // redelivery that will never happen.
      const boss = await getBoss();
      await boss.send(
        QUEUES.discoveryTask,
        { taskId: payload.taskId, planId: payload.planId, request: payload.request },
        { ...DISCOVERY_TASK_RETRY_OPTIONS, startAfter: CONCURRENCY_RECHECK_DELAY_SECONDS },
      );
      return;
    }
  }

  const currentAttempt = (task.attempts ?? 0) + 1;
  const { data: claimed } = await db.from("discovery_tasks")
    .update({ status: "running", attempts: currentAttempt, started_at: new Date().toISOString(), last_heartbeat_at: new Date().toISOString(), error: null })
    .eq("id", payload.taskId)
    .in("status", isStaleRunning ? ["running"] : ["queued"])
    .select("id").maybeSingle();
  if (!claimed) return; // another worker beat us to the claim

  // PHASE 3B — production observability: makes concurrent city/provider
  // overlap visible in Railway logs (not inferable from "code uses async"
  // alone). worker=<short task id> is stable for the lifetime of this
  // claimed task, so start/finish/cancel lines for the same worker can be
  // grepped and correlated across a plan's log lines.
  const workerLabel = payload.taskId.slice(0, 8);
  console.info(
    `[discovery] worker=${workerLabel} started plan=${payload.planId} city=${task.city} ` +
      `country=${task.country_code} niche=${task.niche} source=${task.source ?? "google_maps"}`,
  );

  let planCheck: any;
  {
    const t = profiler.timer("plan_cancellation_check");
    const { data } = await db.from("discovery_plans")
      .select("requested_count, delivered_count, status").eq("id", payload.planId).maybeSingle();
    t.end();
    planCheck = data;
  }
  if (!planCheck || terminalReasonForPlan(planCheck)) {
    await recordTaskOutcome(task, { discovered: 0, accepted: 0, rejected: 0, duplicates: 0, exhausted: false, status: planCheck?.status === "cancelled" ? "cancelled" : "completed", startedAt: Date.now(), completionReason: planCheck?.status === "cancelled" ? "USER_CANCELLED" : "TARGET_REACHED", terminationReason: terminalReasonForPlan(planCheck) });
    return; // do NOT call completePlanIfDrained — cancellation is already terminal
  }

  // ── Early-exit: plan already satisfied ─────────────────────────────────
  // RELIABILITY FIX (efficiency): once the requested quantity is already
  // met there is no reason to spin up a fresh browser.
  if (planCheck.delivered_count >= planCheck.requested_count) {
    await recordTaskOutcome(task, { discovered: 0, accepted: 0, rejected: 0, duplicates: 0, exhausted: false, status: "completed", startedAt: Date.now(), completionReason: "quantity_reached" });
    await completePlanIfDrained(payload.planId);
    return;
  }

  // The plan row is the cross-process authority.  This controller is the
  // local, immediate propagation mechanism: a short poll makes a cancel or
  // target completion stop a Python process even while it is quiet and has
  // not yielded another lead yet.
  const requestAbort = new AbortController();
  const unregisterRequestAbort = registerRequestAbortController(payload.planId, requestAbort);
  let lastPlanCheckAt = 0;
  let lastPlanData: any = null;
  let lastTerminalReason: RequestTerminalReason | undefined = undefined;
  let planRefreshInFlight: Promise<RequestTerminalReason | undefined> | null = null;

  const refreshPlanStatus = async (): Promise<RequestTerminalReason | undefined> => {
    const { data, error } = await db.from("discovery_plans")
      .select("status, delivered_count, requested_count, terminal_reason")
      .eq("id", payload.planId).maybeSingle();
    if (error || !data) {
      // Never escalate a transient DB read error / null row into plan-wide SCRAPER_FAILURE.
      return lastTerminalReason;
    }
    lastPlanCheckAt = Date.now();
    lastPlanData = data;
    const reason = terminalReasonForPlan(data);
    lastTerminalReason = reason;
    if (reason) terminateRequest(payload.planId, reason);
    return reason;
  };

  const observeTerminalPlan = async (forceFresh = false): Promise<RequestTerminalReason | undefined> => {
    const now = Date.now();
    // Non-blocking stale-while-revalidate in the hot candidate loop: once we have
    // an initial snapshot (or background terminalPoll populated it), return the
    // cached terminal state in 0ms and refresh asynchronously when older than 2.5s.
    // Delivery & completion boundaries pass `forceFresh=true` for an authoritative wait.
    if (!forceFresh && lastPlanData !== null) {
      if (now - lastPlanCheckAt >= 2500 && !planRefreshInFlight) {
        planRefreshInFlight = refreshPlanStatus().finally(() => {
          planRefreshInFlight = null;
        });
      }
      return lastTerminalReason;
    }
    if (!forceFresh && planRefreshInFlight) {
      return planRefreshInFlight;
    }
    const p = refreshPlanStatus();
    if (!forceFresh) {
      planRefreshInFlight = p.finally(() => {
        planRefreshInFlight = null;
      });
    }
    return p;
  };
  const terminalPoll = setInterval(() => { void observeTerminalPlan(); }, REQUEST_TERMINAL_POLL_MS);
  terminalPoll.unref?.();

  let discovered = 0;
  let accepted = 0;
  let rejected = 0;
  let duplicates = 0;
  let failed = 0;
  let skipped = 0;
  let exhausted = false;
  const startedAt = Date.now();
  let lastHeartbeat = Date.now();
  // Phase 2: capture perf from Python __done__ sentinel
  let pythonPerfData: Record<string, unknown> | undefined;
  // PHASE 3C-1 STEP 2: bridge transport timings + progress-protocol marks
  // captured from the same onDone callback — see EngineDoneInfo's own doc
  // comments (pythonBridge.ts) for what each field means and the audit
  // finding each one closes.
  let bridgeTimings: EngineDoneInfo["bridgeTimings"];
  let progressMarks: EngineDoneInfo["progressMarks"];
  // MINIMAL FIX (discovery liveness / city failure classification —
  // forensic audit §9/§10): the bridge's own already-computed termination
  // classification (see `EngineDoneInfo.terminationReason` in
  // pythonBridge.ts), captured here so it can be threaded into
  // `cityTransitionFor()` below instead of being discarded at this
  // boundary the way it was before this fix (per the audit's §3/§8 — this
  // is the exact gap it calls out).
  let engineTerminationReason: EngineDoneInfo["terminationReason"];
  // PHASE 3C-4C-B — geographic search rotation. Set below, only for
  // cities with a curated area list (src/lib/geo/cityAreas.ts); stays
  // undefined for the (large majority of) cities without one, which take
  // the exact same single-cluster search path as before this phase.
  let claimedArea: string | undefined;
  // TASK 1 (live discovery event infrastructure) — tracks which worker
  // slots have already had a scout_started event published for this task
  // attempt, so a slot claiming its 2nd/3rd/... area within the same pool
  // run does not re-announce "started" (see publishAreaPoolLifecycleEvent).
  const startedScoutSlots = new Set<number>();
  let useStreetPool = false;
  let fallbackReason = "none";

  try {
    // ── Provider registry routing (Phase 5 Refinement 3) ─────────────────
    // Route through the provider registry instead of calling runEngineQuery
    // directly.  The Google Maps provider wraps runEngineQuery unchanged;
    // future providers plug in here with zero changes to this task handler.
    const sourceId = task.source ?? "google_maps";
    const provider = getProvider(sourceId);
    const generator = getGenerator(sourceId);

    // ── Street-first discovery, with the established area fallback ──────────
    const curatedAreas = getAreasForCity(task.country_code, task.city) ?? getAreasForCityOrDefault(task.country_code, task.city);
    const liveStreetDiscoveryEnabled = env.ENABLE_LIVE_STREET_DISCOVERY;
    // CRITMODE — contaminated New York street inventory follow-up: use the
    // boundary-version-aware count, not the raw row count, so a scope
    // still holding only stale/pre-fix rows (see migration 032 and
    // streetDiscovery.ts:CURRENT_STREET_BOUNDARY_VERSION) is correctly
    // treated as having no usable street inventory here too, not just in
    // ensureStreetInventory()'s own build-triggering check.
    const initialStreetCount = liveStreetDiscoveryEnabled && sourceId === "google_maps"
      ? await streetInventoryFreshCount(db, task.country_code, task.city)
      : 0;
    let streetCount = initialStreetCount;
    fallbackReason = liveStreetDiscoveryEnabled ? "none" : "street_discovery_disabled";
    let terminalReason: RequestTerminalReason | undefined;
    const hasCurated = Boolean(getAreasForCity(task.country_code, task.city)?.length);
    // FIX 1 — If no fresh street inventory exists and the city has no curated areas,
    // invoke the existing ensureStreetInventory() builder before deciding mode.
    // If curated areas exist, area mode is prioritized directly with zero initialization lag.
    if (liveStreetDiscoveryEnabled && sourceId === "google_maps" && streetCount === 0 && !hasCurated) {
      if (task.user_id && task.user_id === payload.request.userId) {
        // Guard against spawning python3 street_inventory when the worker has
        // no PID headroom (prevents EAGAIN storms and repeated UI errors during
        // CITY_DEFERRED_NO_SLOT retries).
        const pidPreflight = trySharedPidAdmission(env.PIDS_PER_AREA_WORKER, "area_worker");
        if (!pidPreflight.granted) {
          fallbackReason = "no_pid_headroom";
        } else {
          pidPreflight.release();
          const country = COUNTRIES.find((c) => c.code === task.country_code);
          const cityContext = getCityGeographicContext(task.country_code, task.city);
          const resolvedRegion = task.region ?? cityContext?.subdivision ?? payload.request.region;
          publishDiscoveryLiveEvent(
            initializationProgressEvent(
              payload.planId,
              `Initializing street network for ${task.city}...`,
              "initializing",
            ),
          );

          const heartbeatInterval = setInterval(() => {
            if (requestAbort.signal.aborted) return;
            publishDiscoveryLiveEvent(
              initializationProgressEvent(
                payload.planId,
                `Building street inventory for ${task.city}...`,
                "initializing",
              ),
            );
          }, 10_000);

          let inventoryOutcome: StreetInventoryOutcome;
          try {
            inventoryOutcome = await ensureStreetInventory(db, task.country_code, task.city, {
              countryName: country?.name,
              region: resolvedRegion,
              osmRelationId: cityContext?.osmRelationId,
              signal: requestAbort.signal,
            });
          } finally {
            clearInterval(heartbeatInterval);
          }

          publishDiscoveryLiveEvent(
            initializationProgressEvent(
              payload.planId,
              inventoryOutcome.mode === "street"
                ? `Street inventory ready (${inventoryOutcome.count} streets)`
                : `Street inventory unavailable (${inventoryOutcome.fallbackReason}) — switching to area mode`,
              inventoryOutcome.mode === "street" ? "completed" : "fallback",
            ),
          );

          if (inventoryOutcome.mode === "street") {
            streetCount = inventoryOutcome.count;
            fallbackReason = "none";
          } else {
            streetCount = inventoryOutcome.count;
            fallbackReason = inventoryOutcome.fallbackReason;
          }
        }
      } else {
        fallbackReason = "missing_task_user";
      }
    } else if (sourceId !== "google_maps") {
      fallbackReason = "unsupported_source";
    }

    if (requestAbort.signal.aborted) {
      terminalReason = (await observeTerminalPlan()) ?? "USER_CANCELLED";
      await recordTaskOutcome(task, {
        discovered: 0,
        accepted: 0,
        rejected: 0,
        duplicates: 0,
        exhausted: false,
        status: terminalReason === "USER_CANCELLED" ? "cancelled" : "completed",
        startedAt,
        completionReason: terminalReason,
        terminationReason: terminalReason,
      });
      return;
    }

    useStreetPool = liveStreetDiscoveryEnabled && discoveryModeForStreetInventory(sourceId, streetCount, hasCurated) === "street";
    if (!useStreetPool && fallbackReason === "none") fallbackReason = hasCurated ? "curated_area_priority" : "zero_inventory";





    console.info(
      `[discoveryPlanJob] taskId=${payload.taskId} city=${task.city} mode=${useStreetPool ? "street" : "area"} ` +
        `inventory_before=${initialStreetCount} inventory_after=${streetCount} inventory=${streetCount} fallback_reason=${fallbackReason}`,
    );

    // Worker Pools B — Google Maps area worker pool. Street inventory takes
    // precedence only when it actually exists. No inventory means this exact
    // area path remains the fallback, including default areas for uncurated
    // cities.
    // Every Google Maps task runs through the dynamic area worker pool to satisfy
    // requested quantity with dynamic concurrency (e.g. 2 workers for 10 leads).
    const useGoogleAreaPool = sourceId === "google_maps" && curatedAreas.length > 0;

    // Fast pre-flight slot check BEFORE running heavy known-ID / cooldown /
    // recently-ineligible DB queries. Prevents idle workers from hammering
    // Postgres during CITY_DEFERRED_NO_SLOT deferrals.
    if (useGoogleAreaPool && !useStreetPool && getResourceWorkerSlotPool().available() <= 0) {
      const priorDeferrals = getPriorNoSlotDeferrals(task);
      const decision = resolveZeroSlotCityScheduling({
        hasRemainingWork: curatedAreas.length > 0,
        deferredNoSlot: true,
        priorDeferrals,
        isPlanTerminal: Boolean(await observeTerminalPlan()),
      });
      if (decision.action === "defer") {
        noSlotDeferralsByTask.set(String(task.id), decision.nextDeferrals);
        const preservedAttempts = Math.max(0, currentAttempt - 1);
        console.info(
          `[discovery-city] CITY_DEFERRED_NO_SLOT plan=${payload.planId} task=${payload.taskId} ` +
            `city=${task.city} deferral=${decision.nextDeferrals} attempts_preserved=${preservedAttempts} preflight=true`,
        );
        const boostedPriority = (task.priority ?? 0) + 100 * decision.nextDeferrals;
        await db.from("discovery_tasks").update({
          status: "queued",
          attempts: preservedAttempts,
          priority: boostedPriority,
          error: `${decision.reason}:${decision.nextDeferrals}`,
          termination_reason: decision.reason,
          last_heartbeat_at: null,
        }).eq("id", task.id);
        const boss = await getBoss();
        await boss.send(
          QUEUES.discoveryTask,
          { taskId: payload.taskId, planId: payload.planId, request: payload.request },
          { ...DISCOVERY_TASK_RETRY_OPTIONS, priority: 10 + decision.nextDeferrals, startAfter: Math.min(30, CONCURRENCY_RECHECK_DELAY_SECONDS + decision.nextDeferrals * 2) },
        );
        return;
      }
    }

    const cityCandidateBudget = task.candidate_budget ?? 40;
    const budgetCoordinator = new CityCandidateBudgetCoordinator(cityCandidateBudget);

    const funnel = getCandidateFunnelTracker(payload.planId);
    const taskAttempt = (task.attempts ?? 0) + 1;
    let planSkip = payload.planId ? getCachedPlanSkipSnapshot(payload.planId) : undefined;
    if (!planSkip) {
      const [userKnownPlaceIds, cooldownSnapshot, recentlyIneligiblePlaceIds] = await Promise.all([
        getKnownPlaceIdsForTask(db, task.user_id, task.country_code, task.city),
        getCooldownSnapshotForTask(db, task.country_code, payload.request?.professionSlug ?? (task as any).profession_slug),
        getRecentlyIneligiblePlaceIdsForTask(
          db,
          task.country_code,
          payload.request?.channels,
          payload.request?.channelMatch,
        ),
      ]);
      const ownedPlaceIds = new Set<string>(userKnownPlaceIds);
      const mergedPlaceIds = new Set<string>(userKnownPlaceIds);
      for (const pid of cooldownSnapshot.placeIds) {
        mergedPlaceIds.add(pid);
      }
      for (const pid of recentlyIneligiblePlaceIds) {
        mergedPlaceIds.add(pid);
      }
      const domains = new Set<string>((userKnownPlaceIds as any)?.knownDomains ?? []);
      for (const dom of cooldownSnapshot.domains) domains.add(dom);
      const instagrams = new Set<string>((userKnownPlaceIds as any)?.knownInstagrams ?? []);
      for (const ig of cooldownSnapshot.instagrams) instagrams.add(ig);
      planSkip = {
        ownedPlaceIds,
        ownedComplete: Boolean(task.user_id) && ((userKnownPlaceIds as any)?.truncationStatus ?? "complete") === "complete",
        mergedPlaceIds,
        domains,
        instagrams,
        fetchedAt: Date.now(),
      };
      if (payload.planId) {
        setCachedPlanSkipSnapshot(payload.planId, planSkip);
      }
    }
    const cachedKnownPlaceIds = Array.from(planSkip.mergedPlaceIds);
    // Share plan-level brand sets across concurrent city tasks in the same run
    const planBrands = getOrCreatePlanBrandState(payload.planId);
    for (const dom of planSkip.domains) {
      planBrands.domains.add(dom);
    }
    for (const ig of planSkip.instagrams) {
      planBrands.instagrams.add(ig);
    }
    const taskSeenDomains = planBrands.domains;
    const taskSeenInstagrams = planBrands.instagrams;
    Object.defineProperties(cachedKnownPlaceIds, {
      knownDomains: { value: taskSeenDomains, enumerable: false, writable: true },
      knownInstagrams: { value: taskSeenInstagrams, enumerable: false, writable: true },
    });
    const taskInFlightBrands = planBrands.inFlight;
    const attemptCtx = {
      db,
      task,
      payload,
      profiler,
      provider,
      generator,
      requestAbort,
      observeTerminalPlan,
      getLastPlanData: () => lastPlanData,
      startedAt,
      budgetCoordinator,
      nextAttemptId: () => funnel.nextAttemptId(taskAttempt),
      cachedKnownPlaceIds,
      taskSeenDomains,
      taskSeenInstagrams,
      taskInFlightBrands,
    };

    // terminalReason declared above
    // Initialized (not just declared) so TS's definite-assignment analysis
    // doesn't complain about the pool branch's assignment happening inside
    // an async callback closure — always overwritten before use either way.
    let cityReason: string = "";
    let poolResult: AreaWorkerPoolResult | undefined;
    const effectiveRequested = payload.request?.quantity ?? (
      await db.from("discovery_plans").select("requested_count").eq("id", payload.planId).maybeSingle()
    ).data?.requested_count;

    if (useStreetPool) {
      // Never infer or manufacture an owner for coverage. The request user
      // and persisted task owner must agree before a per-user RPC is used.
      if (!task.user_id || task.user_id !== payload.request.userId) {
        throw new Error(`street discovery requires the task's real request user (task=${payload.taskId})`);
      }

      const streetScope: StreetScope = {
        userId: payload.request.userId,
        niche: task.niche,
        professionSlug: payload.request.professionSlug,
        countryCode: task.country_code,
        city: task.city,
        source: sourceId,
      };
      const streetClaims = new Map<string, StreetClaim>();
      const browserSlotPool = getBrowserSlotPool();

      console.info(
        `[street-discovery] task=${payload.taskId} city=${task.city} inventory=${streetCount} mode=street`,
      );
      poolResult = await runAreaWorkerPool({
        configuredWorkers: env.GOOGLE_MAPS_AREA_WORKERS,
        safeResourceWorkers: getResourceCapacity().safeAreaWorkers,
        totalCuratedAreas: streetCount,
        availableCapacity: browserSlotPool.available(),
        requestedQuantity: effectiveRequested,
        maxCitySlotHoldingMs: Math.max(240_000, effectiveRequested * 30_000),
        maxConsecutiveZeroYieldAreas: 2,
        isBudgetExhausted: () => budgetCoordinator.isExhausted(),
        // This calls the Phase 2B RPC once per worker iteration. The pool's
        // `usedAreas` guard merely protects this invocation from a malformed
        // duplicate response; it is not coverage state and is never queried
        // to decide what is eligible.
        claimNextArea: async (usedClaims, slotIndex = 0) => {
          const slotWorkerLabel = `${workerLabel}-w${slotIndex + 1}`;
          const claim = await claimDiscoveryStreet(db, streetScope, slotWorkerLabel, payload.planId, slotIndex);
          if (!claim) return undefined;
          if (usedClaims.has(claim.stateId)) {
            throw new Error(`claim_discovery_street returned a duplicate active claim (${claim.stateId})`);
          }
          streetClaims.set(claim.stateId, claim);
          return claim.stateId;
        },
        runArea: async (claimId, slotIndex, retryCount = 0, remainingAreaBudgetMs) => {
          const claim = streetClaims.get(claimId);
          if (!claim) {
            return { discovered: 0, accepted: 0, rejected: 0, duplicates: 0, exhausted: false, failed: true, error: "missing street claim" };
          }
          const slotWorkerLabel = `${workerLabel}-w${slotIndex + 1}`;
          const collapsedStreet = collapseStreetName(claim.streetName);
          let lowValue = isLowValueStreet(claim.streetName);
          if (!lowValue.isLowValue && collapsedStreet) {
            lowValue = isLowValueStreet(collapsedStreet);
          }
          if (lowValue.isLowValue) {
            console.info(`[street-discovery] skipping low-value street claim "${claim.streetName}" (${lowValue.reason ?? "low_value"}) task=${payload.taskId}`);
            await completeDiscoveryStreetClaim(db, claim, streetScope.userId, slotWorkerLabel);
            return { discovered: 0, accepted: 0, rejected: 0, duplicates: 0, failedCandidates: 0, skippedCandidates: 0, exhausted: true, failed: false };
          }

          let heartbeatStopped = false;
          const renew = () => {
            void heartbeatDiscoveryStreetClaim(db, claim, streetScope.userId, slotWorkerLabel)
              .then((renewed) => {
                if (!renewed) {
                  heartbeatStopped = true;
                  console.warn(`[street-discovery] claim heartbeat lost task=${payload.taskId} street=${claim.streetKey}`);
                }
              })
              .catch((err: unknown) => console.warn(`[street-discovery] claim heartbeat failed street=${claim.streetKey}`, err));
          };
          const heartbeatTimer = setInterval(renew, STREET_HEARTBEAT_INTERVAL_MS);
          heartbeatTimer.unref?.();

          let released = false;
          const releaseClaimBestEffort = async () => {
            if (released) return;
            released = true;
            try {
              await releaseDiscoveryStreetClaim(db, claim, streetScope.userId, slotWorkerLabel);
            } catch (releaseErr) {
              console.warn(`[street-discovery] best-effort claim release failed street=${claim.streetKey}`, releaseErr);
            }
          };

          try {
            const searchStreet = (!lowValue.isLowValue && collapsedStreet) ? collapsedStreet : claim.streetName;
            const attempt = await runOneAreaAttempt(
              attemptCtx,
              undefined,
              searchStreet,
              slotIndex + (payload.scoutOffset ?? 0) + 1,
              undefined,
              remainingAreaBudgetMs,
            );
            pythonPerfData = attempt.pythonPerfData ?? pythonPerfData;
            bridgeTimings = attempt.bridgeTimings ?? bridgeTimings;
            progressMarks = attempt.progressMarks ?? progressMarks;
            engineTerminationReason = attempt.engineTerminationReason ?? engineTerminationReason;
            cityReason = attempt.cityReason;
            terminalReason = attempt.terminalReason ?? terminalReason;

            // A street is complete only after its entire provider operation
            // reached natural exhaustion. Target/cancel/consumer stops and
            // all failures leave its lease recoverable instead.
            const completed = !heartbeatStopped
              && !attempt.shouldRetryTask
              && !attempt.terminalReason
              && attempt.engineTerminationReason === "SUCCESS_EXHAUSTED"
              && await completeDiscoveryStreetClaim(db, claim, streetScope.userId, slotWorkerLabel);
            if (!completed) {
              console.info(
                `[street-discovery] claim ${attempt.engineTerminationReason === "SUCCESS_TARGET_REACHED" || attempt.terminalReason === "TARGET_REACHED" ? "released" : "left recoverable"} task=${payload.taskId} street=${claim.streetKey} ` +
                  `termination=${attempt.engineTerminationReason ?? "unknown"} terminal=${attempt.terminalReason ?? "none"}`,
              );
              await releaseClaimBestEffort();
            } else {
              released = true;
            }

            return {
              discovered: attempt.discovered,
              accepted: attempt.accepted,
              rejected: attempt.rejected,
              duplicates: attempt.duplicates,
              failedCandidates: attempt.failed,
              skippedCandidates: attempt.skipped,
              exhausted: attempt.exhausted,
              failed: Boolean(
                attempt.shouldRetryTask ||
                (attempt.terminalReason && attempt.terminalReason !== "TARGET_REACHED" && attempt.terminalReason !== "USER_CANCELLED")
              ),
            };
          } catch (err) {
            await releaseClaimBestEffort();
            throw err;
          } finally {
            clearInterval(heartbeatTimer);
          }
        },
        tryAcquireSlot: () => acquireDiscoveryWorkerSlots(browserSlotPool),
        isTerminal: async () => Boolean(await observeTerminalPlan()),
        onEvent: (event) => logStreetPoolEvent(payload, task, streetClaims, event, startedScoutSlots),
      });

      discovered = poolResult.totals.discovered;
      accepted = poolResult.totals.accepted;
      rejected = poolResult.totals.rejected;
      duplicates = poolResult.totals.duplicates;
      failed = poolResult.totals.failed;
      skipped = poolResult.totals.skipped;
      failed = poolResult.totals.failed;
      skipped = poolResult.totals.skipped;
      exhausted = poolResult.perArea.length > 0 && poolResult.perArea.every((p) => p.outcome.exhausted);

      if (poolResult.allFailed && poolResult.perArea.length > 0 && !terminalReason) {
        throw new EngineTerminationRetryError(
          "SCRAPER_FAILURE",
          `street pool could not complete any claimed street for task=${payload.taskId} city=${task.city}`,
        );
      }
      const { data: finalPlanAfterStreetPool } = await db.from("discovery_plans")
        .select("delivered_count, requested_count, status").eq("id", payload.planId).maybeSingle();
      terminalReason = finalPlanAfterStreetPool ? terminalReasonForPlan(finalPlanAfterStreetPool) : undefined;
      cityReason = terminalReason ?? (budgetCoordinator.isExhausted() ? "BUDGET_EXHAUSTED" : (cityReason || (poolResult.perArea.length === 0 ? "CITY_NO_STREET_WORK" : "CITY_EXHAUSTED")));
    } else if (!useGoogleAreaPool) {
      // ── Legacy / non-pooled path (non-Google providers or empty areas) ──
      if (hasCuratedAreas(curatedAreas)) {
        claimedArea = await claimAreaForCity(db, {
          niche: task.niche,
          countryCode: task.country_code,
          city: task.city,
          source: sourceId,
          areas: curatedAreas,
        });
      }

      // Worker Pools B nested-concurrency safety: even on the legacy
      // (non-pooled) path, a Google Maps browser launch must still acquire
      // a slot from the SAME process-wide semaphore a pooled task's area
      // workers use — see acquireBrowserSlotBlocking()'s own doc comment
      // for exactly why this is required, not optional, once ANY task in
      // this process can fan out to more than one browser. Blocking (not
      // skipping) preserves this path's existing guarantee that a claimed
      // task always gets to run. Non-Google providers are completely
      // unaffected — they never touch this semaphore, matching STRICT
      // SCOPE (Google Maps only).
      // PHASE 42A — ROOT-CAUSE FIX: also acquire from the process-wide
      // PID/thread-budget semaphore (see resourceCapacity.ts's
      // initResourceWorkerSlotPool() doc comment), not just the
      // memory-derived browser slot pool above — a legacy single-search
      // Google Maps run spawns exactly the same kind of Python subprocess
      // as a pooled area worker and must be counted against the same
      // real PID budget every OTHER concurrently-running discoveryTask /
      // poolExpand job in this process draws from.
      const releaseLegacyBrowserSlot = sourceId === "google_maps"
        ? await acquireBrowserSlotBlocking(getBrowserSlotPool(), { signal: requestAbort.signal })
        : undefined;
      const releaseLegacyResourceSlot = sourceId === "google_maps"
        ? await acquireBrowserSlotBlocking(getResourceWorkerSlotPool(), { signal: requestAbort.signal })
        : undefined;
      // P0 — SHARED LIVE PID ADMISSION: a third gate, on top of the two
      // static slot pools above, that re-checks REAL live pids.current
      // (shared with enrichment's own admission calls — see
      // resourceCapacity.ts's trySharedPidAdmission() doc comment) at the
      // moment this legacy-path browser is about to spawn, not just once at
      // process startup.
      const releaseLegacySharedPid = sourceId === "google_maps"
        ? await acquireSharedPidAdmissionBlocking(env.PIDS_PER_AREA_WORKER, "area_worker", { signal: requestAbort.signal })
        : undefined;
      let attempt: AreaAttemptResult;
      try {
        attempt = await runOneAreaAttempt(
          attemptCtx,
          claimedArea,
          undefined,
          (payload.scoutOffset ?? 0) + 1,
        );
      } finally {
        releaseLegacySharedPid?.();
        releaseLegacyResourceSlot?.();
        releaseLegacyBrowserSlot?.();
      }
      discovered = attempt.discovered;
      accepted = attempt.accepted;
      rejected = attempt.rejected;
      duplicates = attempt.duplicates;
      failed = attempt.failed;
      skipped = attempt.skipped;
      exhausted = attempt.exhausted;
      pythonPerfData = attempt.pythonPerfData;
      bridgeTimings = attempt.bridgeTimings;
      progressMarks = attempt.progressMarks;
      engineTerminationReason = attempt.engineTerminationReason;
      terminalReason = attempt.terminalReason;
      cityReason = attempt.cityReason;

      // MINIMAL FIX (discovery liveness / city failure classification —
      // forensic audit §9/§10): a watchdog timeout or scraper failure is
      // not genuine exhaustion — it must not consume this city's one
      // scheduling attempt. Route it through the exact same bounded
      // pg-boss retry the `catch (error)` block below already applies to
      // a thrown exception (see `EngineTerminationRetryError`'s own doc
      // comment for why this, rather than a new retry mechanism, is the
      // minimal safe fix).
      if (attempt.shouldRetryTask) {
        throw new EngineTerminationRetryError(
          cityReason as "WATCHDOG_TIMEOUT" | "SCRAPER_FAILURE",
          `engine reported ${cityReason} for city=${task.city} country=${task.country_code} ` +
            `(discovered=${discovered} accepted=${accepted}) — not genuine exhaustion, retrying same city (bounded)`,
        );
      }
    } else {
      // ── Worker Pools B: Google Maps area worker pool ────────────────────
      const browserSlotPool = getBrowserSlotPool();

      const { count: pendingCitiesCount } = await db
        .from("discovery_tasks")
        .select("id", { count: "exact", head: true })
        .eq("plan_id", payload.planId)
        .in("status", ["queued", "running"]);
      const citySlotCap = computeCitySlotCap(browserSlotPool.capacity, pendingCitiesCount ?? 1);

      poolResult = await runAreaWorkerPool({
        configuredWorkers: env.GOOGLE_MAPS_AREA_WORKERS,
        safeResourceWorkers: getResourceCapacity().safeAreaWorkers,
        totalCuratedAreas: curatedAreas.length,
        availableCapacity: browserSlotPool.available(),
        requestedQuantity: effectiveRequested,
        citySlotCap,
        carryoverAreas: taskCarryoverAreas.get(String(task.id)),
        maxCitySlotHoldingMs: (pendingCitiesCount ?? 0) > 3
          ? Math.min(360_000, Math.max(180_000, effectiveRequested * 6_000))
          : Math.max(240_000, effectiveRequested * 30_000),
        maxConsecutiveZeroYieldAreas: 2,
        ...((pendingCitiesCount ?? 0) > 3
          ? {
              minYieldRateForFairness: 0.15,
              minAreasForYieldCheck: 2,
              minDiscoveredForYieldCheck: 40,
            }
          : {}),
        isBudgetExhausted: () => budgetCoordinator.isExhausted(),
        claimNextArea: async (usedAreas) => {
          // Reuse the EXISTING claim_discovery_area() atomic claim — never
          // a second area-claim mechanism (Step 3). Two concurrent workers
          // for the same city land on different areas because of that
          // function's own `for update skip locked` clause; `usedAreas`
          // additionally stops THIS task's pool from looping back onto an
          // area it already ran this pass once every curated area has been
          // touched once (Step 9 — no tight-loop re-claim of the same area).
          const claimed = await claimAreaForCity(db, {
            niche: task.niche,
            countryCode: task.country_code,
            city: task.city,
            source: sourceId,
            areas: curatedAreas,
          });
          if (!claimed || usedAreas.has(claimed)) return undefined;
          return claimed;
        },
        runArea: async (area, slotIndex, retryCount = 0, remainingAreaBudgetMs) => {
          // Step 5: a brand-new runOneAreaAttempt() call per area means a
          // brand-new provider.search() stream — a fresh service.py /
          // MapsScraper / Playwright / Chromium process per area, never a
          // shared or reused browser.
          const attempt = await runOneAreaAttempt(
            attemptCtx,
            area,
            undefined,
            slotIndex + (payload.scoutOffset ?? 0) + 1,
            undefined,
            remainingAreaBudgetMs,
          );

          // Step 10: exactly one terminal accounting update per claimed
          // area, recorded when terminal (successful or retries exhausted).
          if (!attempt.shouldRetryTask || retryCount >= 2) {
            await recordAreaOutcome(db, {
              niche: task.niche,
              countryCode: task.country_code,
              city: task.city,
              area,
              source: sourceId,
              discovered: attempt.discovered,
              accepted: attempt.accepted,
            });
          }

          // Last-writer-wins for the single structured per-task timing log
          // line below — combining multiple Python subprocesses' perf
          // blobs into one meaningful summary is out of scope for this
          // phase (see the final report's "remaining limitations").
          pythonPerfData = attempt.pythonPerfData ?? pythonPerfData;
          bridgeTimings = attempt.bridgeTimings ?? bridgeTimings;
          progressMarks = attempt.progressMarks ?? progressMarks;
          engineTerminationReason = attempt.engineTerminationReason ?? engineTerminationReason;
          cityReason = attempt.cityReason;
          terminalReason = attempt.terminalReason ?? terminalReason;

          // Step 8: a WATCHDOG_TIMEOUT/SCRAPER_FAILURE-classified area run
          // is recorded as a "failed" area for pool bookkeeping — it does
          // NOT throw, so sibling area workers are never affected. Only if
          // literally every area this pool ran ends up failed does the
          // pool as a whole propagate a retry below (Step 9: preserve
          // existing task-level retry semantics for the task itself,
          // rather than inventing a second retry mechanism).
          if (attempt.shouldRetryTask) {
            console.warn(
              `[google-area-worker] task=${payload.taskId} area=${area} retry=${retryCount} terminal_reason=${attempt.cityReason} ` +
                `— treated as a failed area for pool bookkeeping (siblings unaffected)`,
            );
          }

          return {
            discovered: attempt.discovered,
            accepted: attempt.accepted,
            rejected: attempt.rejected,
            duplicates: attempt.duplicates,
            failedCandidates: attempt.failed,
            skippedCandidates: attempt.skipped,
            exhausted: attempt.exhausted,
            failed: attempt.shouldRetryTask,
            error: attempt.terminalReason ?? attempt.cityReason,
            failureReason: attempt.cityReason,
          };
        },
        // PHASE 42A — ROOT-CAUSE FIX: see poolExpandJob.ts's matching
        // tryAcquireSlot (identical fix, same shared semaphore) and
        // resourceCapacity.ts's initResourceWorkerSlotPool() doc comment.
        // Both slots acquired together / released together, all-or-nothing.
        tryAcquireSlot: () => {
          const releaseBrowser = browserSlotPool.tryAcquire();
          if (!releaseBrowser) return undefined;
          const releaseResource = getResourceWorkerSlotPool().tryAcquire();
          if (!releaseResource) {
            releaseBrowser();
            return undefined;
          }
          // P0 — SHARED LIVE PID ADMISSION: third gate, re-checks REAL live
          // pids.current (shared with enrichment — see resourceCapacity.ts's
          // trySharedPidAdmission() doc comment) rather than trusting only
          // the static resourceWorkerSlotPool capacity measured once at
          // startup. All three gates are acquired together / released
          // together (all-or-nothing) so a partial acquire never leaks a
          // held slot.
          const sharedPidAdmission = trySharedPidAdmission(env.PIDS_PER_AREA_WORKER, "area_worker");
          if (!sharedPidAdmission.granted) {
            releaseResource();
            releaseBrowser();
            return undefined;
          }
          let released = false;
          return () => {
            if (released) return;
            released = true;
            sharedPidAdmission.release();
            releaseResource();
            releaseBrowser();
          };
        },
        // LIFECYCLE FIX (STOP REASON — FINAL SHUTDOWN LATENCY +
        // CONSUMER_STOPPED FIX): this used to run its own independent DB
        // read, decoupled from `observeTerminalPlan()`/`terminateRequest()`
        // below — it could correctly decide "stop claiming new areas" but
        // never actually pushed the authoritative reason to any ALREADY-
        // running sibling area worker. Those siblings only found out via
        // the separate `terminalPoll` interval (REQUEST_TERMINAL_POLL_MS),
        // which is what let some of them still observe reason=unspecified
        // (no stop-reason file yet written) the moment SIGTERM's own
        // escalation fired ahead of that timer's next tick. Reusing
        // `observeTerminalPlan()` here means every one of this pool's own
        // per-iteration terminal checks (checked before EVERY new area
        // claim — see workerLoop's own comment) ALSO calls
        // `terminateRequest()` synchronously, so the authoritative reason
        // and the SIGTERM it triggers reach every currently-registered
        // child immediately, not just on the next unrelated timer tick.
        isTerminal: async () => Boolean(await observeTerminalPlan()),
        onEvent: (event) => logAreaPoolEvent(payload, task, event, startedScoutSlots),
      });

      discovered = poolResult.totals.discovered;
      accepted = poolResult.totals.accepted;
      rejected = poolResult.totals.rejected;
      duplicates = poolResult.totals.duplicates;
      failed = poolResult.totals.failed;
      skipped = poolResult.totals.skipped;
      // Best-effort aggregate: "exhausted" is only meaningful per-area;
      // the task-level metrics field below treats the whole pool as
      // exhausted only if every area that ran reported exhaustion.
      exhausted = poolResult.perArea.length > 0 && poolResult.perArea.every((p) => p.outcome.exhausted);

      if (poolResult.allFailed) {
        // Preserve existing task-level retry semantics (Step 9) — this is
        // the SAME bounded pg-boss retry path a thrown exception already
        // takes below, not a new mechanism. claimedArea is intentionally
        // left undefined here (each area already recorded its own outcome
        // above), so the catch block's `if (claimedArea)` recordAreaOutcome
        // call is correctly skipped — no double-counting.
        throw new EngineTerminationRetryError(
          "SCRAPER_FAILURE",
          `google area pool: all ${poolResult.perArea.length} area worker(s) failed for ` +
            `task=${payload.taskId} city=${task.city} (areas=${poolResult.areasProcessed.join(",")})`,
        );
      }

      const { data: finalPlanAfterPool } = await db.from("discovery_plans")
        .select("delivered_count, requested_count, status").eq("id", payload.planId).maybeSingle();
      terminalReason = finalPlanAfterPool ? terminalReasonForPlan(finalPlanAfterPool) : undefined;
      const poolFailedAreas = poolResult.failedAreaCount ?? poolResult.perArea.filter((p) => p.outcome.failed).length;
      const poolPartialAreas = poolResult.partialAreaCount ?? poolResult.perArea.filter((p) => p.outcome.failed && (p.outcome.accepted ?? 0) > 0).length;
      const poolCrashes = poolResult.crashCount ?? poolResult.perArea.filter((p) => /crash|target closed|oom/i.test(p.outcome.error ?? "")).length;
      cityReason = terminalReason
        ?? (budgetCoordinator.isExhausted()
          ? "BUDGET_EXHAUSTED"
          : (poolResult.perArea.length === 0
            ? "CITY_NO_PROGRESS"
            : cityTransitionFor(
                { candidatesFound: discovered, acceptedLeads: accepted },
                poolResult.perArea.every((p) => p.outcome.exhausted),
                engineTerminationReason,
                {
                  failedAreaCount: poolFailedAreas,
                  totalAreas: poolResult.perArea.length,
                  crashCount: poolCrashes,
                },
              )));
    }

    const completionReason: string = cityReason;
    const isDeferredForFairness = Boolean(poolResult?.yieldedSlotsForFairness);
    const isDeferredNoSlot = Boolean(poolResult?.deferredNoSlot && poolResult.perArea.length === 0);
    if (
      !terminalReason &&
      (isDeferredNoSlot || isDeferredForFairness) &&
      discovered === 0 &&
      accepted === 0
    ) {
      const priorDeferrals = getPriorNoSlotDeferrals(task);
      const decision = resolveZeroSlotCityScheduling({
        hasRemainingWork: (useStreetPool ? streetCount : curatedAreas.length) > 0,
        deferredNoSlot: true,
        priorDeferrals,
        isPlanTerminal: Boolean(await observeTerminalPlan()),
      });

      if (decision.action === "defer") {
        noSlotDeferralsByTask.set(String(task.id), decision.nextDeferrals);
        if (poolResult?.requeuedAreas && poolResult.requeuedAreas.length > 0) {
          taskCarryoverAreas.set(String(task.id), poolResult.requeuedAreas);
        }
        const preservedAttempts = isDeferredForFairness ? Math.max(1, currentAttempt) : Math.max(0, currentAttempt - 1);
        const poolFailedAreas = poolResult?.failedAreaCount ?? (poolResult?.perArea ? poolResult.perArea.filter((p) => p.outcome.failed).length : 0);
        const poolPartialAreas = poolResult?.partialAreaCount ?? (poolResult?.perArea ? poolResult.perArea.filter((p) => p.outcome.failed && (p.outcome.accepted ?? 0) > 0).length : 0);
        const poolCrashes = poolResult?.crashCount ?? (poolResult?.perArea ? poolResult.perArea.filter((p) => /crash|target closed|oom/i.test(p.outcome.error ?? "")).length : 0);
        const poolRetries = poolResult?.retryCount ?? (currentAttempt - 1);
        const isDegraded = poolFailedAreas > 0 || poolCrashes > 0;

        console.info(
          `[discovery-city] ${isDeferredForFairness ? "CITY_YIELDED_SLOTS_FAIRNESS" : "CITY_DEFERRED_NO_SLOT"} plan=${payload.planId} task=${payload.taskId} ` +
            `city=${task.city} deferral=${decision.nextDeferrals} attempts_preserved=${preservedAttempts} ` +
            `degraded=${isDegraded} failed_area_count=${poolFailedAreas} partial_area_count=${poolPartialAreas} crash_count=${poolCrashes} retry_count=${poolRetries}`,
        );
        const boostedPriority = (task.priority ?? 0) + 100 * decision.nextDeferrals;
        await db.from("discovery_tasks").update({
          status: "queued",
          attempts: preservedAttempts,
          priority: boostedPriority,
          error: `${isDeferredForFairness ? "CITY_YIELDED_SLOTS_FAIRNESS" : decision.reason}:${decision.nextDeferrals}`,
          termination_reason: isDeferredForFairness ? "CITY_DEFERRED_NO_SLOT" : decision.reason,
          last_heartbeat_at: null,
        }).eq("id", task.id);

        const boss = await getBoss();
        await boss.send(
          QUEUES.discoveryTask,
          { taskId: payload.taskId, planId: payload.planId, request: payload.request },
          { ...DISCOVERY_TASK_RETRY_OPTIONS, priority: 10 + decision.nextDeferrals, startAfter: isDeferredForFairness ? 1 : Math.min(30, CONCURRENCY_RECHECK_DELAY_SECONDS + decision.nextDeferrals * 2) },
        );
        return;
      }

      if (decision.action === "terminal_no_slot") {
        noSlotDeferralsByTask.delete(String(task.id));
        taskCarryoverAreas.delete(String(task.id));
        const poolFailedAreas = poolResult?.failedAreaCount ?? (poolResult?.perArea ? poolResult.perArea.filter((p) => p.outcome.failed).length : 0);
        const poolPartialAreas = poolResult?.partialAreaCount ?? (poolResult?.perArea ? poolResult.perArea.filter((p) => p.outcome.failed && (p.outcome.accepted ?? 0) > 0).length : 0);
        const poolCrashes = poolResult?.crashCount ?? (poolResult?.perArea ? poolResult.perArea.filter((p) => /crash|target closed|oom/i.test(p.outcome.error ?? "")).length : 0);
        const poolRetries = poolResult?.retryCount ?? (currentAttempt - 1);
        const isDegraded = poolFailedAreas > 0 || poolCrashes > 0;

        console.warn(
          `[discovery-city] CITY_NO_SLOT_CAPACITY_EXHAUSTED plan=${payload.planId} task=${payload.taskId} ` +
            `city=${task.city} deferrals=${decision.nextDeferrals} ` +
            `degraded=${isDegraded} failed_area_count=${poolFailedAreas} partial_area_count=${poolPartialAreas} crash_count=${poolCrashes} retry_count=${poolRetries}`,
        );
        await recordTaskOutcome(task, {
          discovered: 0,
          accepted: 0,
          rejected: 0,
          duplicates: 0,
          exhausted: false,
          status: decision.reason === "CANCELLED" ? "cancelled" : "failed",
          error: decision.reason,
          startedAt,
          completionReason: decision.reason,
          terminationReason: decision.reason,
        });
        await completePlanIfDrained(payload.planId);
        return;
      }
    }
    const poolFailedAreas = poolResult?.failedAreaCount ?? (poolResult?.perArea ? poolResult.perArea.filter((p) => p.outcome.failed).length : 0);
    const poolPartialAreas = poolResult?.partialAreaCount ?? (poolResult?.perArea ? poolResult.perArea.filter((p) => p.outcome.failed && (p.outcome.accepted ?? 0) > 0).length : 0);
    const poolCrashes = poolResult?.crashCount ?? (poolResult?.perArea ? poolResult.perArea.filter((p) => /crash|target closed|oom/i.test(p.outcome.error ?? "")).length : 0);
    const poolRetries = poolResult?.retryCount ?? (currentAttempt - 1);
    const isDegraded = poolFailedAreas > 0 || poolCrashes > 0;

    noSlotDeferralsByTask.delete(String(task.id));
    taskCarryoverAreas.delete(String(task.id));
    console.info(`[discovery-city] CITY_FINISHED city=${task.city} country=${task.country_code} elapsed_ms=${Date.now() - startedAt} candidates_found=${discovered} accepted=${accepted} rejected=${rejected} failed=${failed} skipped=${skipped} degraded=${isDegraded} failed_area_count=${poolFailedAreas} partial_area_count=${poolPartialAreas} crash_count=${poolCrashes} retry_count=${poolRetries} reason=${cityReason}`);

    // PHASE 3C-1 STEP 2 — ONE structured timing line per task (not
    // per-anchor — see this phase's own "do NOT spam logs with per-anchor
    // timing" constraint). Uses the existing progress/diagnostic
    // mechanism (console.info, matching every other `[discovery...]`
    // summary line in this file) rather than a new sink. task_start is
    // always 0 by construction (every other timestamp here is already
    // ms-since-spawn/ms-since-task-start); task_end is this task
    // attempt's own wall-clock runtime. Marks the bridge/engine never
    // reported (e.g. a run that failed before navigation) are simply
    // absent, not synthesized. For a Google area pool, these fields
    // reflect the LAST area worker to finish, not a merge of every area
    // (see the final report's "remaining limitations").
    const marks = progressMarks ?? {};
    console.info(
      `[discovery-timing] plan=${payload.planId} task=${payload.taskId} city=${task.city} ` +
        `country=${task.country_code} niche=${task.niche} provider=${task.source ?? "google_maps"} ` +
        `attempt=${currentAttempt} retry_count=${poolRetries} candidates_seen=${discovered} ` +
        `candidates_yielded=${discovered - rejected} accepted=${accepted} terminal_reason=${cityReason} ` +
        `failed_area_count=${poolFailedAreas} partial_area_count=${poolPartialAreas} crash_count=${poolCrashes} degraded=${isDegraded} ` +
        `task_start_ms=0 python_spawn_ms=${bridgeTimings?.spawnMs?.toFixed(0) ?? "n/a"} ` +
        `first_engine_output_ms=${bridgeTimings?.firstLineMs?.toFixed(0) ?? "n/a"} ` +
        `maps_navigation_start_ms=${marks["discovery:maps_navigation_start"]?.toFixed(0) ?? "n/a"} ` +
        `maps_navigation_complete_ms=${marks["discovery:maps_navigation_complete"]?.toFixed(0) ?? "n/a"} ` +
        `panel_resolved_ms=${marks["discovery:panel_resolved"]?.toFixed(0) ?? "n/a"} ` +
        `first_candidate_discovered_ms=${marks["discovery:candidate_discovered"]?.toFixed(0) ?? "n/a"} ` +
        // Node-level acceptance (post validation/channel-gate/deliverLead,
        // set at the profiler.mark("first_lead_delivered") call above) is
        // the semantically correct "first candidate ACCEPTED" instant;
        // the engine's own "candidate_queued" mark (survived Maps-side
        // dedup, before Node's gates) is a fallback for a run that never
        // reached an accepted lead, so the row still shows how far it got.
        `first_candidate_accepted_ms=${(() => { const r = profiler.getMarkMs("first_lead_delivered"); return r !== undefined ? Math.min(Date.now() - startedAt, r).toFixed(0) : (marks["discovery:candidate_queued"]?.toFixed(0) ?? "n/a"); })()} ` +
        `task_end_ms=${Date.now() - startedAt}`,
    );

    const totalDurationMs = Date.now() - startedAt;
    const firstLeadMs = profiler.getMarkMs("first_lead_delivered") ?? "n/a";
    const staleMismatches = Number((pythonPerfData as any)?.counts?.stale_panel_mismatch ?? 0);
    const accounting = reconcileDiscoveryCounters({
      stalePanelMismatches: staleMismatches,
      verifiedCandidatesYielded: discovered,
      accepted,
      duplicates,
      rejectedByChannelOrQuality: rejected,
      failed,
      skipped,
      failedAreaCount: poolFailedAreas,
    });
    console.info(
      `[discovery-summary] plan=${payload.planId} task=${payload.taskId} firstLeadMs=${firstLeadMs} ` +
        `totalDurationMs=${totalDurationMs} newForUser=${accepted} rawCandidates=${discovered} ` +
        `duplicates=${duplicates} rejected=${rejected} failedCandidates=${failed} skippedCandidates=${skipped} failed=${poolResult?.allFailed ? 1 : 0} ` +
        `degraded=${isDegraded} failed_area_count=${poolFailedAreas} partial_area_count=${poolPartialAreas} crash_count=${poolCrashes} retry_count=${poolRetries} ` +
        `discrepancy=${accounting.discrepancy} validAccounting=${accounting.valid} ` +
        `areasUsed=${poolResult?.areasProcessed.length ?? (claimedArea ? 1 : 0)} ` +
        `maxConcurrentAreas=${poolResult?.poolSize ?? 1} maxConcurrentBrowsers=${getBrowserSlotPool().capacity}`,
    );

    await recordTaskOutcome(task, {
      discovered,
      accepted,
      rejected,
      duplicates,
      exhausted,
      status: terminalReason === "USER_CANCELLED" ? "cancelled" : "completed",
      startedAt,
      completionReason,
      terminationReason: cityReason,
      discoveryMode: useStreetPool ? "street" : "area",
      fallbackReason: fallbackReason !== "none" ? fallbackReason : undefined,
    });
    // PHASE 3C-4C-B: record this claimed area's outcome — a separate
    // dimension on the SAME kind of counters as the city-level table
    // above, not a second incompatible definition of "productive"
    // (requirement §7). No-op for the majority of cities with no curated
    // area list (claimedArea stays undefined for those), AND for the
    // Worker Pools B pool path (each area already recorded its own
    // outcome individually above — see Step 10).
    if (claimedArea) {
      await recordAreaOutcome(db, {
        niche: task.niche,
        countryCode: task.country_code,
        city: task.city,
        area: claimedArea,
        source: task.source ?? "google_maps",
        discovered,
        accepted,
      });
    }

    // Phase 7: accumulate discovery metrics for this task into the plan's metrics row.
    incrementDiscoveryMetrics(payload.planId, {
      businessesDiscovered: discovered,
      duplicateCount: duplicates,
      searchExhaustionReason: exhausted ? completionReason : undefined,
    });

    await completePlanIfDrained(payload.planId);
    // Advance only after recording this city's measurable outcome. A
    // productive city has consumed its full bounded scan; the per-plan
    // unique task is the request-scoped city memory that prevents repeats.
    if (!terminalReason) await dispatchQueuedDiscoveryTasks(payload.planId, payload.request);
  } catch (error) {
    // RELIABILITY FIX: a recoverable failure (browser/page crash, nav
    // timeout, rate limit, network blip) should give pg-boss's retry a
    // chance to "restart the worker" — that only works while attempts are
    // still within the retry budget planner.ts gave this queue
    // (DISCOVERY_TASK_RETRY_OPTIONS.retryLimit). Once this was the last
    // attempt pg-boss will ever make, leaving the row "queued" would strand
    // it forever with no job left to claim it — so it's marked "failed"
    // (terminal) instead, letting completePlanIfDrained() treat this
    // city/niche as genuinely given-up-on rather than eternally pending.
    const willRetry = currentAttempt < DISCOVERY_TASK_MAX_ATTEMPTS;
    await recordTaskOutcome(task, {
      discovered,
      accepted,
      rejected,
      duplicates,
      exhausted,
      status: willRetry ? "queued" : "failed",
      error: error instanceof Error ? error.message : String(error),
      startedAt,
      completionReason: willRetry ? "retrying" : "failed",
      discoveryMode: useStreetPool ? "street" : "area",
      fallbackReason: fallbackReason !== "none" ? fallbackReason : undefined,
    });
    // PHASE 3C-4C-B: still record whatever partial outcome this claimed
    // area produced before the crash — mirrors record_discovery_location_outcome
    // being recorded unconditionally (success or error) at the city level.
    if (claimedArea) {
      await recordAreaOutcome(db, {
        niche: task.niche,
        countryCode: task.country_code,
        city: task.city,
        area: claimedArea,
        source: task.source ?? "google_maps",
        discovered,
        accepted,
      });
    }

    // Phase 7: track browser crashes and navigation timeouts from error messages.
    const errMsg = error instanceof Error ? error.message : String(error);
    if (/crash|target closed|oom/i.test(errMsg)) {
      incrementFailureMetrics(payload.planId, { browserCrashes: 1 });
    } else if (/timeout|timed out/i.test(errMsg)) {
      incrementFailureMetrics(payload.planId, { navigationTimeouts: 1 });
    }

    if (!willRetry) {
      // No further pg-boss retry is coming for this task — the plan must
      // still be allowed to conclude instead of hanging on this one city.
      await completePlanIfDrained(payload.planId);
    }
    throw error; // let pg-boss apply its own retry/backoff while attempts remain
  } finally {
    clearInterval(terminalPoll);
    unregisterRequestAbort();
    // Phase 2: attach Python perf and print the TS-side report
    if (pythonPerfData) profiler.attachPythonPerf(pythonPerfData);
    profiler.printReport({
      query: task?.niche ?? "",
      city: task?.city ?? "",
      delivered: accepted,
      requested: task?.candidate_budget ?? 0,
      queueWaitMs: queueWaitMs,
      // PHASE 3C-1 STEP 2 — AUDIT FIX: printReport() has accepted these
      // three fields since Phase 2, but nothing ever supplied them (see
      // EngineDoneInfo.bridgeTimings's own doc comment) — they were
      // computed in pythonBridge.ts and only ever reached a single
      // console.log line there, never this report.
      spawnMs: bridgeTimings?.spawnMs,
      firstLineMs: bridgeTimings?.firstLineMs ?? undefined,
      firstLeadMs: bridgeTimings?.firstLeadMs ?? undefined,
    });
    if (pythonPerfData) {
      console.debug(`[discoveryTask] Python perf summary attached — run_total_ms=${(pythonPerfData as any)?.run_total_ms ?? "n/a"}`);
    }
  }
}

export async function recordTaskOutcome(
  task: any,
  outcome: {
    discovered: number;
    accepted: number;
    rejected: number;
    duplicates: number;
    exhausted: boolean;
    status: string;
    error?: string;
    startedAt: number;
    completionReason: string;
    terminationReason?: string;
    discoveryMode?: "street" | "area";
    fallbackReason?: string;
  },
) {
  const runtimeMs = Date.now() - outcome.startedAt;
  const errorPart = outcome.error ? ` error=${outcome.error}` : "";
  console.info(
    `[discovery] worker=${String(task.id).slice(0, 8)} finished plan=${task.plan_id} city=${task.city} ` +
      `status=${outcome.status} reason=${outcome.terminationReason ?? outcome.completionReason} ` +
      `accepted=${outcome.accepted} runtime_ms=${runtimeMs}${errorPart}`,
  );
  const taskSummary = {
    discovered: outcome.discovered,
    accepted: outcome.accepted,
    rejected: outcome.rejected,
    duplicates: outcome.duplicates,
    exhausted: outcome.exhausted,
    runtime_ms: runtimeMs,
    completion_reason: outcome.completionReason,
    termination_reason: outcome.terminationReason ?? outcome.completionReason,
    discovery_mode: outcome.discoveryMode,

    ...(outcome.fallbackReason && outcome.fallbackReason !== "none" ? { fallback_reason: outcome.fallbackReason } : {}),
  };

  await db.from("discovery_tasks").update({
    status: outcome.status,
    discovered_count: outcome.discovered,
    accepted_count: outcome.accepted,
    rejected_count: outcome.rejected,
    error: outcome.error ?? null,
    productive: outcome.accepted > 0,
    last_attempt_at: new Date().toISOString(),
    termination_reason: outcome.terminationReason ?? outcome.completionReason,
    task_summary: taskSummary,
    completed_at: outcome.status === "completed" || outcome.status === "failed" || outcome.status === "cancelled" ? new Date().toISOString() : null,
    last_heartbeat_at: null, // clear heartbeat so stale-detector ignores finished rows
  }).eq("id", task.id);

  // Accumulate location stats atomically inside Postgres (migration 016).
  await db.rpc("record_discovery_location_outcome", {
    p_niche: task.niche,
    p_country_code: task.country_code,
    p_city: task.city,
    p_source: task.source,
    p_discovered_delta: outcome.discovered,
    p_accepted_delta: outcome.accepted,
    p_exhausted: outcome.exhausted,
    p_errored: Boolean(outcome.error),
  });
}

/**
 * Checks whether every task for a plan has reached a terminal state and, if
 * so, closes the plan and the parent scrape_job with the correct terminal
 * status.
 *
 * Terminal states for a task: completed | failed.
 * In-flight states: queued | running | rate_limited.
 *
 * The plan's own terminal state is chosen as follows:
 *   - If the plan was cancelled                      → "cancelled"
 *   - If delivered_count >= requested_count          → "completed"
 *   - Otherwise (genuinely exhausted short)          → "completed_partial"
 *
 * "completed_partial" is written to scrape_jobs.status instead of the old
 * "completed" so the frontend can distinguish a full fill from a genuine
 * shortfall without needing to compare requested vs delivered counts.
 */
export async function completePlanIfDrained(planId: string) {
  const { data: remaining } = await db.from("discovery_tasks")
    .select("id").eq("plan_id", planId).in("status", ["queued", "running", "rate_limited"]).limit(1);
  if (remaining?.length) return; // still tasks in flight — do not close yet

  const { data: plan } = await db.from("discovery_plans")
    .select("requested_count, delivered_count, scrape_job_id, status, created_at").eq("id", planId).single();
  if (!plan) return;

  // Don't overwrite a cancellation that already landed.
  if (plan.status === "cancelled") {
    await supabaseAdmin.from("scrape_jobs").update({
      status: "cancelled",
      completed_at: new Date().toISOString(),
      job_summary: buildJobSummary(plan, "cancelled"),
    }).eq("id", plan.scrape_job_id);
    // TASK 1 (live discovery event infrastructure) — real, already-fetched
    // plan-row counts; not a new counter. "cancelled" is reported via
    // discovery_failed's failureReason string (there is no dedicated
    // cancelled event type in this pass — see the final report).
    publishDiscoveryLiveEvent(discoveryFailedEvent(planId, "cancelled"));
    return;
  }

  // All-tasks-failed scenario: if all tasks failed and 0 leads were delivered,
  // mark the plan and job failed and emit a truthful terminal failure event.
  const { data: allTasks } = await db.from("discovery_tasks")
    .select("status, error").eq("plan_id", planId);
  const allFailed = (allTasks || []).length > 0 && (allTasks || []).every((t: any) => t.status === "failed");
  if (allFailed && plan.delivered_count === 0) {
    const firstError = (allTasks || []).find((t: any) => t.error)?.error || "all_tasks_failed";
    await db.from("discovery_plans").update({
      status: "failed",
      completed_at: new Date().toISOString(),
    }).eq("id", planId);

    await supabaseAdmin.from("scrape_jobs").update({
      status: "failed",
      results_count: 0,
      completed_at: new Date().toISOString(),
      job_summary: buildJobSummary(plan, "all_tasks_failed"),
    }).eq("id", plan.scrape_job_id);

    finalizeJobMetrics({
      planId,
      deliveredCount: 0,
      completionStatus: "failed",
    });

    publishDiscoveryLiveEvent(discoveryFailedEvent(planId, firstError));
    return;
  }

  const planFinalStatus = plan.delivered_count >= plan.requested_count ? "completed" : "completed_partial";
  const jobFinalStatus = planFinalStatus; // 1-to-1 mapping for now

  const completionReason = planFinalStatus === "completed" ? "quantity_reached" : "exhausted";

  await db.from("discovery_plans").update({
    status: planFinalStatus,
    completed_at: new Date().toISOString(),
  }).eq("id", planId);

  await supabaseAdmin.from("scrape_jobs").update({
    status: jobFinalStatus,
    results_count: plan.delivered_count,
    completed_at: new Date().toISOString(),
    job_summary: buildJobSummary(plan, completionReason),
  }).eq("id", plan.scrape_job_id);

  // Phase 7: finalize the job metrics row now that the plan has concluded.
  finalizeJobMetrics({
    planId,
    deliveredCount: plan.delivered_count,
    completionStatus: planFinalStatus as "completed" | "completed_partial",
  });

  // TASK 1 (live discovery event infrastructure) — same delivered_count/
  // requested_count this function already fetched and wrote above; no
  // second counter.
  publishDiscoveryLiveEvent(discoveryCompletedEvent(planId, plan.delivered_count, plan.requested_count));
}

function buildJobSummary(plan: any, completionReason: string) {
  const startedAt = plan.started_at ? Date.parse(plan.started_at) : Date.parse(plan.created_at);
  return {
    requested: plan.requested_count,
    delivered: plan.delivered_count,
    shortfall: Math.max(0, plan.requested_count - plan.delivered_count),
    completion_reason: completionReason,
    runtime_ms: Date.now() - startedAt,
  };
}

export const __testing = {
  runOneAreaAttempt,
  MAX_CANDIDATE_CONCURRENCY,
};

