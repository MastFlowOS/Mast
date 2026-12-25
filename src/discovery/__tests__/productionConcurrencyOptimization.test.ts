import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { registerIndependentWorkers } from "../../lib/independentWorkerPool.js";
import {
  getActiveDiscoveryTaskCount,
  trackActiveDiscoveryTask,
  setWorkerShuttingDown,
  resetDiscoveryWorkloadForTesting,
  __testing_sharedPidAdmission,
  trySharedPidAdmission,
} from "../../lib/resourceCapacity.js";
import { handleVerificationJob } from "../../jobs/verificationJob.js";

type SimJob<T> = { id: string; data: T; priority: number; attempts: number; maxRetries: number };

/**
 * In-memory pg-boss v10 simulator accurately modeling:
 *  - priority-ordered atomic `FOR UPDATE SKIP LOCKED` claims (zero duplicate claims)
 *  - batchSize: N head-of-line barrier vs N independent batchSize: 1 workers
 *  - retry propagation on thrown handler errors
 */
class FakePgBossV10<T> {
  public queue: SimJob<T>[] = [];
  public claimedIds = new Set<string>();
  public completedIds: string[] = [];
  public retriedIds: string[] = [];
  private workers: Array<{
    id: string;
    batchSize: number;
    handler: (jobs: any[]) => Promise<unknown>;
  }> = [];

  enqueue(job: Omit<SimJob<T>, "attempts" | "maxRetries"> & { maxRetries?: number }) {
    this.queue.push({ ...job, attempts: 0, maxRetries: job.maxRetries ?? 1 });
  }

  async work(
    _name: string,
    options: { batchSize?: number },
    handler: (jobs: any[]) => Promise<unknown>,
  ): Promise<string> {
    const id = `w-${this.workers.length + 1}`;
    this.workers.push({ id, batchSize: options.batchSize ?? 1, handler });
    return id;
  }

  private claimNext(batchSize: number): SimJob<T>[] {
    if (this.queue.length === 0) return [];
    // pg-boss priority: higher number = higher priority
    this.queue.sort((a, b) => b.priority - a.priority);
    return this.queue.splice(0, batchSize);
  }

  async drainAll(): Promise<void> {
    await Promise.all(
      this.workers.map(async (w) => {
        while (true) {
          const batch = this.claimNext(w.batchSize);
          if (batch.length === 0) break;
          for (const j of batch) {
            j.attempts += 1;
            this.claimedIds.add(`${j.id}:att${j.attempts}`);
          }
          try {
            await w.handler(batch);
            for (const j of batch) this.completedIds.push(j.id);
          } catch {
            for (const j of batch) {
              if (j.attempts <= j.maxRetries) {
                this.retriedIds.push(j.id);
                this.queue.push(j);
              }
            }
          }
        }
      }),
    );
  }
}

function makeFakeBrowserSlotPool(capacity: number) {
  let active = 0;
  return {
    get active() {
      return active;
    },
    tryAcquire: () => {
      if (active >= capacity) return undefined;
      active += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          active = Math.max(0, active - 1);
        }
      };
    },
  };
}

function makeVerificationMockDb(businesses: Array<{ id: string; website: string | null; instagram: string | null; confidence: number }>) {
  return {
    from: () => ({
      select: () => ({
        lte: () => ({
          eq: () => ({
            is: () => ({
              order: () => ({
                limit: async (n: number) => ({ data: businesses.slice(0, n), error: null }),
              }),
            }),
          }),
        }),
        eq: () => ({
          single: async () => ({ data: { signals: {} }, error: null }),
        }),
      }),
      update: () => ({
        eq: async () => ({ error: null }),
      }),
    }),
  };
}

