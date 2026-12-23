import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import jwt from "jsonwebtoken";
import { desktopRouter, desktopDeps } from "../desktop.js";
import { env } from "../../../config/env.js";

async function withServer(app: express.Express, fn: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("Desktop parallel /ingest: removes 14-cap, serializes task_summary updates without lost counts, coalesces overlapping duplicate batchIds, and avoids /complete double-counting", async () => {
  const origDeps = { ...desktopDeps };
  const userId = "user-perf-parallel-1";
  const token = jwt.sign({ sub: userId, email: "perf@example.com" }, env.SUPABASE_JWT_SECRET, {
    algorithm: "HS256",
  });

  const taskState: any = {
    id: "11111111-1111-4111-8111-111111111111",
    plan_id: "22222222-2222-4222-8222-222222222222",
    user_id: userId,
    city: "New York",
    niche: "Coffee Shop",
    country_code: "US",
    country_name: "United States",
    candidate_budget: 120,
    priority: 100,
    status: "queued",
    discovered_count: 0,
    accepted_count: 0,
    rejected_count: 0,
    last_heartbeat_at: null,
    started_at: null,
    completed_at: null,
    execution_target: "desktop",
    created_at: new Date().toISOString(),
    task_summary: { execution_target: "desktop", used_areas: [] },
  };

  const planState: any = {
    id: taskState.plan_id,
    scrape_job_id: "33333333-3333-4333-8333-333333333333",
    user_id: userId,
    status: "running",
    requested_count: 100,
    delivered_count: 0,
    channels: ["email", "phone", "instagram", "website"],
    region: "United States",
    profession_slug: "programming_tech",
    created_at: new Date().toISOString(),
  };

  const deliveredNames: string[] = [];
  let maxConcurrentEnrich = 0;
  let activeEnrich = 0;

  const mockDb: any = {
    from(table: string) {
      const filters: Record<string, any> = {};
      let updatePayload: any = null;
      const chain: any = {
        select() { return chain; },
        eq(col: string, val: any) { filters[col] = val; return chain; },
        in() { return chain; },
        is() { return chain; },
        order() { return chain; },
        limit() { return chain; },
        update(payload: any) { updatePayload = payload; return chain; },
        async maybeSingle() {
          if (table === "profiles") return { data: { subscription_plan: "premium" }, error: null };
          if (table === "discovery_plans") return { data: { ...planState }, error: null };
          if (table === "discovery_tasks") {
            if (updatePayload) {
              Object.assign(taskState, updatePayload);
              return { data: { ...taskState }, error: null };
            }
            return { data: { ...taskState }, error: null };
          }
          return { data: null, error: null };
        },
        then(resolve: any) {
          if (table === "discovery_tasks" && updatePayload) {
            Object.assign(taskState, updatePayload);
            resolve({ data: [{ ...taskState }], error: null });
            return;
          }
          if (table === "discovery_tasks") {
            if (filters.status === "running") {
              resolve({ data: taskState.status === "running" ? [{ ...taskState }] : [], error: null });
              return;
            }
            resolve({ data: [{ ...taskState }], error: null });
            return;
          }
          if (table === "discovery_plans") {
            resolve({ data: [{ ...planState }], error: null });
            return;
          }
          if (table === "discovery_area_stats") {
            resolve({ data: [], error: null });
            return;
          }
          resolve({ data: [], error: null });
        },
      };
      return chain;
    },
    async rpc() {
      return { data: null, error: null };
    },
  };

  desktopDeps.db = mockDb;
  desktopDeps.publishDiscoveryLiveEvent = () => {};
  desktopDeps.getAreasForCity = () => ["Manhattan", "SoHo"];
  desktopDeps.claimAreaForCity = async () => "Manhattan";
  desktopDeps.recordAreaOutcome = async () => {};
  desktopDeps.getKnownPlaceIdsForTask = async () => [];
  desktopDeps.completePlanIfDrained = async () => {};
  desktopDeps.recordTaskOutcome = async () => {};
  desktopDeps.processCandidate = async ({ lead }: any) => {
    activeEnrich++;
    maxConcurrentEnrich = Math.max(maxConcurrentEnrich, activeEnrich);
    await new Promise((r) => setTimeout(r, 50));
    deliveredNames.push(lead.name);
    planState.delivered_count += 1;
    activeEnrich--;
    return { outcome: "accepted" };
  };

  try {
    const app = express();
    app.use(express.json());
    app.use("/v1/desktop", desktopRouter);

    await withServer(app, async (baseUrl) => {
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

      // 1. Claim should return full remaining city budget (120), NOT capped at 14
      const claimRes = await fetch(`${baseUrl}/v1/desktop/tasks/claim`, {
        method: "POST",
        headers,
        body: JSON.stringify({ workerId: "w-1", maxScouts: 2 }),
      });
      assert.equal(claimRes.status, 200);
      const claimBody: any = await claimRes.json();
      assert.equal(claimBody.task.candidateBudget, 120);
      const leaseToken = claimBody.task.leaseToken;

      const makeCand = (n: number) => ({
        name: `Coffee Shop ${n}`,
        address: `${n} Broadway, New York, NY`,
        phone: `+1212555${1000 + n}`,
        email: `hello${n}@coffee${n}.example.com`,
        website: `https://coffee${n}.example.com`,
        instagram: `https://www.instagram.com/coffee${n}/`,
        maps_link: `https://www.google.com/maps/place/Coffee+Shop+${n}/@40.7,-73.9,17z/data=!4m6!3m5!1s0x1:0x${n}`,
        rating: 4.6,
        reviews: 80,
        category: "Coffee shop",
      });

      // 2. Fire 2 distinct batches concurrently PLUS an overlapping duplicate retry of batch-1
      const [res1, res1Dup, res2] = await Promise.all([
        fetch(`${baseUrl}/v1/desktop/tasks/${taskState.id}/ingest`, {
          method: "POST",
          headers,
          body: JSON.stringify({ leaseToken, batchId: "batch-1", candidates: [makeCand(1), makeCand(2)] }),
        }),
        fetch(`${baseUrl}/v1/desktop/tasks/${taskState.id}/ingest`, {
          method: "POST",
          headers,
          body: JSON.stringify({ leaseToken, batchId: "batch-1", candidates: [makeCand(1), makeCand(2)] }),
        }),
        fetch(`${baseUrl}/v1/desktop/tasks/${taskState.id}/ingest`, {
          method: "POST",
          headers,
          body: JSON.stringify({ leaseToken, batchId: "batch-2", candidates: [makeCand(3), makeCand(4)] }),
        }),
      ]);

      assert.equal(res1.status, 200);
      assert.equal(res1Dup.status, 200);
      assert.equal(res2.status, 200);

      const b1: any = await res1.json();
      const b1Dup: any = await res1Dup.json();
      const b2: any = await res2.json();

      assert.deepEqual(b1Dup, b1, "overlapping duplicate batchId must coalesce cleanly");
      assert.equal(b1.accepted, 2);
      assert.equal(b2.accepted, 2);
      assert.equal(deliveredNames.length, 4, "4 unique leads delivered (duplicate retry did not double-deliver)");
      assert.ok(maxConcurrentEnrich >= 2, `expected concurrent enrichment across batches, got ${maxConcurrentEnrich}`);
      assert.equal(taskState.discovered_count, 4, "concurrent /ingest must not lose discovered_count");
      assert.equal(taskState.accepted_count, 4, "concurrent /ingest must not lose accepted_count");
      assert.ok(taskState.task_summary.processed_batches["batch-1"], "batch-1 preserved in processed_batches");
      assert.ok(taskState.task_summary.processed_batches["batch-2"], "batch-2 preserved in processed_batches");

      // 3. Complete area (hasMoreAreas = true -> rotates to SoHo) must NOT double-count ingested counts
      const compRes = await fetch(`${baseUrl}/v1/desktop/tasks/${taskState.id}/complete`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          leaseToken,
          status: "completed",
          discovered: 4,
          accepted: 4,
          rejected: 0,
          duplicates: 0,
          exhausted: true,
          completionReason: "exhausted",
        }),
      });
      assert.equal(compRes.status, 200);
      assert.equal(taskState.discovered_count, 4, "/complete must not double-count discovered_count");
      assert.equal(taskState.accepted_count, 4, "/complete must not double-count accepted_count");
      assert.equal(taskState.status, "queued");
    });
  } finally {
    Object.assign(desktopDeps, origDeps);
  }
});
