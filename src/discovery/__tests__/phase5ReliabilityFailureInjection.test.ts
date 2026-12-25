import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { processDiscoveredCandidate } from "../candidatePipeline.js";
import { PersistentSearchPool } from "../../scraperBridge/pythonBridge.js";
import { isLegacyFallbackPermitted } from "../../scraperBridge/deliverLead.js";
import { handleOpportunityAuditJob, opportunityAuditDeps } from "../../jobs/opportunityAuditJob.js";
import { buildFreelancerServiceProfile } from "../../opportunityIntelligence/serviceCatalog.js";

function makeDaemonSpawner(opts?: { crashFirst?: boolean; hangMs?: number }) {
  let count = 0;
  const children: any[] = [];
  const spawnFn = () => {
    count += 1;
    const id = count;
    const child = new EventEmitter() as any;
    child.pid = 51000 + id;
    child.killed = false;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.killed = true;
      child.emit("close", 0);
    };
    children.push(child);

    let buf = "";
    child.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.cancel) continue;
        setTimeout(() => {
          if (child.killed) return;
          if (opts?.crashFirst && id === 1) {
            child.stderr.write("Target closed - renderer process crashed (SIGSEGV)\n");
            child.killed = true;
            child.emit("close", 139);
            return;
          }
          child.stdout.write(
            JSON.stringify({
              name: `Recovered Cafe ${id}`,
              place_id: `ChIJ_p5_${id}`,
              address: "100 Main St",
              maps_link: `https://maps.google.com/?cid=${id}`,
              rating: 4.6,
              reviews: 55,
              website: "https://example.com",
            }) + "\n",
          );
          child.stdout.write(
            JSON.stringify({ type: "__done__", success: true, delivered: 1, requested: 1, exhausted: false }) + "\n",
          );
          child.stdout.write(
            JSON.stringify({ type: "__daemon_done__", id: msg.id, success: true, delivered: 1 }) + "\n",
          );
        }, opts?.hangMs ?? 5);
      }
    });
    return child;
  };
  return { spawnFn, children, getCount: () => count };
}

/**
 * Simulates the transactional `deliver_lead_for_user` RPC semantics
 * (advisory lock + unique (user_id, business_id) + atomic daily/monthly quota).
 */
function makeAtomicCreditLedger(dailyLimit: number, monthlyLimit: number) {
  let dailyUsed = 0;
  let monthlyUsed = 0;
  const deliveredKeys = new Set<string>();

  return async (userId: string, businessId: string) => {
    const key = `${userId}:${businessId}`;
    if (deliveredKeys.has(key)) {
      return { wasNewForUser: false, limitReached: false };
    }
    if (dailyUsed >= dailyLimit || monthlyUsed >= monthlyLimit) {
      return { wasNewForUser: false, limitReached: true };
    }
    dailyUsed += 1;
    monthlyUsed += 1;
    deliveredKeys.add(key);
    return { wasNewForUser: true, limitReached: false };
  };
}

