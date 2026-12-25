/**
 * Worker Pools B — Google Maps area worker pool.
 *
 * Scope reminder (see the phase prompt this implements): Google Maps ONLY.
 * One discovery task, for a city with curated areas, may fan out into
 * multiple concurrent area workers, each claiming a distinct area via the
 * EXISTING `claim_discovery_area()` (migrations/026, wrapped by
 * areaRotation.ts's `claimAreaForCity`) and running one complete Google
 * Maps discovery pass for that area.
 *
 * This module is deliberately split into:
 *   • pure, DB-free, engine-free arithmetic and orchestration
 *     (`computeAreaPoolSize`, `runAreaWorkerPool`) — fully unit-testable
 *     with fake claim/run/capacity functions, no Postgres, no Playwright.
 *   • the actual wiring to Postgres (claim_discovery_area,
 *     record_discovery_area_outcome), the browser slot pool, and
 *     runEngineQuery() lives in discoveryPlanJob.ts, which supplies this
 *     module with small injected functions instead.
 *
 * This mirrors the split cityScheduling.ts/areaRotation.ts already
 * established in this codebase between pure policy and DB-backed
 * atomicity — see areaRotation.ts's own doc comment for the same
 * reasoning applied one layer up.
 */

/** One area worker's outcome, in the same shape recordAreaOutcome() persists. */
export type AreaRunOutcome = {
  discovered: number;
  accepted: number;
  rejected: number;
  duplicates: number;
  failedCandidates?: number;
  skippedCandidates?: number;
  exhausted: boolean;
  /** True if this run threw / failed before producing a usable result. */
  failed: boolean;
  error?: string;
  failureReason?: string;
  retryCount?: number;
  wallTimeCapExceeded?: boolean;
};

export type PoolStopReason = "cancelled" | "target_reached" | "areas_exhausted" | "pool_size_zero" | "no_slot_available" | "admission_capped" | "budget_exhausted" | "zero_yield_limit";

export type AreaWorkerLogEvent =
  | { type: "pool_start"; configured: number; availableAreas: number; capacity: number; poolSize: number }
  | { type: "worker_started"; area: string; slot: number }
  | { type: "worker_finished"; area: string; outcome: AreaRunOutcome; slot: number }
  | { type: "worker_skipped_no_slot"; slot: number }
  | { type: "worker_skipped_no_area" }
  | { type: "area_requeued"; area: string; retryCount: number; maxRetries: number; reason?: string }
  | { type: "pool_stopped"; reason: PoolStopReason };

export type AreaWorkerPoolResult = {
  configured: number;
  poolSize: number;
  startedWorkers: number;
  areasProcessed: string[];
  totals: {
    discovered: number;
    accepted: number;
    rejected: number;
    duplicates: number;
    failed: number;
    skipped: number;
  };
  /** One entry per area actually run, in completion order. */
  perArea: { area: string; outcome: AreaRunOutcome }[];
  /** True if every area worker that ran failed (used to decide task-level retry). */
  allFailed: boolean;
  /** Terminal stop reason for the worker pool pass. */
  stoppedReason?: PoolStopReason;
  /** True when curated areas remain (> 0) but no worker could run solely because browser slot capacity was 0. */
  deferredNoSlot?: boolean;
  /** Total retries performed across all areas in the pool pass. */
  retryCount?: number;
  /** Number of areas that reached terminal failure. */
  failedAreaCount?: number;
  /** Number of failed areas that nonetheless delivered leads (partial yield). */
  partialAreaCount?: number;
  /** Total crashes observed across areas in the pass. */
  crashCount?: number;
  /** True when the pool intentionally yielded browser slots to prevent city starvation. */
  yieldedSlotsForFairness?: boolean;
  /** Consecutive areas that yielded 0 candidates before the pass stopped. */
  consecutiveZeroYieldCount?: number;
  /** Areas that were re-queued for retry but not completed before the pool stopped. */
  requeuedAreas?: string[];
};

/**
 * Worker Pools B Step 2's sizing formula, as a pure function:
 *
 *   N = min(configured Google area worker count,
 *           number of available curated areas,
 *           safe capacity available to this worker)
 *
 * Never negative; a saturated worker (capacitySlots <= 0) correctly
 * degrades to a pool size of 0 rather than throwing — the caller decides
 * what "zero workers" means (googleAreaPool's own runAreaWorkerPool treats
 * it as "nothing started this pass", not an error).
 */
