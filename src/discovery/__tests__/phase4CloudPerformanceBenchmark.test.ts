import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { processDiscoveredCandidate } from "../candidatePipeline.js";
import { PersistentSearchPool, isBrowserCrashStderrLine } from "../../scraperBridge/pythonBridge.js";
import { collectOrLoadSharedEvidence, opportunityAuditDeps } from "../../jobs/opportunityAuditJob.js";
import { buildEvidenceBundle } from "../../opportunityIntelligence/evidenceCollector.js";

function makeFakeSearchDaemonSpawn(options?: { crashOnAreaQuery?: string; simulatedColdStartMs?: number; simulatedWarmMs?: number }) {
  const coldMs = options?.simulatedColdStartMs ?? 25;
  const warmMs = options?.simulatedWarmMs ?? 3;
  let spawnCount = 0;

  const spawnFn = () => {
    spawnCount += 1;
    const myId = spawnCount;
    const child = new EventEmitter() as any;
    child.pid = 40000 + myId;
    child.killed = false;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.killed = true;
      child.emit("close", 0);
    };

    let areaCount = 0;
    let buf = "";
    child.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.cancel) continue;
        areaCount += 1;
        const delay = areaCount === 1 ? coldMs : warmMs;
        setTimeout(() => {
          if (child.killed) return;
          if (options?.crashOnAreaQuery && msg.params?.city === options.crashOnAreaQuery) {
            child.stderr.write("ERROR: Target closed - renderer process crashed\n");
            child.killed = true;
            child.emit("close", 1);
            return;
          }
          child.stdout.write(
            JSON.stringify({
              name: `Cafe ${msg.params?.city ?? myId}`,
              place_id: `ChIJ_test_${myId}_${areaCount}`,
              address: "100 Main St",
              maps_link: `https://maps.google.com/?cid=${myId}${areaCount}`,
              rating: 4.6,
              reviews: 45,
              website: "https://example.com",
            }) + "\n",
          );
          child.stdout.write(
            JSON.stringify({ type: "__done__", success: true, delivered: 1, requested: 1, exhausted: false }) + "\n",
          );
          child.stdout.write(
            JSON.stringify({ type: "__daemon_done__", id: msg.id, success: true, delivered: 1 }) + "\n",
          );
        }, delay);
      }
    });

    return child;
  };

  return { spawnFn, getSpawnCount: () => spawnCount };
}

