/**
 * Cost Optimization Phase A — Comprehensive Regression Test Suite (A1–A4)
 *
 * Verifies all 9 required behaviors:
 *  1. Successful inline enrichment does not get duplicated.
 *  2. Failed or timed-out inline enrichment still receives background recovery.
 *  3. Rejected candidates do not trigger unnecessary downstream scoring.
 *  4. Delivered candidates still receive required baseline scoring and audits.
 *  5. Instant Pool retains access to baseline scores for businesses not delivered to the current user.
 *  6. No-new-Instagram-data skips redundant scoring only when baseline scores are fresh & unchanged.
 *  7. Newly acquired Instagram data triggers the necessary scoring.
 *  8. Blocked Instagram remains `unknown`, not absent (`missing`).
 *  9. Existing valid Instagram URLs are never overwritten by failed/blocked enrichment.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EnvSchema } from "../../config/env.js";
import {
  claimOrCreateProcessingTask,
  enqueueBusinessProcessing,
  ensureEnriched,
  handleBusinessProcessingJob,
  reconcilePostDeliveryBusinessProcessing,
  runScoreBusinessWithDeps,
  type PostDeliveryReconcileCursorState,
} from "../businessProcessingJob.js";
import { enqueueOpportunityAuditForBusiness } from "../opportunityAuditJob.js";
import {
  AUDIT_SCHEDULE_RETRY_MARKER,
  QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX,
  SCORE_RECHECK_REQUESTED_MARKER,
  SKIPPED_NO_PROFILE_AUDIT_STATUS,
} from "../../lib/businessTaskRecovery.js";
import {
  InstagramScrapeCircuitBreaker,
  hasUsableInstagramProfileYield,
} from "../../lib/instagramScrapeCircuitBreaker.js";
import { loadFreshBaselineScoresForBusiness } from "../../scoring/storeOpportunityScores.js";
import { PROFESSION_SLUGS } from "../../scoring/professionWeights.js";
import { processDiscoveredCandidate } from "../../discovery/candidatePipeline.js";
import { buildEvidenceBundle } from "../../opportunityIntelligence/evidenceCollector.js";
import { resolveInstagramToPersist } from "../../lib/instagram.js";
import type { EngineLead } from "../../scraperBridge/pythonBridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const jobSrc = readFileSync(path.join(__dirname, "../businessProcessingJob.ts"), "utf8");
const planSrc = readFileSync(path.join(__dirname, "../discoveryPlanJob.ts"), "utf8");
const pipelineSrc = readFileSync(path.join(__dirname, "../../discovery/candidatePipeline.ts"), "utf8");
const workersSrc = readFileSync(path.join(__dirname, "../../workers/index.ts"), "utf8");

// ── Minimal In-Memory Supabase Mock for Processing Tasks & Businesses ─────────

interface TaskRow {
  id: string;
  business_id: string;
  kind: "enrich" | "score";
  status: "queued" | "running" | "completed" | "failed";
  attempts: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  last_heartbeat_at: string | null;
  error: string | null;
}

function createInMemoryDb(initial: {
  tasks?: TaskRow[];
  businesses?: Record<string, any>;
  scores?: Record<string, any[]>;
  health?: Record<string, any>;
  leads?: any[];
}) {
  const tasks: TaskRow[] = [...(initial.tasks ?? [])];
  const businesses: Record<string, any> = { ...(initial.businesses ?? {}) };
  const scores: Record<string, any[]> = { ...(initial.scores ?? {}) };
  const health: Record<string, any> = { ...(initial.health ?? {}) };
  const leads: any[] = [...(initial.leads ?? [])];
  let idCounter = 1;
  const businessUpdates: Array<{ businessId: string; patch: any }> = [];
  const leadUpdates: Array<{ businessId: string; patch: any }> = [];
  let taskSelectCount = 0;

  const db = {
    tasks,
    businesses,
    scores,
    health,
    leads,
    businessUpdates,
    leadUpdates,
    getTaskSelectCount: () => taskSelectCount,
    resetTaskSelectCount: () => {
      taskSelectCount = 0;
    },
    from(table: string) {
      if (table === "business_processing_tasks") {
        return {
          select(_cols?: string) {
            taskSelectCount += 1;
            const filters: Array<(t: TaskRow) => boolean> = [];
            let orderBy: { col: keyof TaskRow; ascending: boolean } | null = null;
            let limitCount: number | null = null;
            const apply = () => {
              let rows = tasks.filter((t) => filters.every((f) => f(t)));
              if (orderBy) {
                const { col, ascending } = orderBy;
                rows = [...rows].sort((a, b) => {
                  const av = String(a[col] ?? "");
                  const bv = String(b[col] ?? "");
                  return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
                });
              }
              if (limitCount != null) rows = rows.slice(0, limitCount);
              return rows.map((r) => ({ ...r }));
            };
            const q: any = {
              eq(col: keyof TaskRow, val: any) {
                filters.push((t) => t[col] === val);
                return q;
              },
              in(col: keyof TaskRow, vals: any[]) {
                filters.push((t) => vals.includes(t[col]));
                return q;
              },
              is(col: keyof TaskRow, val: any) {
                filters.push((t) => t[col] === val);
                return q;
              },
              lt(col: keyof TaskRow, val: string) {
                filters.push((t) => t[col] != null && String(t[col]) < val);
                return q;
              },
              order(col: keyof TaskRow, opts?: { ascending?: boolean }) {
                orderBy = { col, ascending: opts?.ascending !== false };
                return q;
              },
              limit(n: number) {
                limitCount = n;
                return q;
              },
              async single() {
                const found = apply()[0] ?? null;
                if (!found) return { data: null, error: { code: "PGRST116", message: "not found" } };
                return { data: found, error: null };
              },
              async maybeSingle() {
                const found = apply()[0] ?? null;
                return { data: found, error: null };
              },
              then(resolve: any, reject?: any) {
                return Promise.resolve({ data: apply(), error: null }).then(resolve, reject);
              },
            };
            return q;
          },
          insert(payload: { business_id: string; kind: "enrich" | "score" }) {
            return {
              select() {
                return {
                  async maybeSingle() {
                    const dup = tasks.find(
                      (t) => t.business_id === payload.business_id && t.kind === payload.kind,
                    );
                    if (dup) {
                      return { data: null, error: { code: "23505", message: "duplicate key" } };
                    }
                    const row: TaskRow = {
                      id: `task-${idCounter++}`,
                      business_id: payload.business_id,
                      kind: payload.kind,
                      status: "queued",
                      attempts: 0,
                      created_at: new Date().toISOString(),
                      started_at: null,
                      completed_at: null,
                      last_heartbeat_at: null,
                      error: null,
                    };
                    tasks.push(row);
                    return { data: { id: row.id }, error: null };
                  },
                };
              },
            };
          },
          update(patch: Partial<TaskRow>) {
            const filters: Array<(t: TaskRow) => boolean> = [];
            const q: any = {
              eq(col: keyof TaskRow, val: any) {
                filters.push((t) => t[col] === val);
                return q;
              },
              in(col: keyof TaskRow, vals: any[]) {
                filters.push((t) => vals.includes(t[col]));
                return q;
              },
              is(col: keyof TaskRow, val: any) {
                filters.push((t) => t[col] === val);
                return q;
              },
              select() {
                return {
                  async maybeSingle() {
                    const found = tasks.find((t) => filters.every((f) => f(t)));
                    if (!found) return { data: null, error: null };
                    Object.assign(found, patch);
                    return { data: { ...found }, error: null };
                  },
                };
              },
              then(resolve: any, reject?: any) {
                try {
                  for (const t of tasks) {
                    if (filters.every((f) => f(t))) Object.assign(t, patch);
                  }
                  return Promise.resolve({ data: null, error: null }).then(resolve, reject);
                } catch (err) {
                  return Promise.reject(err).then(resolve, reject);
                }
              },
            };
            return q;
          },
        };
      }

      if (table === "businesses") {
        return {
          select(_cols?: string) {
            let bizId: string | null = null;
            const q: any = {
              eq(_col: string, val: string) {
                bizId = val;
                return q;
              },
              async single() {
                const row = bizId ? businesses[bizId] : null;
                if (!row) return { data: null, error: { code: "PGRST116", message: "not found" } };
                return { data: { ...row }, error: null };
              },
              async maybeSingle() {
                const row = bizId ? businesses[bizId] : null;
                return { data: row ? { ...row } : null, error: null };
              },
            };
            return q;
          },
          update(patch: any) {
            return {
              async eq(_col: string, bizId: string) {
                businessUpdates.push({ businessId: bizId, patch });
                if (businesses[bizId]) {
                  Object.assign(businesses[bizId], patch);
                }
                return { data: null, error: null };
              },
            };
          },
        };
      }

      if (table === "business_opportunity_scores") {
        return {
          select(_cols?: string) {
            return {
              async eq(_col: string, bizId: string) {
                return { data: scores[bizId] ?? [], error: null };
              },
            };
          },
        };
      }

      if (table === "business_health_scores") {
        return {
          select(_cols?: string) {
            return {
              eq(_col: string, bizId: string) {
                return {
                  async maybeSingle() {
                    return { data: health[bizId] ?? null, error: null };
                  },
                };
              },
            };
          },
        };
      }

      if (table === "leads") {
        return {
          select(_cols?: string) {
            const filters: Array<(l: any) => boolean> = [];
            let orderBy: { col: string; ascending: boolean } | null = null;
            let limitCount: number | null = null;
            const apply = () => {
              let rows = leads.filter((l) => filters.every((f) => f(l)));
              if (orderBy) {
                const { col, ascending } = orderBy;
                rows = [...rows].sort((a, b) => {
                  const av = a[col];
                  const bv = b[col];
                  if (typeof av === "number" && typeof bv === "number") {
                    return ascending ? av - bv : bv - av;
                  }
                  return ascending
                    ? String(av ?? "").localeCompare(String(bv ?? ""))
                    : String(bv ?? "").localeCompare(String(av ?? ""));
                });
              }
              if (limitCount != null) rows = rows.slice(0, limitCount);
              return rows.map((r) => ({ ...r }));
            };
            const q: any = {
              eq(col: string, val: any) {
                filters.push((l) => l[col] === val);
                return q;
              },
              is(col: string, val: any) {
                filters.push((l) => (val === null ? l[col] == null : l[col] === val));
                return q;
              },
              gt(col: string, val: number) {
                filters.push((l) => Number(l[col]) > val);
                return q;
              },
              not(col: string, op: string, val: any) {
                if (op === "is" && val === null) {
                  filters.push((l) => l[col] != null);
                }
                return q;
              },
              gte(col: string, val: string) {
                filters.push((l) => l[col] != null && String(l[col]) >= val);
                return q;
              },
              lte(col: string, val: string) {
                filters.push((l) => l[col] != null && String(l[col]) <= val);
                return q;
              },
              or(expr: string) {
                // Supports simple `a.is.null,b.is.null` and compound `and(a.is.null,b.not.is.null),c.is.null`
                const topBranches: string[] = [];
                let depth = 0;
                let buf = "";
                for (const ch of expr) {
                  if (ch === "(") depth++;
                  else if (ch === ")") depth--;
                  if (ch === "," && depth === 0) {
                    topBranches.push(buf.trim());
                    buf = "";
                  } else {
                    buf += ch;
                  }
                }
                if (buf.trim()) topBranches.push(buf.trim());

                const evalAtom = (l: any, atom: string): boolean => {
                  const notNullMatch = atom.match(/^([a-z0-9_]+)\.not\.is\.null$/i);
                  if (notNullMatch) return l[notNullMatch[1]] != null;
                  const isNullMatch = atom.match(/^([a-z0-9_]+)\.is\.null$/i);
                  if (isNullMatch) return l[isNullMatch[1]] == null;
                  return false;
                };

                filters.push((l) =>
                  topBranches.some((branch) => {
                    const andMatch = branch.match(/^and\((.+)\)$/i);
                    if (andMatch) {
                      return andMatch[1].split(",").every((atom) => evalAtom(l, atom.trim()));
                    }
                    return evalAtom(l, branch);
                  }),
                );
                return q;
              },
              order(col: string, opts?: { ascending?: boolean }) {
                orderBy = { col, ascending: opts?.ascending !== false };
                return q;
              },
              limit(n: number) {
                limitCount = n;
                return q;
              },
              async maybeSingle() {
                const found = apply()[0] ?? null;
                return { data: found, error: null };
              },
              then(resolve: any, reject?: any) {
                return Promise.resolve({ data: apply(), error: null }).then(resolve, reject);
              },
            };
            return q;
          },
          update(patch: any) {
            let bizId: string | null = null;
            let inIds: any[] | null = null;
            let nullCol: string | null = null;
            const q: any = {
              eq(col: string, val: any) {
                if (col === "business_id") bizId = val;
                return q;
              },
              in(col: string, vals: any[]) {
                if (col === "id") inIds = vals;
                return q;
              },
              is(col: string, _val: any) {
                nullCol = col;
                return q;
              },
              then(resolve: any, reject?: any) {
                leadUpdates.push({ businessId: bizId ?? "", patch });
                for (const l of leads) {
                  const bizOk = bizId == null || l.business_id === bizId;
                  const idOk = inIds == null || inIds.includes(l.id);
                  const nullOk = !nullCol || l[nullCol] == null;
                  if (bizOk && idOk && nullOk) {
                    Object.assign(l, patch);
                  }
                }
                return Promise.resolve({ data: null, error: null }).then(resolve, reject);
              },
            };
            return q;
          },
        };
      }

      if (table === "user_service_profiles" || table === "profiles") {
        return {
          select(_cols?: string) {
            const q: any = {
              eq() {
                return q;
              },
              async maybeSingle() {
                return { data: null, error: null };
              },
            };
            return q;
          },
        };
      }

      throw new Error(`Unexpected table in test mock: ${table}`);
    },
  };

  return db;
}

function buildCompleteFreshScores(businessId: string, computedAtIso: string) {
  return PROFESSION_SLUGS.map((slug, idx) => ({
    business_id: businessId,
    profession_slug: slug,
    opportunity_score: 50 + idx,
    score_breakdown: { website: 20 },
    explanation_summary: `Baseline summary for ${slug}`,
    explanation_reasons: [`Reason for ${slug}`],
    computed_at: computedAtIso,
  }));
}

function makeCandidateLead(overrides: Partial<EngineLead> = {}): EngineLead {
  return {
    name: "Acme Coffee Roasters",
    address: "123 Main St, Chicago, IL 60601",
    city: "Chicago",
    country: "US",
    country_code: "US",
    query: "coffee shop Chicago",
    niche: "Coffee Shop",
    region: "North America",
    phone: "+1 312-555-0199",
    email: "",
    website: "https://acmeroasters.com",
    instagram: "",
    facebook: "",
    linkedin: "",
    contact_form: "",
    maps_link: "https://www.google.com/maps/place/Acme/@41.8,-87.6,17z/data=!3m1!4b1!4m6!3m5!1s0x880e2ca55810a493:0x4700ddf60fcbfad6",
    rating: 4.7,
    reviews: 145,
    category: "Coffee shop",
    price_range: "$$",
    has_photos: true,
    has_popular_times: true,
    owner_responds_to_reviews: true,
    is_google_verified: true,
    multi_location: false,
    closed: false,
    ig_followers: null,
    ig_bio: "",
    ig_activity: "",
    ig_last_post_days: null,
    ig_legitimacy: 0,
    tech_stack: {},
    score: 0,
    quality: "",
    tier: "",
    action: "",
    fingerprints: ["place:ChIJtest12345"],
    is_disqualified: false,
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("Cost Optimization Phase A — A1: Fix Duplicate Enrichment", () => {
  it("1a. Successful inline ensureEnriched() marks task completed and prevents duplicate business.enrich enqueue", async () => {
    const db = createInMemoryDb({
      businesses: {
        "biz-1": { id: "biz-1", email: null, phone: "+1 312-555-0199", website: "https://acmeroasters.com", instagram: null },
      },
    });
    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return "job-1";
      },
    };
    let inlineRuns = 0;

    const result = await ensureEnriched("biz-1", {
      requiredChannels: ["email"],
      deferScoreEnqueue: true,
      deps: {
        db,
        getBoss: async () => mockBoss as any,
        enrichBusiness: async (_bizId, _sig, opts) => {
          inlineRuns += 1;
          assert.equal(opts?.deferScoreEnqueue, true);
          db.businesses["biz-1"].email = "hello@acmeroasters.com";
        },
      },
    });

    assert.equal(inlineRuns, 1);
    assert.equal(result.status, "completed");
    assert.equal(result.enrichmentCompleted, true);
    assert.equal(result.ranInline, true);
    assert.equal(result.recoveryEnqueued, false);
    assert.equal(db.tasks.length, 1);
    assert.equal(db.tasks[0].status, "completed");
    assert.equal(sentJobs.length, 0, "Successful inline enrichment must send 0 pg-boss jobs");

    // Even if enqueueBusinessProcessing('enrich', { reopenCompleted: false }) is called afterwards,
    // it must NOT reopen the completed task or send a duplicate job!
    const followUpOutcome = await enqueueBusinessProcessing("biz-1", "enrich", {
      db,
      getBoss: async () => mockBoss as any,
      reopenCompleted: false,
    });
    assert.equal(followUpOutcome, "already_completed");
    assert.equal(db.tasks[0].status, "completed", "Completed task must remain completed");
    assert.equal(sentJobs.length, 0, "No duplicate business.enrich job may be sent");

    // Explicit refresh (default reopenCompleted: true) MUST still work!
    const refreshOutcome = await enqueueBusinessProcessing("biz-1", "enrich", {
      db,
      getBoss: async () => mockBoss as any,
      reopenCompleted: true,
    });
    assert.equal(refreshOutcome, "enqueued");
    assert.equal(db.tasks[0].status, "queued");
    assert.equal(sentJobs.length, 1);
    assert.equal(sentJobs[0].queue, "business.enrich");
  });

  it("1b. Desktop candidatePipeline does not enqueue business.enrich when inline ensureEnriched completes", async () => {
    const db = createInMemoryDb({
      businesses: {
        "biz-desk-1": {
          id: "biz-desk-1",
          email: "hello@acmeroasters.com",
          phone: "+1 312-555-0199",
          instagram: "https://www.instagram.com/acmeroasters/",
          website: "https://acmeroasters.com",
        },
      },
    });
    const enqueued: Array<{ businessId: string; kind: string }> = [];
    let ensureCalls = 0;

    const outcome = await processDiscoveredCandidate(
      {
        lead: makeCandidateLead(),
        planId: "plan-1",
        effectiveScoutId: 1,
        requestedChannels: ["email"],
        userId: "user-1",
        region: "North America",
        scrapeJobId: "scrape-1",
      },
      {
        db,
        upsertBusinessFromEngineLead: async () => "biz-desk-1",
        ensureEnriched: async (_bizId, opts) => {
          ensureCalls += 1;
          assert.equal(opts?.deferScoreEnqueue, true);
          return { status: "completed", enrichmentCompleted: true, ranInline: true, recoveryEnqueued: false };
        },
        enqueueBusinessProcessing: async (businessId, kind) => {
          enqueued.push({ businessId, kind });
          return "enqueued";
        },
        deliverLead: async () => ({ businessId: "biz-desk-1", wasNewForUser: true }),
        publishDiscoveryLiveEvent: () => {},
      },
    );

    assert.equal(outcome.outcome, "accepted");
    assert.equal(ensureCalls, 1);
    assert.deepEqual(
      enqueued,
      [{ businessId: "biz-desk-1", kind: "score" }],
      "Delivered candidate after completed inline enrichment must enqueue 0 business.enrich jobs and exactly 1 business.score job",
    );
  });

  it("1c. Cloud Live discoveryPlanJob guards background enrich behind !inlineEnrichmentCompleted and reopenCompleted: false", () => {
    assert.match(planSrc, /deferScoreEnqueue:\s*true/);
    assert.match(planSrc, /if\s*\(!inlineEnrichmentCompleted\s*&&\s*!inlineEnrichmentRecoveryQueued\)/);
    assert.match(planSrc, /enqueueBusinessProcessing\(businessId,\s*"enrich",\s*\{\s*reopenCompleted:\s*false\s*\}\)/);
    assert.match(planSrc, /enqueueBusinessProcessing\(businessId,\s*"score"\)/);
  });

  it("2a. Timed-out inline ensureEnriched() resets task to queued and dispatches async business.enrich recovery", async () => {
    const db = createInMemoryDb({
      businesses: {
        "biz-timeout": { id: "biz-timeout", email: null, website: "https://slow.example.com" },
      },
    });
    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return "job-recovery";
      },
    };

    const result = await ensureEnriched("biz-timeout", {
      requiredChannels: ["email"],
      deferScoreEnqueue: true,
      deps: {
        db,
        getBoss: async () => mockBoss as any,
        selfClaimTimeoutMs: 25,
        enrichBusiness: async (_bizId, signal) => {
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        },
      },
    });

    assert.equal(result.status, "timed_out");
    assert.equal(result.enrichmentCompleted, false);
    assert.equal(result.ranInline, false);
    assert.equal(result.recoveryEnqueued, true);
    assert.equal(db.tasks[0].status, "queued", "Timed-out task must return to queued");
    assert.match(db.tasks[0].error ?? "", /timed out/);
    assert.equal(sentJobs.length, 1, "Async recovery wake-up MUST be dispatched to pg-boss");
    assert.equal(sentJobs[0].queue, "business.enrich");
  });

  it("2b. Failed inline ensureEnriched() resets task to queued, dispatches async recovery, and rethrows error", async () => {
    const db = createInMemoryDb({
      businesses: {
        "biz-err": { id: "biz-err", email: null, website: "https://broken.example.com" },
      },
    });
    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return "job-recovery-err";
      },
    };

    await assert.rejects(
      () =>
        ensureEnriched("biz-err", {
          requiredChannels: ["email"],
          deps: {
            db,
            getBoss: async () => mockBoss as any,
            enrichBusiness: async () => {
              throw new Error("Transient Python subprocess crash");
            },
          },
        }),
      /Transient Python subprocess crash/,
    );

    assert.equal(db.tasks[0].status, "queued");
    assert.equal(sentJobs.length, 1, "Failed inline enrichment must still schedule async recovery");
    assert.equal(sentJobs[0].queue, "business.enrich");
  });
});

describe("Cost Optimization Phase A — A2: Stop Scoring Rejected Candidates & Preserve Global Pool", () => {
  it("3. Rejected candidate failing post-enrichment channel gate triggers 0 business.enrich and 0 business.score jobs", async () => {
    const db = createInMemoryDb({
      businesses: {
        "biz-rej": {
          id: "biz-rej",
          email: null, // enrichment found no email!
          phone: "+1 312-555-0199",
          instagram: null,
          website: "https://noemail.example.com",
        },
      },
    });
    const enqueued: Array<{ businessId: string; kind: string }> = [];
    let deliverCalled = false;

    const outcome = await processDiscoveredCandidate(
      {
        lead: makeCandidateLead({ email: "" }),
        planId: "plan-rej",
        effectiveScoutId: 1,
        requestedChannels: ["email"],
        userId: "user-1",
        region: "North America",
        scrapeJobId: "scrape-rej",
      },
      {
        db,
        upsertBusinessFromEngineLead: async () => "biz-rej",
        ensureEnriched: async (_bizId, opts) => {
          assert.equal(opts?.deferScoreEnqueue, true, "Inline discovery enrichment MUST defer score enqueue");
          return { status: "completed", enrichmentCompleted: true, ranInline: true, recoveryEnqueued: false };
        },
        enqueueBusinessProcessing: async (businessId, kind) => {
          enqueued.push({ businessId, kind });
          return "enqueued";
        },
        deliverLead: async () => {
          deliverCalled = true;
          return { businessId: "biz-rej", wasNewForUser: true };
        },
        publishDiscoveryLiveEvent: () => {},
      },
    );

    assert.equal(outcome.outcome, "rejected");
    assert.equal(deliverCalled, false);
    assert.deepEqual(enqueued, [], "Rejected candidate must enqueue ZERO business.enrich or business.score jobs");
  });

  it("4. Delivered candidate triggers post-delivery business.score (baseline backfill + Council audit)", async () => {
    const db = createInMemoryDb({
      businesses: {
        "biz-deliv": {
          id: "biz-deliv",
          name: "Delivered Cafe",
          website: "https://delivered.example.com",
          instagram: "https://www.instagram.com/deliveredcafe/",
          signals: {},
          updated_at: "2026-12-21T10:00:00.000Z",
        },
      },
      scores: {
        "biz-deliv": buildCompleteFreshScores("biz-deliv", "2026-12-21T10:00:05.000Z"),
      },
      health: {
        "biz-deliv": {
          business_id: "biz-deliv",
          health_score: 72,
          breakdown: { reviews: 24, website: 28, social: 20 },
          computed_at: "2026-12-21T10:00:05.000Z",
        },
      },
      leads: [
        { id: 101, business_id: "biz-deliv", profession_slug: "programming_tech", opportunity_score: null },
      ],
    });

    let backfillCalled = false;
    let auditEnqueued = false;
    let scoreSubprocessCalled = false;

    const scoreOutcome = await runScoreBusinessWithDeps("biz-deliv", {
      db,
      nowMs: () => Date.parse("2026-12-21T10:01:00.000Z"),
      instagramGateConfig: { enabled: false, failureThreshold: 5, cooldownMs: 60_000 },
      skipPidAdmission: true,
      computeAndStoreOpportunityScores: async () => {
        scoreSubprocessCalled = true;
        throw new Error("Should not run redundant score subprocess");
      },
      computeAndStoreBusinessHealth: async () => {
        throw new Error("Should not run redundant health upsert");
      },
      backfillLeadsBaselineScores: async (_bizId, res) => {
        backfillCalled = true;
        assert.equal(res.profession_scores.programming_tech.score, 50 + PROFESSION_SLUGS.indexOf("programming_tech"));
        return 1;
      },
      enqueueOpportunityAuditForBusiness: async () => {
        auditEnqueued = true;
        return { scheduled: 1, reused: 0 };
      },
      enableOpportunityIntelligence: () => true,
      enableBackgroundAiInsights: () => false,
    });

    assert.equal(scoreSubprocessCalled, false);
    assert.equal(scoreOutcome.baselineScoringSkipped, true);
    assert.equal(backfillCalled, true, "Delivered lead MUST still receive baseline score backfill");
    assert.equal(auditEnqueued, true, "Delivered lead MUST still trigger Opportunity Intelligence audit");
  });

  it("5. Phase B PR 2: deferScoreEnqueue=true defers ScoringWorker and baseline scoring until post-delivery", () => {
    // When deferScoreEnqueue=true, enrichBusiness() passes defer_scoring=true to Python
    // and gates computeAndStoreOpportunityScores + computeAndStoreBusinessHealth +
    // enqueueBusinessProcessing("score") inside `if (!options?.deferScoreEnqueue)`.
    const enrichStart = jobSrc.indexOf("async function enrichBusiness(");
    const scoreStart = jobSrc.indexOf("async function scoreBusiness(");
    const enrichBody = jobSrc.slice(enrichStart, scoreStart);

    const deferScoringIdx = enrichBody.indexOf("defer_scoring: Boolean(options?.deferScoreEnqueue)");
    const deferGuardIdx = enrichBody.indexOf("if (!options?.deferScoreEnqueue)");
    const oppScoreIdx = enrichBody.indexOf("computeAndStoreOpportunityScores(businessId", deferGuardIdx);
    const healthIdx = enrichBody.indexOf("computeAndStoreBusinessHealth(businessId", deferGuardIdx);
    const enqueueScoreIdx = enrichBody.indexOf('enqueueBusinessProcessing(businessId, "score")', deferGuardIdx);

    assert.ok(deferScoringIdx > 0, "enrichBusiness must forward defer_scoring to runEngineEnrich");
    assert.ok(deferGuardIdx > deferScoringIdx, "deferScoreEnqueue guard must wrap scoring");
    assert.ok(oppScoreIdx > deferGuardIdx, "computeAndStoreOpportunityScores must be inside deferScoreEnqueue guard");
    assert.ok(healthIdx > oppScoreIdx, "computeAndStoreBusinessHealth must follow opportunity scoring");
    assert.ok(enqueueScoreIdx > healthIdx, "enqueueBusinessProcessing('score') must be inside the deferScoreEnqueue guard");
  });
});

describe("Cost Optimization Phase A — A3: Skip Redundant Baseline Scoring Safely", () => {
  it("6a. Skips service.py score when IG yielded nothing AND all 12 baseline scores + health are fresh & unmodified", async () => {
    const now = Date.parse("2026-12-21T12:00:00.000Z");
    const db = createInMemoryDb({
      businesses: {
        "biz-fresh": {
          id: "biz-fresh",
          name: "Fresh Cafe",
          website: "https://fresh.example.com",
          instagram: "https://www.instagram.com/freshcafe/",
          signals: {},
          updated_at: "2026-12-21T11:55:00.000Z",
        },
      },
      scores: {
        "biz-fresh": buildCompleteFreshScores("biz-fresh", "2026-12-21T11:55:02.000Z"),
      },
      health: {
        "biz-fresh": {
          business_id: "biz-fresh",
          health_score: 80,
          breakdown: { reviews: 30, website: 30, social: 20 },
          computed_at: "2026-12-21T11:55:02.000Z",
        },
      },
    });

    const check = await loadFreshBaselineScoresForBusiness("biz-fresh", {
      businessUpdatedAt: "2026-12-21T11:55:00.000Z",
      freshnessMs: 6 * 60 * 60 * 1000,
      nowMs: now,
      db: db as any,
    });
    assert.equal(check.fresh, true);
    assert.equal(check.reason, "fresh_and_unchanged");
    assert.equal(Object.keys(check.scoreResult!.profession_scores).length, PROFESSION_SLUGS.length);
    assert.deepEqual(check.scoreResult!.universal_breakdown, { reviews: 30, website: 30, social: 20 });
  });

  it("6b. Does NOT skip scoring when scores are stale, incomplete, missing/stale health, or business was modified after scoring", async () => {
    const now = Date.parse("2026-12-21T12:00:00.000Z");

    // Case 1: Stale scores (> 6h old)
    const dbStale = createInMemoryDb({
      scores: { "b-stale": buildCompleteFreshScores("b-stale", "2026-12-21T01:00:00.000Z") },
      health: { "b-stale": { business_id: "b-stale", health_score: 60, breakdown: {}, computed_at: "2026-12-21T01:00:00.000Z" } },
    });
    const staleRes = await loadFreshBaselineScoresForBusiness("b-stale", {
      businessUpdatedAt: "2026-12-21T00:59:00.000Z",
      freshnessMs: 6 * 60 * 60 * 1000,
      nowMs: now,
      db: dbStale as any,
    });
    assert.equal(staleRes.fresh, false);
    assert.equal(staleRes.reason, "stale_scores");

    // Case 2: Business modified after computed_at
    const dbMod = createInMemoryDb({
      scores: { "b-mod": buildCompleteFreshScores("b-mod", "2026-12-21T11:00:00.000Z") },
      health: { "b-mod": { business_id: "b-mod", health_score: 60, breakdown: {}, computed_at: "2026-12-21T11:00:00.000Z" } },
    });
    const modRes = await loadFreshBaselineScoresForBusiness("b-mod", {
      businessUpdatedAt: "2026-12-21T11:05:00.000Z",
      freshnessMs: 6 * 60 * 60 * 1000,
      nowMs: now,
      db: dbMod as any,
    });
    assert.equal(modRes.fresh, false);
    assert.equal(modRes.reason, "business_modified_after_scoring");

    // Case 3: Incomplete profession slugs (missing 1 slug)
    const dbIncomplete = createInMemoryDb({
      scores: { "b-inc": buildCompleteFreshScores("b-inc", "2026-12-21T11:55:00.000Z").slice(0, PROFESSION_SLUGS.length - 1) },
      health: { "b-inc": { business_id: "b-inc", health_score: 60, breakdown: {}, computed_at: "2026-12-21T11:55:00.000Z" } },
    });
    const incRes = await loadFreshBaselineScoresForBusiness("b-inc", {
      businessUpdatedAt: "2026-12-21T11:54:00.000Z",
      freshnessMs: 6 * 60 * 60 * 1000,
      nowMs: now,
      db: dbIncomplete as any,
    });
    assert.equal(incRes.fresh, false);
    assert.equal(incRes.reason, "missing_or_incomplete_scores");

    // Case 4: Missing business_health_scores row
    const dbNoHealth = createInMemoryDb({
      scores: { "b-nh": buildCompleteFreshScores("b-nh", "2026-12-21T11:55:00.000Z") },
      health: {},
    });
    const nhRes = await loadFreshBaselineScoresForBusiness("b-nh", {
      businessUpdatedAt: "2026-12-21T11:54:00.000Z",
      freshnessMs: 6 * 60 * 60 * 1000,
      nowMs: now,
      db: dbNoHealth as any,
    });
    assert.equal(nhRes.fresh, false);
    assert.equal(nhRes.reason, "missing_business_health");

    // Case 5 (F1): Stale business_health_scores.computed_at even though opportunity scores are fresh
    const dbStaleHealth = createInMemoryDb({
      scores: { "b-sh": buildCompleteFreshScores("b-sh", "2026-12-21T11:55:00.000Z") },
      health: { "b-sh": { business_id: "b-sh", health_score: 65, breakdown: {}, computed_at: "2026-12-21T01:00:00.000Z" } },
    });
    const shRes = await loadFreshBaselineScoresForBusiness("b-sh", {
      businessUpdatedAt: "2026-12-21T11:54:00.000Z",
      freshnessMs: 6 * 60 * 60 * 1000,
      nowMs: now,
      db: dbStaleHealth as any,
    });
    assert.equal(shRes.fresh, false);
    assert.equal(shRes.reason, "stale_business_health");

    // Case 6 (F1): Null business_health_scores.computed_at forces recomputation
    const dbNullHealthTs = createInMemoryDb({
      scores: { "b-nhts": buildCompleteFreshScores("b-nhts", "2026-12-21T11:55:00.000Z") },
      health: { "b-nhts": { business_id: "b-nhts", health_score: 65, breakdown: {}, computed_at: null } },
    });
    const nhtsRes = await loadFreshBaselineScoresForBusiness("b-nhts", {
      businessUpdatedAt: "2026-12-21T11:54:00.000Z",
      freshnessMs: 6 * 60 * 60 * 1000,
      nowMs: now,
      db: dbNullHealthTs as any,
    });
    assert.equal(nhtsRes.fresh, false);
    assert.equal(nhtsRes.reason, "stale_business_health");

    // Case 7 (F1): business_health_scores.computed_at older than businesses.updated_at forces recomputation
    const dbOlderHealth = createInMemoryDb({
      scores: { "b-oh": buildCompleteFreshScores("b-oh", "2026-12-21T11:55:00.000Z") },
      health: { "b-oh": { business_id: "b-oh", health_score: 65, breakdown: {}, computed_at: "2026-12-21T11:40:00.000Z" } },
    });
    const ohRes = await loadFreshBaselineScoresForBusiness("b-oh", {
      businessUpdatedAt: "2026-12-21T11:54:00.000Z",
      freshnessMs: 6 * 60 * 60 * 1000,
      nowMs: now,
      db: dbOlderHealth as any,
    });
    assert.equal(ohRes.fresh, false);
    assert.equal(ohRes.reason, "business_modified_after_scoring");
  });

  it("7. Newly acquired Instagram data triggers full recompute of baseline scores and business health", async () => {
    const db = createInMemoryDb({
      businesses: {
        "biz-new-ig": {
          id: "biz-new-ig",
          name: "New IG Cafe",
          website: "https://newig.example.com",
          instagram: "https://www.instagram.com/newigcafe/",
          signals: {},
          updated_at: "2026-12-21T11:55:00.000Z",
        },
      },
      scores: {
        "biz-new-ig": buildCompleteFreshScores("biz-new-ig", "2026-12-21T11:55:05.000Z"),
      },
      health: {
        "biz-new-ig": { business_id: "biz-new-ig", health_score: 70, breakdown: {}, computed_at: "2026-12-21T11:55:05.000Z" },
      },
      leads: [
        { id: 201, business_id: "biz-new-ig", ig_followers: null, ig_bio: null, ig_last_post: null },
      ],
    });

    const breaker = new InstagramScrapeCircuitBreaker();
    let recomputeCalls = 0;
    let healthCalls = 0;
    let backfillCalls = 0;

    const outcome = await runScoreBusinessWithDeps("biz-new-ig", {
      db,
      nowMs: () => Date.parse("2026-12-21T12:00:00.000Z"),
      instagramCircuitBreaker: breaker,
      instagramGateConfig: { enabled: true, failureThreshold: 5, cooldownMs: 60_000 },
      skipPidAdmission: true,
      runEngineEnrich: async () =>
        ({
          instagram_reachable: true,
          instagram_followers: 4250,
          instagram_bio: "Specialty coffee & pastry bar in Chicago",
          instagram_last_post_date: "2026-12-18T12:00:00.000Z",
        }) as any,
      computeAndStoreOpportunityScores: async () => {
        recomputeCalls += 1;
        return {
          business_id: "biz-new-ig",
          is_disqualified: false,
          health_score: 78,
          universal_breakdown: {},
          profession_scores: {},
        };
      },
      computeAndStoreBusinessHealth: async () => {
        healthCalls += 1;
      },
      backfillLeadsBaselineScores: async () => {
        backfillCalls += 1;
        return 1;
      },
      enqueueOpportunityAuditForBusiness: async () => ({ scheduled: 1, reused: 0 }),
      enableOpportunityIntelligence: () => true,
      enableBackgroundAiInsights: () => false,
    });

    assert.equal(outcome.instagramScraped, true);
    assert.equal(outcome.igDataChanged, true);
    assert.equal(outcome.baselineScoringSkipped, false);
    assert.equal(outcome.baselineSkipReason, "new_instagram_data");
    assert.equal(recomputeCalls, 1, "New IG data MUST trigger full baseline score recomputation");
    assert.equal(healthCalls, 1, "New IG data MUST recompute business_health");
    assert.equal(backfillCalls, 1);
    assert.equal(db.businesses["biz-new-ig"].signals.ig_followers, 4250);
    assert.equal(db.businesses["biz-new-ig"].signals.ig_bio, "Specialty coffee & pastry bar in Chicago");
    assert.equal(db.leads[0].ig_followers, "4250");
    assert.equal(db.leads[0].ig_bio, "Specialty coffee & pastry bar in Chicago");
  });
});

describe("Cost Optimization Phase A — A4: Circuit-Break Logged-Out Instagram Scraping", () => {
  it("8a. EnvSchema defaults ENABLE_LOGGED_OUT_INSTAGRAM_SCRAPE=false and supports safe re-enabling", () => {
    const shape = (EnvSchema as any)._def?.schema?.shape;
    assert.equal(shape.ENABLE_LOGGED_OUT_INSTAGRAM_SCRAPE.parse(undefined), false);
    assert.equal(shape.ENABLE_LOGGED_OUT_INSTAGRAM_SCRAPE.parse("true"), true);
    assert.equal(shape.ENABLE_LOGGED_OUT_INSTAGRAM_SCRAPE.parse("false"), false);
    assert.equal(shape.INSTAGRAM_SCRAPE_CB_FAILURE_THRESHOLD.parse(undefined), 5);
    assert.equal(shape.INSTAGRAM_SCRAPE_CB_COOLDOWN_MS.parse(undefined), 15 * 60 * 1000);
  });

  it("8b. Circuit breaker opens after consecutive blocked/zero-yield scrapes, cools down, probes half-open, and closes on usable yield", () => {
    const cb = new InstagramScrapeCircuitBreaker();
    const cfg = { enabled: true, failureThreshold: 3, cooldownMs: 60_000 };
    let now = 1_000_000;

    // 3 consecutive login-wall / blocked scrapes
    for (let i = 0; i < 3; i++) {
      const dec = cb.shouldAttempt(cfg, now);
      assert.equal(dec.allow, true);
      cb.recordOutcome({ instagram_reachable: null, instagram_followers: null, instagram_bio: null }, cfg, now);
      now += 1000;
    }

    assert.equal(cb.snapshot().state, "open");

    // During cooldown -> blocked without spawning Python subprocess
    const blockedDec = cb.shouldAttempt(cfg, now + 10_000);
    assert.equal(blockedDec.allow, false);
    assert.equal(blockedDec.reason, "circuit_open");

    // After cooldown -> allows exactly one half-open probe
    const probeTime = now + 65_000;
    const probeDec = cb.shouldAttempt(cfg, probeTime);
    assert.equal(probeDec.allow, true);
    assert.equal(probeDec.reason, "half_open_probe");

    // Concurrent second caller while probe is in-flight is rejected
    assert.equal(cb.shouldAttempt(cfg, probeTime + 10).allow, false);

    // Probe succeeds with real profile data -> circuit closes!
    const rec = cb.recordOutcome({ instagram_reachable: true, instagram_followers: 1200 }, cfg, probeTime + 500);
    assert.equal(rec.yielded, true);
    assert.equal(rec.state, "closed");
    assert.equal(cb.shouldAttempt(cfg, probeTime + 1000).allow, true);
    assert.equal(hasUsableInstagramProfileYield({ instagram_reachable: true, instagram_followers: null, instagram_bio: "" }), false);
  });

  it("8c. Blocked or gated Instagram remains `unknown` in EvidenceBundle — NEVER absent (`missing`)", async () => {
    const db = createInMemoryDb({
      businesses: {
        "biz-blocked-ig": {
          id: "biz-blocked-ig",
          name: "Roast & Pour",
          category: "Coffee shop",
          website: "https://roastandpour.example.com",
          instagram: "https://www.instagram.com/roastandpour/",
          signals: { website_reachable: true },
          updated_at: "2026-12-21T11:55:00.000Z",
        },
      },
      scores: {
        "biz-blocked-ig": buildCompleteFreshScores("biz-blocked-ig", "2026-12-21T11:55:05.000Z"),
      },
      health: {
        "biz-blocked-ig": { business_id: "biz-blocked-ig", health_score: 75, breakdown: {}, computed_at: "2026-12-21T11:55:05.000Z" },
      },
    });

    let igSubprocessCalled = false;
    const outcome = await runScoreBusinessWithDeps("biz-blocked-ig", {
      db,
      nowMs: () => Date.parse("2026-12-21T12:00:00.000Z"),
      instagramGateConfig: { enabled: false, failureThreshold: 5, cooldownMs: 60_000 },
      skipPidAdmission: true,
      runEngineEnrich: async () => {
        igSubprocessCalled = true;
        return {} as any;
      },
      backfillLeadsBaselineScores: async () => 0,
      enqueueOpportunityAuditForBusiness: async () => ({ scheduled: 1, reused: 0 }),
      enableOpportunityIntelligence: () => true,
      enableBackgroundAiInsights: () => false,
    });

    assert.equal(igSubprocessCalled, false, "Gated logged-out IG scrape must NOT spawn Python subprocess");
    assert.equal(outcome.instagramScraped, false);
    assert.equal(outcome.instagramGateReason, "feature_disabled");

    // Verify EvidenceBundle sees instagramAccess = "unknown", NEVER "missing"!
    const bundle = buildEvidenceBundle(db.businesses["biz-blocked-ig"]);
    assert.equal(bundle.facts.instagram, "https://www.instagram.com/roastandpour/");
    assert.equal(bundle.instagramAccess, "unknown");
    assert.notEqual(bundle.instagramAccess, "missing");
  });

  it("9. Existing valid Instagram URL and prior IG signals are NEVER overwritten by failed or blocked enrichment", async () => {
    const existingUrl = "https://www.instagram.com/velvetbakery/";
    const db = createInMemoryDb({
      businesses: {
        "biz-preserve-ig": {
          id: "biz-preserve-ig",
          name: "Velvet Bakery",
          website: "https://velvetbakery.example.com",
          instagram: existingUrl,
          signals: { ig_followers: 3100, ig_bio: "Handcrafted croissants daily" },
          updated_at: "2026-12-21T11:55:00.000Z",
        },
      },
      scores: {
        "biz-preserve-ig": buildCompleteFreshScores("biz-preserve-ig", "2026-12-21T11:55:05.000Z"),
      },
      health: {
        "biz-preserve-ig": { business_id: "biz-preserve-ig", health_score: 79, breakdown: {}, computed_at: "2026-12-21T11:55:05.000Z" },
      },
    });

    const breaker = new InstagramScrapeCircuitBreaker();
    // Simulate a thrown/failed scrape when enabled
    const outcome = await runScoreBusinessWithDeps("biz-preserve-ig", {
      db,
      nowMs: () => Date.parse("2026-12-21T12:00:00.000Z"),
      instagramCircuitBreaker: breaker,
      instagramGateConfig: { enabled: true, failureThreshold: 1, cooldownMs: 60_000 },
      skipPidAdmission: true,
      runEngineEnrich: async () => {
        throw new Error("Instagram HTTP 429 login wall");
      },
      backfillLeadsBaselineScores: async () => 1,
      enqueueOpportunityAuditForBusiness: async () => ({ scheduled: 1, reused: 0 }),
      enableOpportunityIntelligence: () => true,
      enableBackgroundAiInsights: () => false,
    });

    assert.equal(outcome.instagramScraped, true);
    assert.equal(outcome.igDataChanged, false);
    assert.equal(breaker.snapshot().state, "open");
    assert.equal(db.businesses["biz-preserve-ig"].instagram, existingUrl, "Existing valid IG URL must never be overwritten");
    assert.equal(db.businesses["biz-preserve-ig"].signals.ig_followers, 3100, "Existing IG followers must be preserved");
    assert.equal(db.businesses["biz-preserve-ig"].signals.ig_bio, "Handcrafted croissants daily", "Existing IG bio must be preserved");
    assert.equal(db.businessUpdates.length, 0, "Failed/zero-yield IG scrape must not perform needless businesses UPDATE");
    assert.equal(resolveInstagramToPersist(existingUrl, null), null);
    assert.equal(resolveInstagramToPersist(existingUrl, ""), null);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Cost Optimization Phase A.1 — Critical Reliability Fixes (F1–F4)
// ═════════════════════════════════════════════════════════════════════════════

describe("Cost Optimization Phase A.1 — F1: Real business_health_scores Table & Freshness", () => {
  it("F1.1: Queries real `business_health_scores` table (never `business_health`) and reuses fresh baseline scores", async () => {
    const db = createInMemoryDb({
      businesses: {
        "biz-f1": {
          id: "biz-f1",
          name: "Real Schema Cafe",
          website: "https://realschemacafe.com",
          instagram: null,
          signals: {},
          updated_at: "2026-12-21T11:50:00.000Z",
        },
      },
      scores: {
        "biz-f1": buildCompleteFreshScores("biz-f1", "2026-12-21T11:50:05.000Z"),
      },
      health: {
        "biz-f1": {
          business_id: "biz-f1",
          health_score: 84,
          breakdown: { reviews: 32, website: 32, social: 20 },
          computed_at: "2026-12-21T11:50:05.000Z",
        },
      },
    });

    // Guard: calling the wrong table name throws in mock DB
    assert.throws(() => db.from("business_health"), /Unexpected table in test mock: business_health/);

    let recomputed = false;
    let backfilled = false;
    const outcome = await runScoreBusinessWithDeps("biz-f1", {
      db,
      nowMs: () => Date.parse("2026-12-21T12:00:00.000Z"),
      instagramGateConfig: { enabled: false, failureThreshold: 5, cooldownMs: 60_000 },
      skipPidAdmission: true,
      computeAndStoreOpportunityScores: async () => {
        recomputed = true;
        throw new Error("must reuse fresh baseline scores");
      },
      computeAndStoreBusinessHealth: async () => {
        throw new Error("must not recompute fresh health");
      },
      backfillLeadsBaselineScores: async (_bizId, res) => {
        backfilled = true;
        assert.equal(res.health_score, 84);
        assert.deepEqual(res.universal_breakdown, { reviews: 32, website: 32, social: 20 });
        return 1;
      },
      enqueueOpportunityAuditForBusiness: async () => ({ scheduled: 1, reused: 0 }),
      enableOpportunityIntelligence: () => true,
      enableBackgroundAiInsights: () => false,
    });

    assert.equal(recomputed, false);
    assert.equal(backfilled, true);
    assert.equal(outcome.baselineScoringSkipped, true);
    assert.equal(outcome.baselineSkipReason, "fresh_and_unchanged");
  });
});

describe("Cost Optimization Phase A.1 — F2: Concurrent Inline Enrichment & Delivery Race", () => {
  it("F2.1: User A inline-enriches (deferred score) & gets rejected while User B delivers same business -> User B STILL enqueues business.score", async () => {
    const nowIso = "2026-12-21T12:00:00.000Z";
    const db = createInMemoryDb({
      businesses: {
        "biz-race": {
          id: "biz-race",
          name: "Race Roasters",
          email: null, // User A requires email -> will be rejected!
          phone: "+1 312-555-0199", // User B requires phone -> already satisfied!
          instagram: null,
          website: "https://raceroasters.com",
          updated_at: nowIso,
        },
      },
    });

    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return `job-${sentJobs.length}`;
      },
    };

    let releaseUserAEnrich!: () => void;
    const userAEnrichRunning = new Promise<void>((resolve) => {
      releaseUserAEnrich = resolve;
    });
    let userAClaimed!: () => void;
    const userAStarted = new Promise<void>((resolve) => {
      userAClaimed = resolve;
    });

    // User A starts inline enrichment with deferScoreEnqueue: true (requires email, which will NOT be found)
    const userAPromise = processDiscoveredCandidate(
      {
        lead: makeCandidateLead({ email: "", phone: "+1 312-555-0199" }),
        planId: "plan-A",
        effectiveScoutId: 1,
        requestedChannels: ["email"],
        userId: "user-A",
        region: "North America",
        scrapeJobId: "scrape-A",
      },
      {
        db,
        upsertBusinessFromEngineLead: async () => "biz-race",
        ensureEnriched: (bizId, opts) =>
          ensureEnriched(bizId, {
            ...opts,
            deps: {
              db,
              getBoss: async () => mockBoss as any,
              enrichBusiness: async (_id, _sig, enrichOpts) => {
                assert.equal(enrichOpts?.deferScoreEnqueue, true);
                userAClaimed();
                await userAEnrichRunning;
                // Enrichment completes without finding an email -> User A will be rejected!
              },
            },
          }),
        enqueueBusinessProcessing: (bizId, kind, opts) =>
          enqueueBusinessProcessing(bizId, kind, {
            ...opts,
            db,
            getBoss: async () => mockBoss as any,
          }),
        deliverLead: async () => {
          throw new Error("User A should be rejected by missing email");
        },
        publishDiscoveryLiveEvent: () => {},
      },
    );

    // Wait until User A has claimed the `enrich` row as `running`
    await userAStarted;
    assert.equal(db.tasks.find((t) => t.business_id === "biz-race" && t.kind === "enrich")?.status, "running");

    // While User A's inline enrichment is in flight, User B (who only needs phone, already present)
    // delivers the SAME business! `enqueueBusinessProcessing("biz-race", "enrich", { reopenCompleted: false })`
    // returns "already_in_flight". F2 MUST STILL enqueue `business.score` for User B!
    const userBOutcome = await processDiscoveredCandidate(
      {
        lead: makeCandidateLead({ email: "", phone: "+1 312-555-0199" }),
        planId: "plan-B",
        effectiveScoutId: 2,
        requestedChannels: ["phone"],
        userId: "user-B",
        region: "North America",
        scrapeJobId: "scrape-B",
      },
      {
        db,
        upsertBusinessFromEngineLead: async () => "biz-race",
        enqueueBusinessProcessing: (bizId, kind, opts) =>
          enqueueBusinessProcessing(bizId, kind, {
            ...opts,
            db,
            getBoss: async () => mockBoss as any,
          }),
        deliverLead: async () => ({ businessId: "biz-race", wasNewForUser: true }),
        publishDiscoveryLiveEvent: () => {},
      },
    );

    // Now let User A's inline enrichment finish (with deferScoreEnqueue=true) and reject User A's candidate
    releaseUserAEnrich();
    const userAOutcome = await userAPromise;

    assert.equal(userAOutcome.outcome, "rejected", "User A must be rejected for missing email");
    assert.equal(userBOutcome.outcome, "accepted", "User B must succeed with phone");

    // Critical F2 invariant: business.score WAS enqueued for User B despite `already_in_flight` enrich!
    const scoreJobs = sentJobs.filter((j) => j.queue === "business.score");
    assert.equal(scoreJobs.length, 1, "User B's delivered lead MUST enqueue business.score even when enrich was already_in_flight");
    const enrichJobs = sentJobs.filter((j) => j.queue === "business.enrich");
    assert.equal(enrichJobs.length, 0, "No duplicate business.enrich job may be sent");
  });

  it("F2.2: Both Cloud Live (discoveryPlanJob) and Desktop (candidatePipeline) never suppress score on `already_in_flight`", () => {
    assert.doesNotMatch(planSrc, /enrichEnqueueOutcome\s*===\s*"already_in_flight"/);
    assert.doesNotMatch(pipelineSrc, /enrichEnqueueOutcome\s*===\s*"already_in_flight"/);
    assert.match(planSrc, /backgroundEnrichChainedToScore\s*=\s*true/);
    assert.match(pipelineSrc, /backgroundEnrichChainedToScore\s*=\s*true/);
  });
});

describe("Cost Optimization Phase A.1 — F3: Durable Post-Delivery Processing & Recovery", () => {
  it("F3.1: Crash after deliverLead() before score enqueue is recovered by reconcilePostDeliveryBusinessProcessing()", async () => {
    const nowMs = Date.parse("2026-12-21T12:10:00.000Z");
    const db = createInMemoryDb({
      leads: [
        {
          id: 501,
          business_id: "biz-crash-after-deliver",
          profession_slug: "programming_tech",
          opportunity_score: null,
          opportunity_audit_status: null,
          created_at: "2026-12-21T12:05:00.000Z", // 5 min old (> 2 min minLeadAgeMs)
        },
      ],
    });
    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return `job-${sentJobs.length}`;
      },
    };

    const res = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => false,
      nowMs: () => nowMs,
      cursorState: { lastLeadId: 0 },
      enableOpportunityIntelligence: () => true,
    });

    assert.equal(res.orphanedLeadsEnqueued, 1);
    assert.equal(sentJobs.length, 1);
    assert.equal(sentJobs[0].queue, "business.score");

    // Repeated sweep immediately afterwards is idempotent (score task is now queued -> 0 duplicate enqueues)
    const res2 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => true,
      nowMs: () => nowMs + 60_000,
      cursorState: { lastLeadId: 0 },
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(res2.orphanedLeadsEnqueued, 0);
    assert.equal(res2.orphanedQueuedDispatched, 0);
    assert.equal(sentJobs.length, 1);
  });

  it("F3.2: pg-boss send() failure leaves recoverable marker and reconciliation dispatches it when pg-boss recovers", async () => {
    const t0 = Date.parse("2026-12-21T12:00:00.000Z");
    const db = createInMemoryDb({});

    // Simulate pg-boss down during enqueueBusinessProcessing
    const outcome = await enqueueBusinessProcessing("biz-boss-down", "score", {
      db,
      getBoss: async () => ({
        send: async () => {
          throw new Error("pg-boss connection refused");
        },
      }) as any,
    });
    assert.equal(outcome, "skipped");
    assert.equal(db.tasks.length, 1);
    assert.equal(db.tasks[0].status, "queued");
    assert.ok(
      db.tasks[0].error?.startsWith(QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX),
      "Failed boss.send() must persist recoverable publish-failure marker",
    );

    // Force created_at to t0 so sweep at t0 + 90s sees it past 60s minQueuedAgeMs
    db.tasks[0].created_at = new Date(t0).toISOString();

    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return "job-recovered";
      },
    };

    const sweep1 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => false,
      nowMs: () => t0 + 90_000,
      enableOpportunityIntelligence: () => true,
    });

    assert.equal(sweep1.orphanedQueuedDispatched, 1);
    assert.equal(sentJobs.length, 1);
    assert.equal(sentJobs[0].queue, "business.score");
    assert.equal(sentJobs[0].data.taskId, db.tasks[0].id);

    // Repeat sweep must NOT double-dispatch (dispatch marker prevents duplicate sends)
    const sweep2 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => false,
      nowMs: () => t0 + 150_000,
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(sweep2.orphanedQueuedDispatched, 0);
    assert.equal(sentJobs.length, 1);
  });

  it("F3.3: Clean queued task without active pg-boss job is recovered, while task WITH active job is skipped", async () => {
    const t0 = Date.parse("2026-12-21T12:00:00.000Z");
    const db = createInMemoryDb({
      tasks: [
        {
          id: "task-orphan-clean",
          business_id: "biz-orphan-clean",
          kind: "score",
          status: "queued",
          attempts: 0,
          created_at: new Date(t0).toISOString(),
          started_at: null,
          completed_at: null,
          last_heartbeat_at: null,
          error: null,
        },
        {
          id: "task-active-queued",
          business_id: "biz-active-queued",
          kind: "score",
          status: "queued",
          attempts: 0,
          created_at: new Date(t0).toISOString(),
          started_at: null,
          completed_at: null,
          last_heartbeat_at: null,
          error: null,
        },
      ],
    });

    const sentJobs: Array<{ queue: string; data: any }> = [];
    const res = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => ({
        send: async (queue: string, data: any) => {
          sentJobs.push({ queue, data });
          return `job-${sentJobs.length}`;
        },
      }) as any,
      hasActiveJob: async (taskId) => taskId === "task-active-queued",
      nowMs: () => t0 + 120_000,
      enableOpportunityIntelligence: () => false,
    });

    assert.equal(res.orphanedQueuedDispatched, 1);
    assert.deepEqual(sentJobs, [{ queue: "business.score", data: { taskId: "task-orphan-clean" } }]);
  });

  it("F3.4: User B delivery while User A's score worker is running triggers automatic follow-up pass for BOTH users", async () => {
    const db = createInMemoryDb({
      tasks: [
        {
          id: "task-score-live",
          business_id: "biz-shared",
          kind: "score",
          status: "queued",
          attempts: 0,
          created_at: "2026-12-21T12:00:00.000Z",
          started_at: null,
          completed_at: null,
          last_heartbeat_at: null,
          error: null,
        },
      ],
      leads: [
        { id: 1, user_id: "user-A", business_id: "biz-shared", profession_slug: "programming_tech", opportunity_score: null },
      ],
    });

    let scorePassCount = 0;
    const scoredUsersPerPass: string[][] = [];

    await handleBusinessProcessingJob(
      { taskId: "task-score-live" },
      {
        db,
        heartbeatIntervalMs: 60_000,
        scoreBusiness: async (bizId) => {
          scorePassCount += 1;
          // Backfill every lead currently present for this business
          const visibleUsers: string[] = [];
          for (const lead of db.leads) {
            if (lead.business_id === bizId && lead.opportunity_score == null) {
              lead.opportunity_score = 77;
              visibleUsers.push(lead.user_id);
            }
          }
          scoredUsersPerPass.push(visibleUsers);

          if (scorePassCount === 1) {
            // Mid-run: User B delivers the SAME business and calls enqueueBusinessProcessing("score")!
            db.leads.push({
              id: 2,
              user_id: "user-B",
              business_id: "biz-shared",
              profession_slug: "graphic_design",
              opportunity_score: null,
            });
            const outcome = await enqueueBusinessProcessing("biz-shared", "score", {
              db,
              getBoss: async () => ({ send: async () => "unexpected" }) as any,
            });
            assert.equal(outcome, "already_in_flight");
            assert.equal(db.tasks[0].error, SCORE_RECHECK_REQUESTED_MARKER);
          }
        },
      },
    );

    assert.equal(scorePassCount, 2, "Running score worker MUST execute a follow-up pass when a concurrent delivery occurred");
    assert.deepEqual(scoredUsersPerPass, [["user-A"], ["user-B"]]);
    assert.equal(db.leads[0].opportunity_score, 77);
    assert.equal(db.leads[1].opportunity_score, 77);
    assert.equal(db.tasks[0].status, "completed");
    assert.equal(db.tasks[0].error, null);
  });

  it("F3.5: Stale running score task from crashed worker is CAS-reclaimed and re-dispatched, and repeat sweep is idempotent", async () => {
    const nowMs = Date.parse("2026-12-21T12:30:00.000Z");
    const db = createInMemoryDb({
      tasks: [
        {
          id: "task-crashed-score",
          business_id: "biz-crashed",
          kind: "score",
          status: "running",
          attempts: 1,
          created_at: "2026-12-21T12:00:00.000Z",
          started_at: "2026-12-21T12:00:05.000Z",
          completed_at: null,
          last_heartbeat_at: "2026-12-21T12:01:00.000Z", // 29 min stale (> 15 min)
          error: null,
        },
      ],
    });

    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return `job-${sentJobs.length}`;
      },
    };

    const res1 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => false,
      nowMs: () => nowMs,
      staleRunningMs: 15 * 60 * 1000,
      enableOpportunityIntelligence: () => false,
    });

    assert.equal(res1.staleRunningReclaimed, 1);
    assert.equal(db.tasks[0].status, "queued");
    assert.equal(db.tasks[0].last_heartbeat_at, null);
    assert.equal(sentJobs.length, 1);
    assert.equal(sentJobs[0].data.taskId, "task-crashed-score");

    // Repeat sweep must NOT re-dispatch
    const res2 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => false,
      nowMs: () => nowMs + 60_000,
      staleRunningMs: 15 * 60 * 1000,
      enableOpportunityIntelligence: () => false,
    });
    assert.equal(res2.staleRunningReclaimed, 0);
    assert.equal(res2.orphanedQueuedDispatched, 0);
    assert.equal(sentJobs.length, 1);
  });

  it("F3.6: workers/index.ts wires reconcilePostDeliveryBusinessProcessing into the periodic recovery sweep", () => {
    assert.match(workersSrc, /reconcilePostDeliveryBusinessProcessing/);
  });
});

describe("Cost Optimization Phase A.1 — F4: Half-Open Instagram Circuit Breaker Reliability", () => {
  it("F4.1: Half-open probe followed by PID admission failure releases probe reservation and does NOT count as IG failure", async () => {
    const breaker = new InstagramScrapeCircuitBreaker();
    const cfg = { enabled: true, failureThreshold: 2, cooldownMs: 60_000 };
    let currentTime = Date.parse("2026-12-21T12:00:00.000Z");

    // Open the breaker with 2 blocked/zero-yield scrapes
    for (let i = 0; i < 2; i++) {
      const dec = breaker.shouldAttempt(cfg, currentTime);
      assert.equal(dec.allow, true);
      breaker.recordOutcome({ instagram_reachable: null, instagram_followers: null, instagram_bio: null }, cfg, currentTime);
      currentTime += 1000;
    }
    assert.equal(breaker.snapshot().state, "open");
    assert.equal(breaker.snapshot().consecutiveFailures, 2);
    assert.equal(breaker.snapshot().totalBlockedOrZeroYield, 2);

    // Advance past cooldown -> next call takes the half-open probe, but PID admission throws!
    currentTime += 65_000;
    const db = createInMemoryDb({
      businesses: {
        "biz-pid-fail": {
          id: "biz-pid-fail",
          name: "Pid Fail Cafe",
          website: "https://pidfailcafe.com",
          instagram: "https://www.instagram.com/pidfailcafe/",
          signals: {},
          updated_at: "2026-12-21T11:55:00.000Z",
        },
      },
      scores: { "biz-pid-fail": buildCompleteFreshScores("biz-pid-fail", "2026-12-21T11:55:05.000Z") },
      health: { "biz-pid-fail": { business_id: "biz-pid-fail", health_score: 70, breakdown: {}, computed_at: "2026-12-21T11:55:05.000Z" } },
    });

    await assert.rejects(
      () =>
        runScoreBusinessWithDeps("biz-pid-fail", {
          db,
          nowMs: () => currentTime,
          instagramCircuitBreaker: breaker,
          instagramGateConfig: cfg,
          acquirePidAdmission: async () => {
            throw new Error("enrichment subprocess admission unavailable: cgroup pids.current at limit");
          },
          runEngineEnrich: async () => {
            throw new Error("Instagram subprocess must NOT run when PID admission fails");
          },
        }),
      /enrichment subprocess admission unavailable/,
    );

    // Critical F4 assertions:
    // 1. Breaker is NOT stuck in half_open; probe reservation was released back to open!
    // 2. PID admission failure did NOT increment consecutiveFailures or totalBlockedOrZeroYield!
    assert.equal(breaker.snapshot().state, "open");
    assert.equal(breaker.snapshot().consecutiveFailures, 2);
    assert.equal(breaker.snapshot().totalBlockedOrZeroYield, 2);
    assert.equal(breaker.snapshot().totalAttempted, 2);

    // 3. The very next caller can immediately obtain the half-open probe and close the breaker on usable IG data!
    const nextOutcome = await runScoreBusinessWithDeps("biz-pid-fail", {
      db,
      nowMs: () => currentTime + 500,
      instagramCircuitBreaker: breaker,
      instagramGateConfig: cfg,
      skipPidAdmission: true,
      runEngineEnrich: async () =>
        ({
          instagram_reachable: true,
          instagram_followers: 2400,
          instagram_bio: "Craft coffee daily",
        }) as any,
      computeAndStoreOpportunityScores: async () => ({
        business_id: "biz-pid-fail",
        is_disqualified: false,
        health_score: 75,
        universal_breakdown: {},
        profession_scores: {},
      }),
      computeAndStoreBusinessHealth: async () => {},
      backfillLeadsBaselineScores: async () => 1,
      enqueueOpportunityAuditForBusiness: async () => ({ scheduled: 1, reused: 0 }),
      enableOpportunityIntelligence: () => true,
      enableBackgroundAiInsights: () => false,
    });

    assert.equal(nextOutcome.instagramScraped, true);
    assert.equal(nextOutcome.instagramGateReason, "half_open_probe");
    assert.equal(breaker.snapshot().state, "closed");
    assert.equal(breaker.snapshot().consecutiveFailures, 0);
  });

  it("F4.2: Half-open probe followed by login-wall / empty response re-opens breaker with fresh cooldown", () => {
    const breaker = new InstagramScrapeCircuitBreaker();
    const cfg = { enabled: true, failureThreshold: 2, cooldownMs: 60_000 };
    let now = 1_000_000;

    // Open breaker
    breaker.shouldAttempt(cfg, now);
    breaker.recordOutcome({ instagram_reachable: null }, cfg, now);
    breaker.shouldAttempt(cfg, now + 100);
    breaker.recordOutcome({ instagram_reachable: null }, cfg, now + 100);
    assert.equal(breaker.snapshot().state, "open");

    // Advance past cooldown -> half-open probe
    now += 65_000;
    const probe = breaker.shouldAttempt(cfg, now);
    assert.equal(probe.allow, true);
    assert.equal(probe.reason, "half_open_probe");

    // Concurrent caller while probe in flight is blocked
    const concurrent = breaker.shouldAttempt(cfg, now + 50);
    assert.equal(concurrent.allow, false);
    assert.equal(concurrent.reason, "circuit_open");

    // Probe hits login wall -> breaker immediately re-opens with fresh cooldown from probe finish time
    const rec = breaker.recordOutcome({ instagram_reachable: true, instagram_followers: null, instagram_bio: "" }, cfg, now + 500);
    assert.equal(rec.yielded, false);
    assert.equal(rec.state, "open");
    assert.equal(breaker.snapshot().openedAtMs, now + 500);

    // Caller 10s later is blocked with ~50s cooldown remaining
    const blocked = breaker.shouldAttempt(cfg, now + 10_500);
    assert.equal(blocked.allow, false);
    assert.equal(blocked.reason, "circuit_open");
    assert.equal(blocked.cooldownRemainingMs, 50_000);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Gate 4 — Starvation-Proof Head-of-Line Recovery Sweep Regression Suite
// ═════════════════════════════════════════════════════════════════════════════

describe("Gate 4 — Starvation-Proof Post-Delivery Recovery Sweep", () => {
  it("G4.1: 125+ orphaned leads drain completely across consecutive sweeps (50 + 50 + 25) even while earlier jobs remain queued/running, with batched task lookups and zero duplicates", async () => {
    const nowMs = Date.parse("2026-12-21T12:30:00.000Z");
    const leadCreatedAt = "2026-12-21T12:20:00.000Z";
    const leads = Array.from({ length: 125 }, (_, i) => ({
      id: i + 1,
      business_id: `biz-125-${i + 1}`,
      profession_slug: "programming_tech",
      opportunity_score: null,
      opportunity_audit_status: null,
      created_at: leadCreatedAt,
    }));

    const db = createInMemoryDb({ leads });
    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return `job-${sentJobs.length}`;
      },
    };
    const cursor: PostDeliveryReconcileCursorState = { lastLeadId: 0 };

    // Sweep 1: respects batch limit of 50, advances cursor to lead #50
    db.resetTaskSelectCount();
    const s1 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => true,
      nowMs: () => nowMs,
      cursorState: cursor,
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(s1.orphanedLeadsEnqueued, 50);
    assert.equal(cursor.lastLeadId, 50);
    assert.equal(s1.cursorWrapped, false);
    // Batched task lookup: 1 query for page + 2 header sweeps (queued/stale) + 1 per claimOrCreateProcessingTask = far below 2N N+1
    assert.equal(s1.leadPagesScanned, 1);

    // Sweep 2 (while first 50 jobs are STILL queued!): advances strictly past #50 -> enqueues #51..#100!
    const s2 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => true,
      nowMs: () => nowMs + 60_000,
      cursorState: cursor,
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(s2.orphanedLeadsEnqueued, 50);
    assert.equal(cursor.lastLeadId, 100);

    // Sweep 3: enqueues remaining #101..#125 and wraps cursor cleanly back to 0!
    const s3 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => true,
      nowMs: () => nowMs + 120_000,
      cursorState: cursor,
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(s3.orphanedLeadsEnqueued, 25);
    assert.equal(cursor.lastLeadId, 0);
    assert.equal(s3.cursorWrapped, true);

    // Verify all 125 distinct businesses were enqueued EXACTLY once (zero duplicates, zero skips!)
    assert.equal(sentJobs.length, 125);
    const uniqueTaskIds = new Set(sentJobs.map((j) => j.data.taskId));
    assert.equal(uniqueTaskIds.size, 125);

    // Sweep 4 (after wrap): all 125 tasks are still active/queued -> 0 duplicate dispatches!
    const s4 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => true,
      nowMs: () => nowMs + 180_000,
      cursorState: cursor,
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(s4.orphanedLeadsEnqueued, 0);
    assert.equal(s4.orphanedQueuedDispatched, 0);
    assert.equal(sentJobs.length, 125);
  });

  it("G4.2: 600+ permanently NULL / already-completed records at the front NEVER starve eligible records beyond row #500 across repeated sweeps", async () => {
    const nowMs = Date.parse("2026-12-21T13:00:00.000Z");
    const leadCreatedAt = "2026-12-21T12:10:00.000Z";
    const completedAt = "2026-12-21T12:12:00.000Z"; // completed AFTER leadCreatedAt

    // 600 permanently-NULL leads whose score tasks already completed (exceeds 500-row single-sweep budget!)
    const stuckLeads = Array.from({ length: 600 }, (_, i) => ({
      id: i + 1,
      business_id: `biz-stuck-${i + 1}`,
      profession_slug: "programming_tech",
      opportunity_score: 70,
      opportunity_audit_status: null, // permanently NULL edge case
      created_at: leadCreatedAt,
    }));
    const stuckTasks: TaskRow[] = Array.from({ length: 600 }, (_, i) => ({
      id: `task-stuck-${i + 1}`,
      business_id: `biz-stuck-${i + 1}`,
      kind: "score",
      status: "completed",
      attempts: 1,
      created_at: leadCreatedAt,
      started_at: leadCreatedAt,
      completed_at: completedAt,
      last_heartbeat_at: null,
      error: null,
    }));

    // 10 genuinely eligible orphaned leads AFTER the 600 stuck records (IDs 601..610)
    const eligibleLeads = Array.from({ length: 10 }, (_, i) => ({
      id: 601 + i,
      business_id: `biz-eligible-${i + 1}`,
      profession_slug: "graphic_design",
      opportunity_score: null,
      opportunity_audit_status: null,
      created_at: leadCreatedAt,
    }));

    const db = createInMemoryDb({
      leads: [...stuckLeads, ...eligibleLeads],
      tasks: stuckTasks,
    });
    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return `job-${sentJobs.length}`;
      },
    };
    const cursor: PostDeliveryReconcileCursorState = { lastLeadId: 0 };

    // Sweep 1 scans 5 pages (500 rows: IDs 1..500), skips all 500 stuck rows, and persists cursor = 500!
    db.resetTaskSelectCount();
    const s1 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => true,
      nowMs: () => nowMs,
      maxLeads: 100,
      maxLeadPages: 5,
      cursorState: cursor,
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(s1.leadPagesScanned, 5);
    assert.equal(s1.orphanedLeadsEnqueued, 0);
    assert.equal(cursor.lastLeadId, 500, "Persistent cursor MUST advance to 500 instead of resetting to 0");
    // Batched lookups proof: 2 initial sweeps (queued + stale) + 5 batched page queries = 7 total task selects (NOT 1,000!)
    assert.equal(db.getTaskSelectCount(), 7, "Task lookups must be batched (1 query per page, zero N+1)");

    // Sweep 2 resumes at id > 500 -> scans IDs 501..600 (page 1) and IDs 601..610 (page 2) -> recovers ALL 10 eligible leads!
    const s2 = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => true,
      nowMs: () => nowMs + 60_000,
      maxLeads: 100,
      maxLeadPages: 5,
      cursorState: cursor,
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(s2.orphanedLeadsEnqueued, 10, "All 10 eligible leads behind 600 permanently-NULL rows MUST be recovered!");
    assert.equal(s2.cursorWrapped, true);
    assert.equal(cursor.lastLeadId, 0);
    assert.equal(sentJobs.length, 10);
  });

  it("G4.3: Permanently skipped audits (no resolvable user profile) receive explicit terminal status `skipped_no_profile` and drop out of recovery scans", async () => {
    const db = createInMemoryDb({
      leads: [
        {
          id: 901,
          user_id: "user-no-profile",
          business_id: "biz-no-prof",
          profession_slug: null,
          opportunity_score: null,
          opportunity_audit_status: null,
          created_at: "2026-12-21T12:00:00.000Z",
        },
      ],
    });

    const res = await enqueueOpportunityAuditForBusiness("biz-no-prof", {
      db,
      getBoss: async () => ({ send: async () => "unexpected" }) as any,
      inspectWebsiteSnapshot: async () => {
        throw new Error("should not run");
      },
      isEnabled: () => true,
      useAi: () => false,
      timeoutMs: () => 5000,
    });

    assert.equal(res.scheduled, 0);
    assert.equal(
      db.leads[0].opportunity_audit_status,
      SKIPPED_NO_PROFILE_AUDIT_STATUS,
      "Lead with no resolvable profile must receive terminal `skipped_no_profile` status",
    );

    // Reconciliation sweep must NOT match this terminal lead at all!
    const sweep = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => ({ send: async () => "unexpected" }) as any,
      hasActiveJob: async () => false,
      nowMs: () => Date.parse("2026-12-21T12:15:00.000Z"),
      cursorState: { lastLeadId: 0 },
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(sweep.orphanedLeadsEnqueued, 0);
  });

  it("G4.4: Recoverable audit-schedule errors (`AUDIT_SCHEDULE_RETRY_MARKER`) are retried after cooldown, unlike normal completed tasks", async () => {
    const tLead = Date.parse("2026-12-21T12:00:00.000Z");
    const tComplete = Date.parse("2026-12-21T12:01:00.000Z");
    const db = createInMemoryDb({
      leads: [
        {
          id: 950,
          business_id: "biz-audit-retry",
          profession_slug: "programming_tech",
          opportunity_score: 75,
          opportunity_audit_status: null, // Audit scheduling failed transiently!
          created_at: new Date(tLead).toISOString(),
        },
      ],
      tasks: [
        {
          id: "task-audit-retry",
          business_id: "biz-audit-retry",
          kind: "score",
          status: "completed",
          attempts: 1,
          created_at: new Date(tLead).toISOString(),
          started_at: new Date(tLead).toISOString(),
          completed_at: new Date(tComplete).toISOString(),
          last_heartbeat_at: null,
          error: AUDIT_SCHEDULE_RETRY_MARKER,
        },
      ],
    });

    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        sentJobs.push({ queue, data });
        return `job-${sentJobs.length}`;
      },
    };

    // Before 5-minute cooldown expires -> waits cleanly
    const beforeCooldown = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => false,
      nowMs: () => tComplete + 2 * 60 * 1000,
      minAuditRetryCooldownMs: 5 * 60 * 1000,
      cursorState: { lastLeadId: 0 },
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(beforeCooldown.orphanedLeadsEnqueued, 0);

    // After 5-minute cooldown expires -> retries cleanly!
    const afterCooldown = await reconcilePostDeliveryBusinessProcessing({
      db,
      getBoss: async () => mockBoss as any,
      hasActiveJob: async () => false,
      nowMs: () => tComplete + 6 * 60 * 1000,
      minAuditRetryCooldownMs: 5 * 60 * 1000,
      cursorState: { lastLeadId: 0 },
      enableOpportunityIntelligence: () => true,
    });
    assert.equal(afterCooldown.orphanedLeadsEnqueued, 1);
    assert.equal(sentJobs.length, 1);
    assert.equal(sentJobs[0].queue, "business.score");
  });

  it("G4.5: Concurrent reconciliation sweeps against overlapping orphaned leads & queued tasks produce ZERO duplicate job dispatches", async () => {
    const nowMs = Date.parse("2026-12-21T12:30:00.000Z");
    const oldTs = "2026-12-21T12:00:00.000Z";
    const db = createInMemoryDb({
      tasks: [
        {
          id: "task-orphan-race",
          business_id: "biz-orphan-q",
          kind: "score",
          status: "queued",
          attempts: 0,
          created_at: oldTs,
          started_at: null,
          completed_at: null,
          last_heartbeat_at: null,
          error: `${QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX}transient`,
        },
      ],
      leads: Array.from({ length: 20 }, (_, i) => ({
        id: 1000 + i,
        business_id: `biz-concurrent-${i + 1}`,
        profession_slug: "programming_tech",
        opportunity_score: null,
        opportunity_audit_status: null,
        created_at: oldTs,
      })),
    });

    const sentJobs: Array<{ queue: string; data: any }> = [];
    const mockBoss = {
      send: async (queue: string, data: any) => {
        // Yield microtask to maximize interleaving between both concurrent workers
        await Promise.resolve();
        sentJobs.push({ queue, data });
        return `job-${sentJobs.length}`;
      },
    };

    const [r1, r2] = await Promise.all([
      reconcilePostDeliveryBusinessProcessing({
        db,
        getBoss: async () => mockBoss as any,
        hasActiveJob: async () => false,
        nowMs: () => nowMs,
        cursorState: { lastLeadId: 0 },
        enableOpportunityIntelligence: () => true,
      }),
      reconcilePostDeliveryBusinessProcessing({
        db,
        getBoss: async () => mockBoss as any,
        hasActiveJob: async () => false,
        nowMs: () => nowMs,
        cursorState: { lastLeadId: 0 },
        enableOpportunityIntelligence: () => true,
      }),
    ]);

    assert.equal(r1.orphanedQueuedDispatched + r2.orphanedQueuedDispatched, 1, "Orphaned queued task dispatched exactly once");
    assert.equal(r1.orphanedLeadsEnqueued + r2.orphanedLeadsEnqueued, 20, "All 20 orphaned leads enqueued exactly once across both workers");
    assert.equal(sentJobs.length, 21);
    assert.equal(new Set(sentJobs.map((j) => j.data.taskId)).size, 21, "Every dispatched taskId must be unique");
  });
});