/**
 * Worker Pools B Step 2's sizing formula, as a pure function:
 *
 *   N = min(configured Google area worker count,
 *           number of available curated areas,
 *           safe capacity available to this worker)
 *
 * Never negative; a saturated worker (capacitySlots <= 0) correctly
 * degrades to a pool size of 0 rather than throwing — the caller decides
 * what "zero workers" means (googleAreaPool's own runAreaWorkerPool treats
 * it as "nothing started this pass", not an error).
 */
export function computeAreaPoolSize(
  configured: number,
  availableAreas: number,
  capacitySlots: number,
  safeResourceWorkers = Number.MAX_SAFE_INTEGER,
): number {
  return Math.max(0, Math.min(configured, availableAreas, capacitySlots, safeResourceWorkers));
}

/**
 * Dynamic discovery capacity model (Phase 6 SLA requirement: 5-10 min for 10-100 leads):
 * Scales safe concurrency with requested lead quantity:
 *   • <= 10  leads: low concurrency (up to 3 workers)
 *   • <= 25  leads: moderate concurrency (up to 4 workers)
 *   • <= 50  leads: higher concurrency (up to 6 workers)
 *   • <= 100 leads: high concurrency (up to 10 workers)
 *   • > 100  leads: maximum safe concurrency (up to 12 workers)
 *
 * These "desired" numbers are deliberately larger than a single worker
 * process's own PID/thread budget alone would ever allow (see
 * resourceCapacity.ts) — that is intentional. This function only expresses
 * *throughput intent* from request size; `safeResourceWorkers` (Phase 6:
 * now a real cgroup-PID-derived measurement, not a guessed constant — see
 * resourceCapacity.ts's `measureResourceCapacity()`) remains the actual,
 * final, independently-authoritative safety bound applied below, exactly
 * like `availableAreas` and `capacitySlots` already were. Raising the
 * "desired" ceiling here can never by itself cause more concurrency than
 * the deployment has actually proven safe.
 *
 * Never exceeds available curated areas, measured browser slot capacity,
 * maxConfigured, or safeResourceWorkers.
 */
/**
 * Pure tier lookup used by both `computeDynamicDiscoveryCapacity()` (the
 * real sizing decision) and `runAreaWorkerPool()`'s startup log line (an
 * unclamped "what did throughput intent alone ask for" figure) — kept as a
 * single source of truth so the two can never drift out of sync.
 */
export function desiredWorkersForQuantity(requestedQuantity: number): number {
  if (requestedQuantity <= 10) return 3;
  if (requestedQuantity <= 25) return 4;
  if (requestedQuantity <= 50) return 6;
  if (requestedQuantity <= 100) return 10;
  return 12;
}

export function computeDynamicDiscoveryCapacity(
  requestedQuantity: number,
  availableAreas: number,
  capacitySlots: number,
  maxConfigured: number = 8,
  safeResourceWorkers: number = Number.MAX_SAFE_INTEGER,
): number {
  if (requestedQuantity <= 0 || availableAreas <= 0 || capacitySlots <= 0 || maxConfigured <= 0) {
    return 0;
  }

  const desired = Math.min(desiredWorkersForQuantity(requestedQuantity), maxConfigured);

  return Math.max(0, Math.min(desired, availableAreas, capacitySlots, safeResourceWorkers));
}