describe("Phase 4 — Cloud Discovery Performance & Efficiency Benchmark", () => {
  it("1. Multi-area (7 areas) with PersistentSearchPool reduces cold browser launches from 7 to <= 2 and improves latency", async () => {
    const pool = new PersistentSearchPool(2);
    const { spawnFn, getSpawnCount } = makeFakeSearchDaemonSpawn({ simulatedColdStartMs: 30, simulatedWarmMs: 2 });
    pool.setSpawnFn(spawnFn as any);

    const areas = ["Loop", "River North", "West Loop", "Lincoln Park", "Wicker Park", "Logan Square", "Lakeview"];
    const t0 = Date.now();
    await Promise.all(
      areas.map(async (city) => {
        const leads: any[] = [];
        for await (const lead of pool.executeQuery(".", { query: "Coffee Shop", city, max_results: 1 })) {
          leads.push(lead);
        }
        assert.equal(leads.length, 1);
      }),
    );
    const elapsedMs = Date.now() - t0;
    const metrics = pool.getMetrics();
    await pool.closeAll();

    assert.equal(getSpawnCount(), 2, "Bounded pool of 2 slots should spawn at most 2 daemons across 7 areas");
    assert.equal(metrics.coldLaunches, 2);
    assert.equal(metrics.warmHits, 5);
    assert.ok(elapsedMs < 1000, `Expected fast bounded execution, got ${elapsedMs}ms`);
  });

  it("2. Browser crash isolation: crashed slot is discarded without poisoning healthy sibling slots", async () => {
    const pool = new PersistentSearchPool(2);
    const { spawnFn } = makeFakeSearchDaemonSpawn({ crashOnAreaQuery: "CrashCity" });
    pool.setSpawnFn(spawnFn as any);

    const results: string[] = [];
    for await (const lead of pool.executeQuery(".", { query: "Coffee Shop", city: "CrashCity", max_results: 1 })) {
      results.push(lead.name);
    }
    assert.equal(results.length, 0);

    // Subsequent query must recover cleanly with a fresh slot
    const recovered: string[] = [];
    for await (const lead of pool.executeQuery(".", { query: "Coffee Shop", city: "HealthyCity", max_results: 1 })) {
      recovered.push(lead.name);
    }
    assert.equal(recovered.length, 1);
    assert.ok(pool.getMetrics().crashes >= 1);
    await pool.closeAll();
  });

  it("3. Target reached / AbortSignal cancels active daemon slot cleanly", async () => {
    const pool = new PersistentSearchPool(1);
    const { spawnFn } = makeFakeSearchDaemonSpawn({ simulatedColdStartMs: 80 });
    pool.setSpawnFn(spawnFn as any);

    const ac = new AbortController();
    setTimeout(() => ac.abort("TARGET_REACHED"), 15);
    const leads: any[] = [];
    for await (const lead of pool.executeQuery(".", { query: "Coffee Shop", city: "AbortCity", max_results: 1 }, ac.signal)) {
      leads.push(lead);
    }
    assert.equal(leads.length, 0);
    assert.equal(pool.getMetrics().recycles, 1);
    await pool.closeAll();
  });

  it("4. High duplicate rate: pre-upsert placeId check skips upsert, Step 5a query, and enrichment", async () => {
    let upsertCalls = 0;
    let enrichCalls = 0;
    let leadsSelectCalls = 0;

    const mockDb = {
      from: (table: string) => {
        if (table === "businesses") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { id: "biz-existing" }, error: null }),
              }),
            }),
          };
        }
        if (table === "leads") {
          leadsSelectCalls += 1;
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: { id: "lead-existing" }, error: null }),
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      },
    };

    const res = await processDiscoveredCandidate(
      {
        lead: {
          name: "Existing Cafe",
          place_id: "ChIJ_dup_1",
          address: "100 Main St",
          maps_link: "https://maps.google.com/?cid=1",
          rating: 4.7,
          reviews: 120,
          website: "https://existing.example",
          phone: "+1 312 600 1234",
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
        db: mockDb,
        upsertBusinessFromEngineLead: async () => {
          upsertCalls += 1;
          return "biz-existing";
        },
        ensureEnriched: async () => {
          enrichCalls += 1;
        },
        publishDiscoveryLiveEvent: () => {},
      },
    );

    assert.equal(res.outcome, "duplicate");
    assert.equal(upsertCalls, 0);
    assert.equal(enrichCalls, 0);
    assert.equal(leadsSelectCalls, 1);
  });

  it("5. New candidate with placeId skips redundant Step 5a leads lookup and skips sync enrichment when channels already satisfied", async () => {
    let leadsSelectCalls = 0;
    let enrichCalls = 0;
    let deliverCalls = 0;

    const mockDb = {
      from: (table: string) => {
        if (table === "businesses") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
          };
        }
        if (table === "leads") {
          leadsSelectCalls += 1;
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      },
    };

    const res = await processDiscoveredCandidate(
      {
        lead: {
          name: "Ready Cafe",
          place_id: "ChIJ_ready_1",
          address: "200 Main St",
          maps_link: "https://maps.google.com/?cid=2",
          rating: 4.8,
          reviews: 85,
          website: "https://readycafe.com",
          phone: "+1 312 600 4321",
          email: "hello@readycafe.com",
          instagram: "https://www.instagram.com/readycafe/",
          country_code: "US",
        } as any,
        planId: "plan-1",
        scrapeJobId: "job-1",
        userId: "user-1",
        region: "US",
        requestedChannels: ["website", "phone", "email", "instagram"],
        effectiveScoutId: 1,
        areaLabel: "Loop",
      },
      {
        db: mockDb,
        upsertBusinessFromEngineLead: async () => "00000000-0000-4000-8000-000000000001",
        enqueueBusinessProcessing: async () => ({ status: "enqueued" } as any),
        ensureEnriched: async () => {
          enrichCalls += 1;
        },
        ensureIntelligence: async () => {},
        deliverLead: async () => {
          deliverCalls += 1;
          return { wasNewForUser: true, limitReached: false, leadId: "lead-1" } as any;
        },
        recordTimeToFirstLead: async () => {},
        publishDiscoveryLiveEvent: () => {},
      },
    );

    assert.equal(res.outcome, "accepted");
    assert.equal(leadsSelectCalls, 0, "Step 5a leads query should be skipped when placeId was checked in Step 4b");
    assert.equal(enrichCalls, 0, "Sync enrichment should be skipped when all requested channels are already satisfied");
    assert.equal(deliverCalls, 1);
  });

  it("6. High invalid-candidate rate rejects niche mismatches and low reviews before DB upsert", async () => {
    let upsertCalls = 0;
    const rejectReasons: string[] = [];

    const candidates = [
      { name: "Santee Studios", category: "Photography studio", niche: "Coffee Shop", rating: 4.9, reviews: 64 },
      { name: "New Coffee", category: "Coffee shop", niche: "Coffee Shop", rating: 4.8, reviews: 5 },
      { name: "Low Rated", category: "Coffee shop", niche: "Coffee Shop", rating: 3.2, reviews: 100 },
    ];

    for (const c of candidates) {
      const res = await processDiscoveredCandidate(
        {
          lead: {
            ...c,
            place_id: `ChIJ_bad_${c.name}`,
            address: "100 Main St",
            maps_link: "https://maps.google.com/?cid=99",
            website: "https://example.com",
          } as any,
          planId: "plan-1",
          scrapeJobId: "job-1",
          userId: "user-1",
          region: "US",
          requestedChannels: ["website"],
          effectiveScoutId: 1,
          areaLabel: "Loop",
        },
        {
          upsertBusinessFromEngineLead: async () => {
            upsertCalls += 1;
            return "should-not-happen";
          },
          publishDiscoveryLiveEvent: () => {},
        },
      );
      assert.equal(res.outcome, "rejected");
      if (res.outcome === "rejected") rejectReasons.push(res.reason);
    }

    assert.equal(upsertCalls, 0);
    assert.equal(rejectReasons.length, 3);
  });

  it("7. Repeated discovery with reusable evidence snapshot saves HTTP inspection calls", async () => {
    const biz = {
      id: "biz-cache-1",
      name: "Cached Cafe",
      category: "Coffee shop",
      niche: "Coffee Shop",
      website: "https://cachedcafe.example",
      is_disqualified: false,
      signals: {},
    };
    const snap = buildEvidenceBundle(biz, {
      collectedAt: new Date(Date.now() - 60_000).toISOString(),
      httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 4 },
    });
    let httpInspectCalls = 0;
    const deps = {
      ...opportunityAuditDeps,
      db: {
        from: (table: string) => ({
          select: () => ({
            eq: () =>
              table === "businesses"
                ? { single: async () => ({ data: biz, error: null }) }
                : {
                    maybeSingle: async () => ({
                      data: {
                        snapshot: snap,
                        collected_at: new Date(Date.now() - 60_000).toISOString(),
                        expires_at: new Date(Date.now() + 23 * 3600_000).toISOString(),
                      },
                      error: null,
                    }),
                  },
          }),
        }),
      },
      inspectWebsiteSnapshot: async () => {
        httpInspectCalls += 1;
        return null as any;
      },
    };

    const out = await collectOrLoadSharedEvidence("biz-cache-1", { deps });
    assert.equal(httpInspectCalls, 0);
    assert.equal(out.evidenceHash, snap.evidenceHash);
  });

  it("8. Observability: isBrowserCrashStderrLine ignores benign Chromium startup/exit logs and catches real crashes", () => {
    const benignLines = [
      "[maps_scraper] Launching Chromium headless=True",
      "[driver] chromium_pid=12345 started",
      "[scraper] Chromium started in 620ms",
      "[driver] clean exit after target reached",
    ];
    for (const line of benignLines) {
      assert.equal(isBrowserCrashStderrLine(line), false, `False crash on benign line: ${line}`);
    }

    const realCrashLines = [
      "playwright._impl._errors.TargetClosedError: Target closed",
      "Browser has been closed unexpectedly",
      "Renderer process crashed (SIGSEGV)",
      "Process killed by SIGKILL (out of memory / oom-killed)",
    ];
    for (const line of realCrashLines) {
      assert.equal(isBrowserCrashStderrLine(line), true, `Missed real crash line: ${line}`);
    }
  });
});