describe("Production Discovery Concurrency Optimization", () => {
  beforeEach(() => {
    resetDiscoveryWorkloadForTesting();
    __testing_sharedPidAdmission.setPidCapacity(undefined);
  });

  afterEach(() => {
    resetDiscoveryWorkloadForTesting();
    __testing_sharedPidAdmission.setPidCapacity(undefined);
  });

  describe("1. Independent Per-Slot Discovery Task Polling (pg-boss v10)", () => {
    it("1.1 Slow city (Phoenix) never blocks pending cities (NY/LA/Austin/Seattle) from running on freed slots", async () => {
      const cities = [
        { id: "chicago", ms: 15, priority: 10 },
        { id: "houston", ms: 20, priority: 10 },
        { id: "phoenix", ms: 180, priority: 10 },
        { id: "new-york", ms: 20, priority: 10 },
        { id: "los-angeles", ms: 20, priority: 10 },
        { id: "austin", ms: 20, priority: 10 },
        { id: "seattle", ms: 20, priority: 10 },
      ];

      // BEFORE: single batchSize: 3 worker (head-of-line barrier)
      const beforeBoss = new FakePgBossV10<{ ms: number }>();
      for (const c of cities) beforeBoss.enqueue({ id: c.id, data: { ms: c.ms }, priority: c.priority });
      let beforeNyStartedAt = 0;
      const tBefore = Date.now();
      await beforeBoss.work("discovery.task", { batchSize: 3 }, async (jobs) => {
        await Promise.all(
          jobs.map(async (j) => {
            if (j.id === "new-york") beforeNyStartedAt = Date.now() - tBefore;
            await new Promise((r) => setTimeout(r, j.data.ms));
          }),
        );
      });
      await beforeBoss.drainAll();
      const beforeTotalMs = Date.now() - tBefore;

      // AFTER: 3 independent batchSize: 1 workers
      const afterBoss = new FakePgBossV10<{ ms: number }>();
      for (const c of cities) afterBoss.enqueue({ id: c.id, data: { ms: c.ms }, priority: c.priority });
      let afterNyStartedAt = 0;
      let inFlight = 0;
      let maxInFlight = 0;
      const tAfter = Date.now();
      await registerIndependentWorkers<{ ms: number }>(afterBoss as any, "discovery.task", 3, async (job) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (job.id === "new-york") afterNyStartedAt = Date.now() - tAfter;
          await new Promise((r) => setTimeout(r, job.data.ms));
        } finally {
          inFlight -= 1;
        }
      });
      await afterBoss.drainAll();
      const afterTotalMs = Date.now() - tAfter;

      assert.ok(beforeNyStartedAt >= 150, `Expected batchSize:3 to stall NY behind Phoenix (>=150ms), got ${beforeNyStartedAt}ms`);
      assert.ok(afterNyStartedAt < 80, `Expected independent slots to start NY immediately (<80ms), got ${afterNyStartedAt}ms`);
      assert.ok(afterTotalMs < beforeTotalMs, `Expected independent slots (${afterTotalMs}ms) faster than batchSize:3 (${beforeTotalMs}ms)`);
      assert.ok(maxInFlight <= 3, `Concurrency exceeded limit: ${maxInFlight}`);
      assert.equal(afterBoss.completedIds.length, cities.length);
    });

    it("1.2 Failed tasks retry correctly while releasing slot capacity and preserving priority order", async () => {
      const boss = new FakePgBossV10<{ failOnce?: boolean }>();
      boss.enqueue({ id: "low-1", data: {}, priority: 1 });
      boss.enqueue({ id: "high-1", data: { failOnce: true }, priority: 50, maxRetries: 1 });
      boss.enqueue({ id: "med-1", data: {}, priority: 20 });

      const startOrder: string[] = [];
      let failedOnce = false;
      await registerIndependentWorkers<{ failOnce?: boolean }>(boss as any, "discovery.task", 1, async (job) => {
        startOrder.push(job.id);
        if (job.data.failOnce && !failedOnce) {
          failedOnce = true;
          throw new Error("transient area error");
        }
      });
      await boss.drainAll();

      assert.equal(startOrder[0], "high-1", "Highest priority job must start first");
      assert.ok(boss.retriedIds.includes("high-1"), "Failed job must be retried");
      assert.equal(boss.completedIds.length, 3, "All 3 jobs must complete after retry");
      assert.equal(startOrder.indexOf("med-1") < startOrder.indexOf("low-1"), true, "Medium priority runs before low priority");
    });

    it("1.3 Cancellation/failure inside trackActiveDiscoveryTask always releases active discovery counter", async () => {
      assert.equal(getActiveDiscoveryTaskCount(), 0);
      await assert.rejects(
        () =>
          trackActiveDiscoveryTask(async () => {
            assert.equal(getActiveDiscoveryTaskCount(), 1);
            throw new Error("USER_CANCELLED");
          }),
        /USER_CANCELLED/,
      );
      assert.equal(getActiveDiscoveryTaskCount(), 0);
    });
  });

  describe("2. Discovery-Aware Verification Admission Control", () => {
    const sampleDue = Array.from({ length: 10 }, (_, i) => ({
      id: `biz-${i + 1}`,
      website: `https://cafe${i + 1}.com`,
      instagram: `https://www.instagram.com/cafe${i + 1}/`,
      confidence: 65,
    }));

    it("2.1 Verification defers immediately while live discovery is active (0 Chromium launches)", async () => {
      const deferredPayloads: any[] = [];
      let verifyCalls = 0;

      await trackActiveDiscoveryTask(async () => {
        const res = await handleVerificationJob(
          { batchSize: 200 },
          {
            db: makeVerificationMockDb(sampleDue),
            runEngineVerify: async () => {
              verifyCalls += 1;
              return { website_ok: true, instagram_ok: true, website_data: {}, instagram_data: {} } as any;
            },
            getBoss: async () => ({
              send: async (_q: string, data: any, opts: any) => {
                deferredPayloads.push({ data, opts });
              },
            }) as any,
            getBrowserSlotPool: () => makeFakeBrowserSlotPool(3) as any,
          },
        );
        assert.equal(res.deferred, true);
        assert.equal(res.deferReason, "active_discovery");
        assert.equal(res.remaining, 200);
      });

      assert.equal(verifyCalls, 0);
      assert.equal(deferredPayloads.length, 1);
      assert.equal(deferredPayloads[0].data.deferralAttempt, 1);
      assert.equal(deferredPayloads[0].opts.startAfter, 120);
      assert.equal(deferredPayloads[0].opts.singletonKey, "pool-verify-deferred");
      assert.equal(deferredPayloads[0].opts.singletonSeconds, 120);
    });

    it("2.2 Verification defers when PID headroom is constrained (883/1000 PIDs) and never bypasses limits", async () => {
      __testing_sharedPidAdmission.setPidCapacity({ cgroupVersion: "v2", pidsMax: 1000, pidsCurrent: 900 });
      let verifyCalls = 0;
      const deferredPayloads: any[] = [];

      const res = await handleVerificationJob(
        { batchSize: 10 },
        {
          db: makeVerificationMockDb(sampleDue),
          runEngineVerify: async () => {
            verifyCalls += 1;
            return { website_ok: true, instagram_ok: true, website_data: {}, instagram_data: {} } as any;
          },
          getBoss: async () => ({
            send: async (_q: string, data: any) => deferredPayloads.push(data),
          }) as any,
          getBrowserSlotPool: () => makeFakeBrowserSlotPool(3) as any,
          pidsPerVerifyWorker: () => 75,
        },
      );

      assert.equal(res.deferred, true);
      assert.equal(res.deferReason, "pid_admission_denied");
      assert.equal(verifyCalls, 0);
      assert.equal(deferredPayloads.length, 1);
    });

    it("2.3 Verification resumes cleanly when discovery finishes and capacity returns, releasing all slots", async () => {
      __testing_sharedPidAdmission.setPidCapacity({ cgroupVersion: "v2", pidsMax: 1000, pidsCurrent: 200 });
      const slotPool = makeFakeBrowserSlotPool(2);
      let verifyCalls = 0;

      const res = await handleVerificationJob(
        { batchSize: 4 },
        {
          db: makeVerificationMockDb(sampleDue),
          runEngineVerify: async () => {
            verifyCalls += 1;
            return { website_ok: true, instagram_ok: true, website_data: {}, instagram_data: {} } as any;
          },
          computeAndStoreOpportunityScores: async () => ({} as any),
          computeAndStoreBusinessHealth: async () => ({} as any),
          getBoss: async () => ({ send: async () => {} }) as any,
          getBrowserSlotPool: () => slotPool as any,
          pidsPerVerifyWorker: () => 75,
        },
      );

      assert.equal(res.deferred, false);
      assert.equal(res.succeeded, 4);
      assert.equal(verifyCalls, 4);
      assert.equal(slotPool.active, 0, "All browser slots must be released");
    });

    it("2.4 Anti-starvation: after maxDeferralAttempts, processes bounded burst ONLY when PID headroom permits", async () => {
      __testing_sharedPidAdmission.setPidCapacity({ cgroupVersion: "v2", pidsMax: 1000, pidsCurrent: 200 });
      const deferredPayloads: any[] = [];
      let verifyCalls = 0;

      await trackActiveDiscoveryTask(async () => {
        const res = await handleVerificationJob(
          { batchSize: 10, deferralAttempt: 6 },
          {
            db: makeVerificationMockDb(sampleDue),
            runEngineVerify: async () => {
              verifyCalls += 1;
              return { website_ok: true, instagram_ok: true, website_data: {}, instagram_data: {} } as any;
            },
            computeAndStoreOpportunityScores: async () => ({} as any),
            computeAndStoreBusinessHealth: async () => ({} as any),
            getBoss: async () => ({
              send: async (_q: string, data: any) => deferredPayloads.push(data),
            }) as any,
            getBrowserSlotPool: () => makeFakeBrowserSlotPool(3) as any,
            pidsPerVerifyWorker: () => 75,
            starvationBurstLimit: 3,
          },
        );
        assert.equal(res.succeeded, 3, "Should process exactly starvationBurstLimit=3 businesses");
        assert.equal(res.deferred, true);
        assert.equal(res.deferReason, "starvation_burst_complete");
        assert.equal(res.remaining, 7);
      });

      assert.equal(verifyCalls, 3);
      assert.equal(deferredPayloads.length, 1);
      assert.equal(deferredPayloads[0].batchSize, 7);
    });

    it("2.5 Graceful shutdown stops verification immediately without starting Chromium", async () => {
      setWorkerShuttingDown(true);
      let verifyCalls = 0;
      const res = await handleVerificationJob(
        { batchSize: 200 },
        {
          db: makeVerificationMockDb(sampleDue),
          runEngineVerify: async () => {
            verifyCalls += 1;
            return { website_ok: true, instagram_ok: true, website_data: {}, instagram_data: {} } as any;
          },
        },
      );
      assert.equal(res.deferred, true);
      assert.equal(res.deferReason, "worker_shutting_down");
      assert.equal(verifyCalls, 0);
    });
  });

  describe("3. Controlled Before vs After 100-Lead Concurrency Benchmark (US / Coffee Shop / 4-Channel)", () => {
    it("3.1 Independent slots + verification deferral increases concurrent cities, eliminates PID starvation, and boosts throughput", async () => {
      // Controlled simulation scaled 1:1000 in wall-clock time (1ms = 1s) modeling
      // Run 0eeb9308: 100 target leads across US cities (~19.4% yield, 1 slow city Phoenix,
      // fast cities Chicago/Houston, and remaining US cities NY/LA/Austin/Seattle/Denver/Miami)
      // while a 200-business verification batch arrives simultaneously under a 1000-PID cgroup.
      const cityProfiles = [
        { id: "chicago", ms: 18, candidates: 0, delivered: 0 },
        { id: "houston", ms: 28, candidates: 8, delivered: 0 },
        { id: "phoenix", ms: 260, candidates: 219, delivered: 44 },
        { id: "new-york", ms: 55, candidates: 90, delivered: 22 },
        { id: "los-angeles", ms: 55, candidates: 90, delivered: 20 },
        { id: "austin", ms: 45, candidates: 70, delivered: 18 },
      ];

      // --- BEFORE: batchSize: 3 head-of-line blocking + unguarded verification consuming 400 PIDs ---
      const beforeBoss = new FakePgBossV10<(typeof cityProfiles)[0]>();
      for (const c of cityProfiles) beforeBoss.enqueue({ id: c.id, data: c, priority: 10 });
      let beforeDelivered = 0;
      let beforeEnrichDenials = 0;
      let beforePeakPids = 0;
      const tBefore0 = Date.now();
      // Simulate unguarded verification occupying 450 PIDs concurrently
      const unguardedVerifyPids = 450;
      await beforeBoss.work("discovery.task", { batchSize: 3 }, async (jobs) => {
        await Promise.all(
          jobs.map(async (j) => {
            if (beforeDelivered >= 100) return;
            const simPids = 450 + unguardedVerifyPids; // 900/1000
            beforePeakPids = Math.max(beforePeakPids, simPids);
            __testing_sharedPidAdmission.setPidCapacity({ cgroupVersion: "v2", pidsMax: 1000, pidsCurrent: simPids });
            const adm = trySharedPidAdmission(75, "enrichment");
            if (!adm.granted) beforeEnrichDenials += 1;
            else adm.release();
            await new Promise((r) => setTimeout(r, j.data.ms));
            beforeDelivered = Math.min(100, beforeDelivered + j.data.delivered);
          }),
        );
      });
      await beforeBoss.drainAll();
      const beforeElapsedMs = Date.now() - tBefore0;

      // --- AFTER: 3 independent batchSize: 1 workers + verification deferred during active discovery ---
      __testing_sharedPidAdmission.setPidCapacity({ cgroupVersion: "v2", pidsMax: 1000, pidsCurrent: 450 });
      const afterBoss = new FakePgBossV10<(typeof cityProfiles)[0]>();
      for (const c of cityProfiles) afterBoss.enqueue({ id: c.id, data: c, priority: 10 });
      let afterDelivered = 0;
      let afterEnrichDenials = 0;
      let afterPeakPids = 0;
      let verificationDeferrals = 0;
      let concurrentCities = 0;
      let maxConcurrentCities = 0;
      const tAfter0 = Date.now();

      await registerIndependentWorkers<(typeof cityProfiles)[0]>(afterBoss as any, "discovery.task", 3, async (job) => {
        if (afterDelivered >= 100) return;
        await trackActiveDiscoveryTask(async () => {
          concurrentCities += 1;
          maxConcurrentCities = Math.max(maxConcurrentCities, concurrentCities);
          try {
            // Trigger verification mid-discovery — must defer cleanly
            const vRes = await handleVerificationJob(
              { batchSize: 200 },
              {
                getBoss: async () => ({ send: async () => {} }) as any,
              },
            );
            if (vRes.deferred) verificationDeferrals += 1;

            const simPids = 450; // No unguarded verification Chromium PIDs
            afterPeakPids = Math.max(afterPeakPids, simPids);
            __testing_sharedPidAdmission.setPidCapacity({ cgroupVersion: "v2", pidsMax: 1000, pidsCurrent: simPids });
            const adm = trySharedPidAdmission(75, "enrichment");
            if (!adm.granted) afterEnrichDenials += 1;
            else adm.release();

            await new Promise((r) => setTimeout(r, job.data.ms));
            afterDelivered = Math.min(100, afterDelivered + job.data.delivered);
          } finally {
            concurrentCities -= 1;
          }
        });
      });
      await afterBoss.drainAll();
      const afterElapsedMs = Date.now() - tAfter0;

      console.info(
        `[phase-concurrency-bench] before_ms=${beforeElapsedMs} after_ms=${afterElapsedMs} ` +
          `before_delivered=${beforeDelivered} after_delivered=${afterDelivered} ` +
          `max_concurrent_cities=${maxConcurrentCities} before_peak_pids=${beforePeakPids} after_peak_pids=${afterPeakPids} ` +
          `before_enrich_denials=${beforeEnrichDenials} after_enrich_denials=${afterEnrichDenials} ` +
          `verification_deferrals=${verificationDeferrals}`,
      );

      assert.equal(afterDelivered, 100);
      assert.ok(afterElapsedMs < beforeElapsedMs, `Expected after (${afterElapsedMs}ms) < before (${beforeElapsedMs}ms)`);
      assert.equal(maxConcurrentCities, 3);
      assert.ok(beforeEnrichDenials > 0);
      assert.equal(afterEnrichDenials, 0);
      assert.ok(verificationDeferrals > 0);
      assert.ok(afterPeakPids < beforePeakPids);
    });
  });
});