export type RunAreaWorkerPoolParams = {
  configuredWorkers: number;
  /** Hard cap for concurrent area engines, protecting PID/native-thread limits. */
  safeResourceWorkers?: number;
  /** Total curated areas for this city (used only for the pool-size formula and logging). */
  totalCuratedAreas: number;
  /** Non-blocking: current browser-slot capacity snapshot for sizing decisions. */
  availableCapacity: number;
  /** Optional requested quantity from the parent plan to dynamically size the pool. */
  requestedQuantity?: number;
  /** Maximum retry attempts for a failed area worker before treating as terminal failure (default 2). */
  maxAreaRetries?: number;
  /** Base backoff in ms between area retry attempts (default 500). */
  areaBackoffBaseMs?: number;
  /** Max time in ms a city pool may hold slots while yielding 0 leads before yielding to other cities. */
  maxCitySlotHoldingMs?: number;
  /** Max cumulative wall-time in ms across all attempts/retries of one area before marking terminal WATCHDOG_TIMEOUT (default 10 min). */
  maxAreaWallTimeMs?: number;
  /** Max consecutive zero-yield or failed areas before yielding slots for city fairness. */
  maxConsecutiveZeroYieldAreas?: number;
  /** Optional minimum acceptance yield rate (accepted / discovered) after `minAreasForYieldCheck` healthy areas & `minDiscoveredForYieldCheck` candidates before yielding the city slot so queued sibling cities can run. */
  minYieldRateForFairness?: number;
  minAreasForYieldCheck?: number;
  minDiscoveredForYieldCheck?: number;
  /** Optional fair slot cap for this city when multiple cities share slots in the same plan. */
  citySlotCap?: number;
  /** Carryover areas from a prior pass of this city to be retried first. */
  carryoverAreas?: string[];
  /**
   * Attempts to claim one area not yet used by THIS task instance.
   * Returns `undefined` when no distinct new area remains — i.e. every
   * curated area has already been claimed once by this task's pool this
   * run (Step 9: never re-claim the same area in a tight loop within one
   * task). `usedAreas` is supplied so the injected claim function can
   * apply this rule itself (it owns the actual DB call and knows the
   * fallback/cooldown behavior of claim_discovery_area()).
   * `slotIndex` is the 0-indexed worker loop index (Worker 1 = 0, Worker 2 = 1, etc.).
   */
  claimNextArea: (usedAreas: ReadonlySet<string>, slotIndex?: number) => Promise<string | undefined>;
  /**
   * Runs one complete area search. Must not throw for area-local failures — catch and return { failed: true } instead so siblings are unaffected (Step 8).
   *
   * TASK 1 (live discovery event infrastructure) — additive `slotIndex`
   * param: the same 0-indexed value already passed to `workerLoop()` below
   * and already carried on `worker_started`/`worker_finished`
   * AreaWorkerLogEvent.slot, now also handed to the caller's `runArea`
   * closure so it can be threaded into runOneAreaAttempt() and tagged onto
   * that area's live events as a stable "scout id" (see
   * liveDiscoveryEvent.ts's module doc comment for why this is the
   * deterministic identity source — assigned once per worker loop, never
   * based on emission order). Purely additive: every existing `runArea`
   * closure in this codebase's test suite takes 0 or 1 params, so this
   * second argument is simply ignored by callers that don't need it.
   */
  runArea: (area: string, slotIndex: number, retryCount?: number, remainingAreaBudgetMs?: number) => Promise<AreaRunOutcome>;
  /** Attempts to reserve one browser slot. Returns a release fn, or undefined if none free right now. Supports sync or async. */
  tryAcquireSlot?: () => Promise<(() => void) | undefined> | (() => void) | undefined;
  /** Polled before starting each new area claim; true once the plan is cancelled/target-reached. */
  isTerminal?: () => Promise<boolean> | boolean;
  /** Polled before starting each new area claim; true once the candidate budget is exhausted. */
  isBudgetExhausted?: () => Promise<boolean> | boolean;
  /**
   * Optional, additional admission gate — polled immediately after
   * `isTerminal()` (which already handles "fully satisfied/cancelled"),
   * but before claiming/starting the NEXT area. Receives:
   *   1. `usedAreasCount` — areas ever claimed this run (`usedAreas.size`,
   *      MONOTONIC — never decreases). Kept only for logging/lifetime
   *      dedup visibility; do NOT compare this against a concurrency cap
   *      (that was the starvation bug this hook's second argument fixes —
   *      see below).
   *   2. `inFlightAreaCount` — the number of areas THIS run has claimed
   *      but not yet finished (running right now), live and shrinking as
   *      areas complete. Callers implementing a concurrency-style cap
   *      (e.g. "admit while fewer than N areas are concurrently running")
   *      must compare against THIS value, not `usedAreasCount` — comparing
   *      against the monotonic count means admission can stay permanently
   *      blocked once that many areas have EVER been claimed, even after
   *      all of them finish and zero are running.
   * Return `false` to stop this worker loop from claiming any further NEW
   * area — exactly like running out of distinct areas — WITHOUT touching
   * any area already running (an in-flight area's own runArea() is never
   * interrupted by this). Defaults to always-admit (`true`) when omitted,
   * so existing callers that don't pass it keep their exact current
   * behavior unchanged.
   *
   * Regardless of what this returns, the pool itself enforces a starvation
   * backstop: it will never honor a `false` here if `inFlightAreaCount`
   * is 0 and an unclaimed curated area remains (see `workerLoop` below) —
   * a refusal is only ever allowed to stop the pool while something else
   * could still make progress, or while no distinct areas remain at all.
   */
  shouldAdmitNextArea?: (usedAreasCount: number, inFlightAreaCount: number) => Promise<boolean> | boolean;
  onEvent?: (event: AreaWorkerLogEvent) => void;
};