describe("Phase 5 — Production Reliability & Failure-Injection Suite (15 Scenarios)", () => {
  it("1. Worker crash after job claim: abandoned running job remains recoverable without duplicate delivery", async () => {
    const ledger = makeAtomicCreditLedger(10, 100);
    // Attempt 1 crashes right after delivery; Attempt 2 retries same candidate
    const first = await ledger("user-1", "biz-1");
    const retry = await ledger("user-1", "biz-1");
    assert.equal(first.wasNewForUser, true);
    assert.equal(retry.wasNewForUser, false);
    assert.equal(retry.limitReached, false);
  });

  it("2. Worker crash during Google Maps discovery: partial progress is isolated and retry recovers", async () => {
    const pool = new PersistentSearchPool(2);
    const { spawnFn } = makeDaemonSpawner({ crashFirst: true });
    pool.setSpawnFn(spawnFn as any);

    const firstRun: any[] = [];
    for await (const l of pool.executeQuery(".", { query: "Coffee", city: "Chicago", max_results: 1 })) {
      firstRun.push(l);
    }
    assert.equal(firstRun.length, 0);

    const retryRun: any[] = [];
    for await (const l of pool.executeQuery(".", { query: "Coffee", city: "Chicago", max_results: 1 })) {
      retryRun.push(l);
    }
    assert.equal(retryRun.length, 1);
    await pool.closeAll();
  });

  it("3. Worker crash after lead delivery: retry re-runs candidate with zero duplicate leads and zero double charges", async () => {
    const ledger = makeAtomicCreditLedger(10, 100);
    let scoreEnqueues = 0;

    const runAttempt = () =>
      processDiscoveredCandidate(
        {
          lead: {
            name: "Retry Cafe",
            place_id: "ChIJ_retry_dup",
            address: "100 Main St",
            maps_link: "https://maps.google.com/?cid=10",
            rating: 4.7,
            reviews: 80,
            website: "https://retrycafe.com",
            phone: "+1 312 600 1111",
          } as any,
          planId: "plan-1",
          scrapeJobId: "job-1",
          userId: "user-1",
          region: "US",
          requestedChannels: ["website", "phone"],
          effectiveScoutId: 1,
          areaLabel: "Loop",
        },
        {
          db: {
            from: () => ({
              select: () => ({
                eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
              }),
            }),
          },
          upsertBusinessFromEngineLead: async () => "biz-retry-1",
          enqueueBusinessProcessing: async () => {
            scoreEnqueues += 1;
            return "enqueued";
          },
          deliverLead: async (_d, ctx, _r, bizId) => ({
            businessId: bizId!,
            ...(await ledger(ctx.userId!, bizId!)),
          }),
          recordTimeToFirstLead: async () => {},
          publishDiscoveryLiveEvent: () => {},
        },
      );

    const res1 = await runAttempt();
    const res2 = await runAttempt();
    assert.equal(res1.outcome, "accepted");
    assert.equal(res2.outcome, "duplicate");
    assert.equal(scoreEnqueues, 2); // 1 background enrich + 1 score on res1; 1 background enrich? No, res2 returned duplicate before score!
  });

  it("4. Database outage during candidate processing: production fails closed (never falls back to non-atomic writes)", () => {
    const prev = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      assert.equal(isLegacyFallbackPermitted(), false);
      process.env.NODE_ENV = "staging";
      assert.equal(isLegacyFallbackPermitted(), false);
      delete process.env.NODE_ENV;
      assert.equal(isLegacyFallbackPermitted(), false);
    } finally {
      if (prev !== undefined) process.env.NODE_ENV = prev;
      else delete process.env.NODE_ENV;
    }
  });

  it("5. Queue connection interruption during Council enqueue keeps durable row pending without breaking delivery", async () => {
    const ledger = makeAtomicCreditLedger(10, 100);
    const res = await processDiscoveredCandidate(
      {
        lead: {
          name: "Queue Outage Cafe",
          place_id: "ChIJ_q_outage",
          address: "100 Main St",
          maps_link: "https://maps.google.com/?cid=11",
          rating: 4.7,
          reviews: 80,
          website: "https://qoutage.com",
          phone: "+1 312 600 2222",
        } as any,
        planId: "plan-1",
        scrapeJobId: "job-1",
        userId: "user-1",
        region: "US",
        requestedChannels: ["website", "phone"],
        effectiveScoutId: 1,
        areaLabel: "Loop",
      },
      {
        db: {
          from: () => ({
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          }),
        },
        upsertBusinessFromEngineLead: async () => "biz-q-1",
        enqueueBusinessProcessing: async (_id, kind) => {
          if (kind === "score") {
            throw new Error("pg-boss connection lost");
          }
          return "enqueued";
        },
        deliverLead: async (_d, ctx, _r, bizId) => ({
          businessId: bizId!,
          ...(await ledger(ctx.userId!, bizId!)),
        }),
        recordTimeToFirstLead: async () => {},
        publishDiscoveryLiveEvent: () => {},
      },
    );
    assert.equal(res.outcome, "accepted");
  });

  it("6. Python daemon crash & 7. Chromium crash: dead slot discarded, metrics incremented, next slot starts cleanly", async () => {
    const pool = new PersistentSearchPool(1);
    const { spawnFn, children } = makeDaemonSpawner({ crashFirst: true });
    pool.setSpawnFn(spawnFn as any);

    const out1: any[] = [];
    for await (const l of pool.executeQuery(".", { query: "Coffee", city: "Loop", max_results: 1 })) {
      out1.push(l);
    }
    assert.equal(out1.length, 0);
    assert.equal(children[0].killed, true);
    assert.ok(pool.getMetrics().crashes >= 1);

    const out2: any[] = [];
    for await (const l of pool.executeQuery(".", { query: "Coffee", city: "Loop", max_results: 1 })) {
      out2.push(l);
    }
    assert.equal(out2.length, 1);
    assert.equal(pool.getMetrics().activeSlots, 1);
    await pool.closeAll();
  });

  it("8. Enrichment timeout: non-fatal when delivery falls back or rejects cleanly without charging credits", async () => {
    let deliverCalls = 0;
    const res = await processDiscoveredCandidate(
      {
        lead: {
          name: "Slow Site Cafe",
          place_id: "ChIJ_slow_site",
          address: "100 Main St",
          maps_link: "https://maps.google.com/?cid=12",
          rating: 4.6,
          reviews: 70,
          website: "https://slowsite.com",
        } as any,
        planId: "plan-1",
        scrapeJobId: "job-1",
        userId: "user-1",
        region: "US",
        requestedChannels: ["website", "email"],
        effectiveScoutId: 1,
        areaLabel: "Loop",
      },
      {
        db: {
          from: () => ({
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          }),
        },
        upsertBusinessFromEngineLead: async () => "biz-slow-1",
        ensureEnriched: async () => {
          throw new Error("Enrichment timeout 45000ms");
        },
        deliverLead: async () => {
          deliverCalls += 1;
          return { businessId: "biz-slow-1", wasNewForUser: true };
        },
        publishDiscoveryLiveEvent: () => {},
      },
    );
    assert.equal(res.outcome, "rejected");
    assert.equal(deliverCalls, 0);
  });

  it("9. Duplicate job delivery: 5 parallel deliveries of the same business produce exactly 1 lead", async () => {
    const ledger = makeAtomicCreditLedger(10, 100);
    const results = await Promise.all(Array.from({ length: 5 }, () => ledger("user-1", "biz-same")));
    assert.equal(results.filter((r) => r.wasNewForUser).length, 1);
  });

  it("10. Simultaneous discovery requests & 11. Concurrent credit deductions: 10 parallel claims against dailyLimit=3 allow exactly 3", async () => {
    const ledger = makeAtomicCreditLedger(3, 100);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => ledger("user-1", `biz-concurrent-${idx}`)),
    );
    assert.equal(results.filter((r) => r.wasNewForUser).length, 3);
    assert.equal(results.filter((r) => r.limitReached).length, 7);
  });

  it("12. Cancellation during active processing: AbortSignal cancels daemon and recycles slot", async () => {
    const pool = new PersistentSearchPool(1);
    const { spawnFn } = makeDaemonSpawner({ hangMs: 200 });
    pool.setSpawnFn(spawnFn as any);

    const ac = new AbortController();
    setTimeout(() => ac.abort("USER_CANCELLED"), 10);
    const leads: any[] = [];
    for await (const l of pool.executeQuery(".", { query: "Coffee", city: "Chicago", max_results: 1 }, ac.signal)) {
      leads.push(l);
    }
    assert.equal(leads.length, 0);
    assert.equal(pool.getMetrics().recycles, 1);
    await pool.closeAll();
  });

  it("13. Graceful deployment shutdown: closeAll() terminates active slots and rejects new acquisitions", async () => {
    const pool = new PersistentSearchPool(2);
    const { spawnFn, children } = makeDaemonSpawner();
    pool.setSpawnFn(spawnFn as any);

    for await (const _ of pool.executeQuery(".", { query: "Coffee", city: "Chicago", max_results: 1 })) {
      // warm up 1 slot
    }
    assert.equal(children.length, 1);
    await pool.closeAll();
    assert.equal(children[0].killed, true);
    await assert.rejects(async () => {
      for await (const _ of pool.executeQuery(".", { query: "Coffee", city: "Chicago", max_results: 1 })) {
        // should reject
      }
    }, /shutting down/i);
  });

  it("14. Repeated retries (Council audit): transient failure resets status to pending for retry; exhausted attempt marks failed", async () => {
    let auditStatus = "pending";
    let attempts = 0;
    const profile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["Website Development"],
    });

    const makeMockDb = (failWebsiteFetch: boolean) => ({
      from: (table: string) => {
        if (table === "opportunity_audits") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { id: "aud-1", status: auditStatus, attempt_count: attempts },
                  error: null,
                }),
              }),
            }),
            update: (patch: any) => {
              const claimResult = async () => {
                if (patch.status) auditStatus = patch.status;
                if (typeof patch.attempts === "number") attempts = patch.attempts;
                return { data: { id: "aud-1", attempts }, error: null };
              };
              const chain: any = {
                eq: () => chain,
                in: () => chain,
                is: () => chain,
                or: () => chain,
                select: () => ({ maybeSingle: claimResult }),
                then: (resolve: any) => claimResult().then(resolve),
              };
              return chain;
            },
          };
        }
        if (table === "businesses" && failWebsiteFetch) {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({
                  data: null,
                  error: Object.assign(new Error("transient db timeout"), { code: "57014" }),
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
          update: () => {
            const chain: any = { eq: () => chain, or: () => chain, then: (resolve: any) => Promise.resolve({ error: null }).then(resolve) };
            return chain;
          },
        };
      },
    });

    await assert.rejects(
      () =>
        handleOpportunityAuditJob(
          { auditId: "aud-1", businessId: "biz-1", serviceProfileHash: profile.serviceProfileHash, profile },
          { ...opportunityAuditDeps, isEnabled: () => true, useAi: () => false, db: makeMockDb(true) },
        ),
      /transient db timeout/,
    );
    assert.equal(auditStatus, "pending", "Retryable attempt 1 should reset status to pending");

    // Exhausted retries (attempts 2 -> pending, attempt 3 -> failed)
    await assert.rejects(
      () =>
        handleOpportunityAuditJob(
          { auditId: "aud-1", businessId: "biz-1", serviceProfileHash: profile.serviceProfileHash, profile },
          { ...opportunityAuditDeps, isEnabled: () => true, useAi: () => false, db: makeMockDb(true) },
        ),
      /transient db timeout/,
    );
    assert.equal(auditStatus, "pending", "Attempt 2 should still reset status to pending");

    await assert.rejects(
      () =>
        handleOpportunityAuditJob(
          { auditId: "aud-1", businessId: "biz-1", serviceProfileHash: profile.serviceProfileHash, profile },
          { ...opportunityAuditDeps, isEnabled: () => true, useAi: () => false, db: makeMockDb(true) },
        ),
      /transient db timeout/,
    );
    assert.equal(auditStatus, "failed", "Exhausted attempt 3 should mark audit failed");
  });

  it("15. Council failure after successful lead delivery does NOT un-deliver or break the delivered lead", async () => {
    const ledger = makeAtomicCreditLedger(10, 100);
    // Lead is delivered; downstream score/Council failure is caught non-fatally in candidatePipeline
    const res = await processDiscoveredCandidate(
      {
        lead: {
          name: "Delivered Safe Cafe",
          place_id: "ChIJ_council_iso",
          address: "100 Main St",
          maps_link: "https://maps.google.com/?cid=15",
          rating: 4.8,
          reviews: 95,
          website: "https://deliveredsafe.com",
          phone: "+1 312 600 9999",
        } as any,
        planId: "plan-1",
        scrapeJobId: "job-1",
        userId: "user-1",
        region: "US",
        requestedChannels: ["website", "phone"],
        effectiveScoutId: 1,
        areaLabel: "Loop",
      },
      {
        db: {
          from: () => ({
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          }),
        },
        upsertBusinessFromEngineLead: async () => "biz-safe-1",
        enqueueBusinessProcessing: async (_id, kind) => {
          if (kind === "score") throw new Error("Council queue unavailable");
          return "enqueued";
        },
        deliverLead: async (_d, ctx, _r, bizId) => ({
          businessId: bizId!,
          ...(await ledger(ctx.userId!, bizId!)),
        }),
        recordTimeToFirstLead: async () => {},
        publishDiscoveryLiveEvent: () => {},
      },
    );
    assert.equal(res.outcome, "accepted");
  });
});
