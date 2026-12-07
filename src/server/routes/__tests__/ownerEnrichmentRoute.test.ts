import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import { intelligenceRouter, ownerDeps, resetIntelligenceRateLimiters } from "../intelligence.js";
import { env } from "../../../config/env.js";
import { supabaseAdmin } from "../../../lib/supabaseAdmin.js";
import { QUEUES } from "../../../lib/queue.js";
import { resetAiClient, setAiClient } from "../../../lib/ai.js";

describe("Owner Enrichment Routes (/v1/intelligence/owner)", () => {
  let app: express.Express;
  let server: any;
  let baseUrl: string;

  const userId = "user-owner-test";
  const token = jwt.sign(
    { sub: userId, email: "owner-tester@example.com" },
    env.SUPABASE_JWT_SECRET,
    { algorithm: "HS256" },
  );

  let dbLeads: any[] = [];
  let dbBusinesses: any[] = [];
  let queuedJobs: Array<{ queue: string; data: any; opts: any }> = [];

  const originalFrom = supabaseAdmin.from;
  const originalGetBoss = ownerDeps.getBoss;

  before(async () => {
    (supabaseAdmin as any).from = (table: string) => {
      if (table === "profiles") {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: { subscription_plan: "pro", settings: { focusArea: "Programming & Tech" } },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "team_members") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table === "leads") {
        const makeQuery = (filters: Record<string, any> = {}, inIds: any[] | null = null) => ({
          eq(col: string, val: any) {
            return makeQuery({ ...filters, [col]: val }, inIds);
          },
          in(col: string, vals: any[]) {
            return makeQuery(filters, vals);
          },
          maybeSingle: async () => {
            const match = dbLeads.find((l) =>
              Object.entries(filters).every(([k, v]) => l[k] === v),
            );
            return { data: match ?? null, error: null };
          },
          then(resolve: any) {
            let rows = dbLeads.filter((l) =>
              Object.entries(filters).every(([k, v]) => l[k] === v),
            );
            if (inIds) rows = rows.filter((l) => inIds.includes(l.id));
            return resolve({ data: rows, error: null });
          },
        });
        return {
          select: () => makeQuery(),
          update: (patch: Record<string, any>) => ({
            eq(col1: string, val1: any) {
              return {
                eq(col2: string, val2: any) {
                  for (const l of dbLeads) {
                    if (l[col1] === val1 && l[col2] === val2) {
                      Object.assign(l, patch);
                    }
                  }
                  return Promise.resolve({ error: null });
                },
              };
            },
          }),
        };
      }
      if (table === "businesses") {
        const makeBizQuery = (filters: Record<string, any> = {}, inIds: any[] | null = null) => ({
          eq(col: string, val: any) {
            return makeBizQuery({ ...filters, [col]: val }, inIds);
          },
          in(_col: string, vals: any[]) {
            return makeBizQuery(filters, vals);
          },
          maybeSingle: async () => {
            const match = dbBusinesses.find((b) =>
              Object.entries(filters).every(([k, v]) => b[k] === v),
            );
            return { data: match ?? null, error: null };
          },
          then(resolve: any) {
            let rows = dbBusinesses;
            if (inIds) rows = rows.filter((b) => inIds.includes(b.id));
            return resolve({ data: rows, error: null });
          },
        });
        return {
          select: () => makeBizQuery(),
          update: (patch: Record<string, any>) => ({
            eq(col: string, val: any) {
              for (const b of dbBusinesses) {
                if (b[col] === val) Object.assign(b, patch);
              }
              return Promise.resolve({ error: null });
            },
          }),
        };
      }
      return originalFrom.call(supabaseAdmin, table);
    };

    ownerDeps.getBoss = (async () => ({
      send: async (queue: string, data: any, opts: any) => {
        queuedJobs.push({ queue, data, opts });
        return `job-${queuedJobs.length}`;
      },
    })) as any;

    app = express();
    app.use(express.json());
    app.use("/v1/intelligence", intelligenceRouter);

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const port = (server.address() as any).port;
        baseUrl = `http://127.0.0.1:${port}/v1/intelligence`;
        resolve();
      });
    });
  });

  after(async () => {
    (supabaseAdmin as any).from = originalFrom;
    ownerDeps.getBoss = originalGetBoss;
    if (server) server.close();
  });

  beforeEach(() => {
    resetIntelligenceRateLimiters();
    queuedJobs = [];
    dbBusinesses = [
      {
        id: "biz-cached",
        owner_profile: {
          status: "found",
          name: "Clara Oswald",
          firstName: "Clara",
          lastName: "Oswald",
          role: "Founder",
          email: "clara@florist.com",
          emailStatus: "verified",
          phone: null,
          instagram: "clara_florals",
          linkedin: null,
          source: "website_about",
          sources: ["website_about"],
          confidence: 90,
          evidence: [],
          candidates: [],
          enrichedAt: new Date().toISOString(),
        },
        owner_enriched_at: new Date().toISOString(),
      },
      {
        id: "biz-uncached",
        owner_profile: null,
        owner_enriched_at: null,
      },
    ];
    dbLeads = [
      {
        id: 101,
        user_id: userId,
        business_id: "biz-cached",
        owner_profile: null,
        owner_enriched_at: null,
      },
      {
        id: 102,
        user_id: userId,
        business_id: "biz-uncached",
        owner_profile: null,
        owner_enriched_at: null,
      },
    ];
  });

  test("POST /owner/:leadId returns cached owner immediately and syncs to lead", async () => {
    const res = await fetch(`${baseUrl}/owner/101`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.status, "completed");
    assert.equal(body.cached, true);
    assert.equal(body.ownerProfile.name, "Clara Oswald");
    assert.equal(dbLeads[0].owner_profile.name, "Clara Oswald");
    assert.equal(queuedJobs.length, 0);
  });

  test("POST /owner/:leadId queues pg-boss job on cache miss or forceRefresh", async () => {
    const resMiss = await fetch(`${baseUrl}/owner/102`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(resMiss.status, 202);
    const bodyMiss = (await resMiss.json()) as any;
    assert.equal(bodyMiss.status, "queued");
    assert.equal(queuedJobs[0].queue, QUEUES.ownerEnrich);
    assert.equal(queuedJobs[0].data.leadId, 102);

    const resRefresh = await fetch(`${baseUrl}/owner/101`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ refresh: true }),
    });
    assert.equal(resRefresh.status, 202);
    assert.equal(queuedJobs.length, 2);
    assert.equal(queuedJobs[1].data.forceRefresh, true);
  });

  test("POST /owner/batch syncs cached leads and queues uncached ones", async () => {
    const res = await fetch(`${baseUrl}/owner/batch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ leadIds: [101, 102] }),
    });
    assert.equal(res.status, 202);
    const body = (await res.json()) as any;
    assert.equal(body.cachedCount, 1);
    assert.equal(body.queuedCount, 1);
    assert.equal(queuedJobs.length, 1);
    assert.equal(queuedJobs[0].data.leadId, 102);
  });

  test("GET /owner/:leadId returns stored ownerProfile", async () => {
    dbLeads[0].owner_profile = dbBusinesses[0].owner_profile;
    const res = await fetch(`${baseUrl}/owner/101`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.ownerProfile.name, "Clara Oswald");
  });

  test("cacheOnly=true returns needs_desktop inputs with zero Railway pg-boss jobs, and POST /owner/save-batch persists results", async () => {
    dbLeads[1].business_name = "Nook Kitchen Arcadia";
    dbLeads[1].website = "https://nookkitchen.com";

    const resBatch = await fetch(`${baseUrl}/owner/batch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ leadIds: [101, 102], cacheOnly: true }),
    });
    assert.equal(resBatch.status, 200);
    const batchBody = (await resBatch.json()) as any;
    assert.equal(batchBody.cachedCount, 1);
    assert.equal(batchBody.queuedCount, 0);
    assert.equal(queuedJobs.length, 0);
    const needDesk = batchBody.results.find((r: any) => r.leadId === 102);
    assert.equal(needDesk.status, "needs_desktop");
    assert.equal(needDesk.input.business_name, "Nook Kitchen Arcadia");

    const resSave = await fetch(`${baseUrl}/owner/save-batch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        results: [
          {
            leadId: 102,
            ownerProfile: {
              status: "found",
              name: "Frank Vairo",
              firstName: "Frank",
              lastName: "Vairo",
              role: "Owner / Founder",
              email: "frank@nookkitchen.com",
              emailStatus: "verified",
              confidence: 91,
              source: "google_news",
              sources: ["google_news"],
              evidence: ["google_news: 'Meet Frank Vairo of'"],
              candidates: [],
            },
          },
        ],
      }),
    });
    assert.equal(resSave.status, 200);
    const saveBody = (await resSave.json()) as any;
    assert.equal(saveBody.savedCount, 1);
    assert.equal(dbLeads[1].owner_profile.name, "Frank Vairo");
    assert.equal(dbBusinesses[1].owner_profile.name, "Frank Vairo");
  });

  test("POST /owner/synthesize-batch extracts owner from desktop-collected snippets without web scraping", async () => {
    const prevKey = env.OPENROUTER_API_KEY;
    env.OPENROUTER_API_KEY = "test-openrouter-key";
    setAiClient({
      chat: {
        completions: {
          create: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    name: "Marcus Bell",
                    role: "Founder & CEO",
                    email: "marcus@bellstudio.com",
                    confidence: 88,
                    evidence: "Bell Studio story page",
                  }),
                },
                finish_reason: "stop",
              },
            ],
          }),
        },
      },
    } as any);

    try {
      const res = await fetch(`${baseUrl}/owner/synthesize-batch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [
            {
              leadId: 102,
              businessName: "Bell Studio",
              location: "Austin, TX",
              website: "https://bellstudio.com",
              snippets: ["[website_about https://bellstudio.com/about] Bell Studio was started by Marcus Bell in 2019."],
            },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as any;
      assert.equal(body.results.length, 1);
      assert.equal(body.results[0].leadId, 102);
      assert.equal(body.results[0].ownerProfile.status, "found");
      assert.equal(body.results[0].ownerProfile.name, "Marcus Bell");
      assert.equal(body.results[0].ownerProfile.source, "ai_extractor");
    } finally {
      resetAiClient();
      env.OPENROUTER_API_KEY = prevKey;
    }
  });
});