/**
 * Runs up to `computeAreaPoolSize(...)` or `computeDynamicDiscoveryCapacity(...)`
 * concurrent area workers, each looping: claim a distinct area → run it →
 * record its own outcome (via the caller's `runArea`) → claim the next
 * distinct area, until:
 *   • no new distinct area remains (`claimNextArea` returns undefined), or
 *   • `isTerminal()` reports the plan is cancelled or target-reached, or
 *   • no browser slot is available to start the NEXT area (the worker
 *     simply stops — it does not queue; another already-running worker
 *     picking up more areas covers the remaining capacity).
 *
 * One worker's `runArea` failure never stops its siblings (Step 8) — the
 * pool only reports `allFailed: true` if literally every area that ran
 * failed AND zero leads were accepted across the pool, which discoveryPlanJob.ts
 * uses to decide whether the task itself should still get its existing bounded pg-boss retry.
 */
export async function runAreaWorkerPool(params: RunAreaWorkerPoolParams): Promise<AreaWorkerPoolResult> {
  const {
    configuredWorkers,
    safeResourceWorkers = Number.MAX_SAFE_INTEGER,
    totalCuratedAreas,
    availableCapacity,
    requestedQuantity,
    maxAreaRetries = 2,
    areaBackoffBaseMs = 500,
    maxCitySlotHoldingMs,
    maxAreaWallTimeMs = 10 * 60 * 1000,
    maxConsecutiveZeroYieldAreas,
    minYieldRateForFairness,
    minAreasForYieldCheck = 2,
    minDiscoveredForYieldCheck = 40,
    citySlotCap,
    carryoverAreas,
    claimNextArea,
    runArea,
    tryAcquireSlot = () => () => {},
    isTerminal = () => false,
    isBudgetExhausted = () => false,
    shouldAdmitNextArea,
    onEvent,
  } = params;

  const poolStartTime = Date.now();
  let consecutiveZeroYieldCount = 0;

  const effectiveConfigured = citySlotCap !== undefined && citySlotCap > 0
    ? Math.min(configuredWorkers, citySlotCap)
    : configuredWorkers;

  const computedWorkers = requestedQuantity !== undefined
    ? desiredWorkersForQuantity(requestedQuantity)
    : effectiveConfigured;
  let poolSize = requestedQuantity !== undefined
    ? computeDynamicDiscoveryCapacity(requestedQuantity, totalCuratedAreas, availableCapacity, effectiveConfigured, safeResourceWorkers)
    : computeAreaPoolSize(effectiveConfigured, totalCuratedAreas, availableCapacity, safeResourceWorkers);

  if (citySlotCap !== undefined && citySlotCap > 0) {
    poolSize = Math.min(poolSize, citySlotCap);
  }

  console.info(
    `[discovery-capacity] requested=${requestedQuantity ?? "n/a"} computedWorkers=${computedWorkers} ` +
      `areas=${totalCuratedAreas} browserSlots=${availableCapacity} configuredWorkers=${configuredWorkers} ` +
      `citySlotCap=${citySlotCap ?? "none"} safeResourceWorkers=${safeResourceWorkers} finalWorkers=${poolSize}`,
  );
  onEvent?.({ type: "pool_start", configured: configuredWorkers, availableAreas: totalCuratedAreas, capacity: availableCapacity, poolSize });

  const usedAreas = new Set<string>();
  const inFlightAreas = new Set<string>();
  const areaRetryCounts = new Map<string, number>();
  const areaStartTimes = new Map<string, number>();
  type QueuedAreaRetry = { area: string; retryCount: number; readyAt: number };
  const retryQueue: QueuedAreaRetry[] = [];
  let totalRetriesPerformed = 0;

  if (carryoverAreas && carryoverAreas.length > 0) {
    for (const a of carryoverAreas) {
      if (a && !usedAreas.has(a)) {
        retryQueue.push({ area: a, retryCount: 1, readyAt: Date.now() });
      }
    }
  }

  // STARVATION FIX: live count of areas THIS run has claimed but not yet
  // finished. Unlike `usedAreas.size` (monotonic — never decreases), this
  // shrinks as areas complete, so it is the correct value to compare
  // against a concurrency-style admission cap (see `shouldAdmitNextArea`'s
  // doc comment). Incremented immediately after a successful distinct
  // claim; decremented in `runArea`'s `finally` below so an exception,
  // cancellation, or early return can never leak the count.
  let inFlightAreaCount = 0;
  const perArea: { area: string; outcome: AreaRunOutcome }[] = [];
  let stoppedReason: PoolStopReason = "areas_exhausted";

  if (poolSize <= 0) {
    const isNoSlot = totalCuratedAreas > 0 && (availableCapacity <= 0 || safeResourceWorkers <= 0);
    const reason: PoolStopReason = isNoSlot ? "no_slot_available" : "pool_size_zero";
    onEvent?.({ type: "pool_stopped", reason });
    return {
      configured: configuredWorkers,
      poolSize: 0,
      startedWorkers: 0,
      areasProcessed: [],
      totals: { discovered: 0, accepted: 0, rejected: 0, duplicates: 0, failed: 0, skipped: 0 },
      perArea: [],
      allFailed: false,
      stoppedReason: reason,
      deferredNoSlot: isNoSlot,
    };
  }

  let startedWorkers = 0;
  let sawSlotSkip = false;
  let sawNoAreaSkip = false;

  // One "worker" is a loop that keeps claiming + running distinct areas
  // until it has a reason to stop. Each loop iteration holds exactly one
  // browser slot for the duration of its one area run, then releases it
  // before claiming the next — so slots are shared fairly across workers
  // and across other tasks in this process, not held for the pool's whole
  // lifetime (Step 5/Step 11 — one engine process per area, never reused).
  async function workerLoop(slotIndex: number): Promise<void> {
    for (;;) {
      if (await isTerminal()) {
        stoppedReason = usedAreas.size >= totalCuratedAreas ? "areas_exhausted" : "cancelled";
        return;
      }

      if (await isBudgetExhausted()) {
        stoppedReason = "budget_exhausted";
        return;
      }

      const holdingTimeMs = Date.now() - poolStartTime;
      const isOverHoldingCap = maxCitySlotHoldingMs !== undefined && maxCitySlotHoldingMs > 0 && holdingTimeMs >= maxCitySlotHoldingMs && perArea.length > 0;
      const isOverZeroYieldCap = maxConsecutiveZeroYieldAreas !== undefined && maxConsecutiveZeroYieldAreas > 0 && consecutiveZeroYieldCount >= maxConsecutiveZeroYieldAreas && perArea.length >= maxConsecutiveZeroYieldAreas;

      let isLowYieldCity = false;
      if (minYieldRateForFairness !== undefined && minYieldRateForFairness > 0) {
        const healthyAreas = perArea.filter((p) => !p.outcome.failed);
        if (healthyAreas.length >= minAreasForYieldCheck) {
          const cumDiscovered = healthyAreas.reduce((sum, p) => sum + p.outcome.discovered, 0);
          const cumAccepted = healthyAreas.reduce((sum, p) => sum + p.outcome.accepted, 0);
          if (cumDiscovered >= minDiscoveredForYieldCheck && cumAccepted / cumDiscovered < minYieldRateForFairness) {
            isLowYieldCity = true;
          }
        }
      }

      if (isOverHoldingCap || isOverZeroYieldCap || isLowYieldCity) {
        console.warn(
          `[discovery-pool] yielding browser slots for city fairness: holdingTimeMs=${holdingTimeMs} ` +
            `consecutiveZeroYieldCount=${consecutiveZeroYieldCount} lowYield=${isLowYieldCity} — yielding to prevent city starvation`,
        );
        stoppedReason = "zero_yield_limit";
        return;
      }

      // Admission gate for the NEXT area only — never affects an area
      // already claimed/running (see shouldAdmitNextArea's doc comment).
      if (shouldAdmitNextArea && !(await shouldAdmitNextArea(usedAreas.size, inFlightAreaCount))) {
        // STARVATION BACKSTOP: `isTerminal()` above already returned false
        // for this tick, so any caller whose own `isTerminal()` folds in
        // "remaining <= 0" (as poolExpandJob.ts's does) has already
        // guaranteed remaining > 0 by the time we get here. If, on top of
        // that, literally nothing from this run is currently in flight AND
        // a curated area has never been claimed this run, honoring the
        // refusal would block admission FOREVER with nothing left to ever
        // unblock it — exactly the bug this fix exists to close. Force one
        // more admission instead of stopping in that case only; a refusal
        // is only ever honored while something else running could still
        // make progress, or while no distinct areas remain at all.
        const unclaimedAreaExists = usedAreas.size < totalCuratedAreas;
        const isGenuineStarvation = inFlightAreaCount === 0 && unclaimedAreaExists;
        if (!isGenuineStarvation) {
          stoppedReason = "admission_capped";
          return;
        }
      }

      const slotOrPromise = tryAcquireSlot();
      let release = slotOrPromise instanceof Promise ? await slotOrPromise : slotOrPromise;
      if (!release && slotOrPromise instanceof Promise) {
        for (let retry = 0; retry < 25 && !release; retry++) {
          await new Promise((r) => setTimeout(r, 400));
          if (await isTerminal()) return;
          const retryRes = tryAcquireSlot();
          release = retryRes instanceof Promise ? await retryRes : retryRes;
        }
      }
      if (!release) {
        sawSlotSkip = true;
        onEvent?.({ type: "worker_skipped_no_slot", slot: slotIndex });
        return; // no capacity right now — do not queue; another worker's release() will let a fresh claim happen next loop tick elsewhere
      }

      // Back off and reduce concurrency if crashes/failures repeat in the pool
      const concurrencyReduction = Math.min(poolSize - 1, totalRetriesPerformed);
      const effectiveConcurrency = Math.max(1, poolSize - concurrencyReduction);
      if (inFlightAreas.size >= effectiveConcurrency) {
        release();
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }

      let area: string | undefined;
      let isRetry = false;
      let currentRetryCount = 0;

      // 1. Check if any queued retry is ready and not already in flight
      const readyRetryIndex = retryQueue.findIndex(
        (r) => !inFlightAreas.has(r.area) && r.readyAt <= Date.now()
      );
      if (readyRetryIndex >= 0) {
        const item = retryQueue.splice(readyRetryIndex, 1)[0];
        area = item.area;
        isRetry = true;
        currentRetryCount = item.retryCount;
      } else {
        // 2. Try claiming fresh distinct area
        try {
          area = await claimNextArea(usedAreas, slotIndex);
        } catch (err) {
          release();
          throw err; // a claim-mechanism error (e.g. DB unreachable) is not area-local — propagate
        }

        if (!area || usedAreas.has(area)) {
          // No fresh distinct area. Check if any retries exist in retryQueue
          const pendingRetryIndex = retryQueue.findIndex((r) => !inFlightAreas.has(r.area));
          if (pendingRetryIndex >= 0) {
            const item = retryQueue[pendingRetryIndex];
            const waitMs = Math.max(0, item.readyAt - Date.now());
            if (waitMs > 0) {
              await new Promise((r) => setTimeout(r, Math.min(waitMs, 2000)));
            }
            if (await isTerminal()) {
              release();
              return;
            }
            retryQueue.splice(pendingRetryIndex, 1);
            area = item.area;
            isRetry = true;
            currentRetryCount = item.retryCount;
          } else if (inFlightAreas.size > 0) {
            // Sibling workers are still running an area that might fail and be re-queued.
            release();
            await new Promise((r) => setTimeout(r, 50));
            continue;
          } else {
            // Truly exhausted: no retries pending and no in-flight workers
            release();
            sawNoAreaSkip = true;
            onEvent?.({ type: "worker_skipped_no_area" });
            return; // no distinct new area left for this task's pool this run
          }
        } else {
          usedAreas.add(area);
          startedWorkers += 1;
        }
      }

      inFlightAreas.add(area);
      if (!areaStartTimes.has(area)) areaStartTimes.set(area, Date.now());
      const areaStart = areaStartTimes.get(area)!;
      const elapsedSoFarMs = Date.now() - areaStart;
      const remainingAreaBudgetMs =
        maxAreaWallTimeMs !== undefined && maxAreaWallTimeMs > 0
          ? Math.max(0, maxAreaWallTimeMs - elapsedSoFarMs)
          : undefined;
      inFlightAreaCount = inFlightAreas.size;
      console.info(
        `[area-worker-start] worker=${slotIndex + 1} area=${area}${
          isRetry ? ` (retry ${currentRetryCount}/${maxAreaRetries})` : ""
        }`,
      );
      onEvent?.({ type: "worker_started", area, slot: slotIndex });

      let outcome: AreaRunOutcome;
      try {
        outcome = await runArea(area, slotIndex, currentRetryCount, remainingAreaBudgetMs);
      } catch (err) {
        // Defensive only — runArea's own contract is to never throw for
        // area-local failures (Step 8). If it does anyway, isolate it here
        // too rather than taking down sibling workers.
        outcome = { discovered: 0, accepted: 0, rejected: 0, duplicates: 0, exhausted: false, failed: true, error: err instanceof Error ? err.message : String(err) };
      } finally {
        // finally-safe: this runs whether runArea resolved, threw, or the
        // task was cancelled mid-flight — inFlightAreaCount can never leak
        // a stale claim (Requirement: decrement here, not after any
        // conditional return).
        inFlightAreas.delete(area);
        inFlightAreaCount = inFlightAreas.size;
        release();
      }

      const terminalNow = await isTerminal();
      const isUserCancelled =
        outcome.error === "USER_CANCELLED" ||
        outcome.failureReason === "USER_CANCELLED" ||
        terminalNow;

      const areaElapsedMs = Date.now() - areaStart;
      const isOverWallTimeCap = maxAreaWallTimeMs !== undefined && maxAreaWallTimeMs > 0 && areaElapsedMs >= maxAreaWallTimeMs;

      if (outcome.failed && !isUserCancelled && currentRetryCount < maxAreaRetries && !isOverWallTimeCap) {
        totalRetriesPerformed += 1;
        const nextRetry = currentRetryCount + 1;
        areaRetryCounts.set(area, nextRetry);
        const backoffMs = areaBackoffBaseMs * Math.pow(2, currentRetryCount);
        console.warn(
          `[google-area-worker] area=${area} failed (attempt ${currentRetryCount + 1}/${
            maxAreaRetries + 1
          }) — re-queuing with ${backoffMs}ms backoff (siblings unaffected)`,
        );
        retryQueue.push({
          area,
          retryCount: nextRetry,
          readyAt: Date.now() + backoffMs,
        });
        onEvent?.({
          type: "area_requeued",
          area,
          retryCount: nextRetry,
          maxRetries: maxAreaRetries,
          reason: outcome.error ?? outcome.failureReason,
        });
      } else {
        // Area terminal: succeeded, cancelled, or exhausted retries
        if (isOverWallTimeCap) {
          outcome.wallTimeCapExceeded = true;
          if (outcome.failed && !isUserCancelled) {
            outcome.failureReason = outcome.failureReason ?? "WATCHDOG_TIMEOUT";
            outcome.error = outcome.error
              ? `${outcome.error} (area wall-time cap exceeded: ${areaElapsedMs}ms >= ${maxAreaWallTimeMs}ms)`
              : `area wall-time cap exceeded (${areaElapsedMs}ms >= ${maxAreaWallTimeMs}ms)`;
            console.warn(`[google-area-worker] area=${area} total wall-time (${areaElapsedMs}ms) exceeded cap (${maxAreaWallTimeMs}ms) — halting retries (wallTimeCapExceeded=true, reason=${outcome.failureReason})`);
          }
        }
        outcome.retryCount = currentRetryCount;
        usedAreas.add(area);
        perArea.push({ area, outcome });

        // Phase 6: Do NOT count areas that failed for infra reasons
        // (PANEL_VERIFICATION_FAILED, WATCHDOG_TIMEOUT, SCRAPER_FAILURE, SCRAPER_ERROR, crashes)
        // as "zero-yield" toward maxConsecutiveZeroYieldAreas; only genuinely empty-but-healthy
        // areas (!outcome.failed && outcome.discovered === 0 && (outcome.accepted ?? 0) === 0)
        // count toward zero_yield_limit.
        const isInfraFailure =
          outcome.failed &&
          (outcome.failureReason === "PANEL_VERIFICATION_FAILED" ||
            outcome.failureReason === "WATCHDOG_TIMEOUT" ||
            outcome.failureReason === "SCRAPER_FAILURE" ||
            outcome.failureReason === "SCRAPER_ERROR" ||
            /crash|target closed|oom|playwright/i.test(outcome.error ?? ""));

        if (!outcome.failed && outcome.discovered === 0 && (outcome.accepted ?? 0) === 0) {
          consecutiveZeroYieldCount += 1;
        } else if (!outcome.failed && (outcome.discovered > 0 || (outcome.accepted ?? 0) > 0)) {
          consecutiveZeroYieldCount = 0;
        }

        // Cooperative hand-off: yield event loop tick so waiting tasks in other
        // cities/pools have an immediate opportunity to acquire the browser slot.
        await new Promise((resolve) => setImmediate(resolve));
        // TASK 2 (live scout state) — additive: `slot` was already this
        // loop's own parameter (identical value `worker_started` above
        // already reports), just not previously copied onto this event too.
        // No behavior changes; this only lets a `worker_finished` listener
        // (see discoveryPlanJob.ts's publishAreaPoolLifecycleEvent) attribute
        // area completion to the correct scout, the same way it already can
        // for `worker_started`.
        onEvent?.({ type: "worker_finished", area, outcome, slot: slotIndex });
      }
    }
  }

  const workers: Promise<void>[] = [];
  for (let i = 0; i < poolSize; i++) workers.push(workerLoop(i));
  await Promise.all(workers);

  const terminalNow = await isTerminal();
  const budgetExhaustedNow = await isBudgetExhausted();
  const deferredNoSlot = !terminalNow && !budgetExhaustedNow && startedWorkers === 0 && totalCuratedAreas > 0 && sawSlotSkip && !sawNoAreaSkip;
  if (terminalNow) {
    stoppedReason = usedAreas.size >= totalCuratedAreas ? "areas_exhausted" : (stoppedReason === "areas_exhausted" ? "target_reached" : stoppedReason);
  } else if (budgetExhaustedNow || (stoppedReason as PoolStopReason) === "budget_exhausted") {
    stoppedReason = "budget_exhausted";
  } else if (deferredNoSlot) {
    stoppedReason = "no_slot_available";
  }
  onEvent?.({ type: "pool_stopped", reason: stoppedReason });

  const totals = perArea.reduce(
    (acc, { outcome }) => ({
      discovered: acc.discovered + outcome.discovered,
      accepted: acc.accepted + outcome.accepted,
      rejected: acc.rejected + outcome.rejected,
      duplicates: acc.duplicates + outcome.duplicates,
      failed: acc.failed + (outcome.failedCandidates ?? 0),
      skipped: acc.skipped + (outcome.skippedCandidates ?? 0),
    }),
    { discovered: 0, accepted: 0, rejected: 0, duplicates: 0, failed: 0, skipped: 0 },
  );

  return {
    configured: configuredWorkers,
    poolSize,
    startedWorkers,
    areasProcessed: perArea.map((p) => p.area),
    totals,
    perArea,
    allFailed: perArea.length > 0 && perArea.every((p) => p.outcome.failed) && totals.accepted === 0,
    stoppedReason,
    deferredNoSlot,
    retryCount: totalRetriesPerformed,
    failedAreaCount: perArea.filter((p) => p.outcome.failed).length,
    partialAreaCount: perArea.filter((p) => p.outcome.failed && (p.outcome.accepted ?? 0) > 0).length,
    crashCount: perArea.filter((p) => /crash|target closed|oom/i.test(p.outcome.error ?? "")).length,
    yieldedSlotsForFairness: (stoppedReason as PoolStopReason) === "zero_yield_limit",
    consecutiveZeroYieldCount,
    requeuedAreas: retryQueue.map((r) => r.area),
  };
}
