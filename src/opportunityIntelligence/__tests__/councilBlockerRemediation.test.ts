import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildFreelancerServiceProfile, interpretFreelancerProfile } from "../serviceCatalog.js";
import { buildEvidenceBundle } from "../evidenceCollector.js";
import { runCouncilAudit } from "../runner.js";
import { adjudicateFindings } from "../adjudicator.js";
import { scoreAdjudicatedAudit } from "../rubricScorer.js";
import {
  handleOpportunityAuditJob,
  MAX_AUDIT_ATTEMPTS,
} from "../../jobs/opportunityAuditJob.js";
import type { CriticResult } from "../types.js";

const REPO_ROOT = path.resolve(process.cwd());

describe("Blocker 1 — Zero Additional Synchronous Discovery Operations", () => {
  it("enrichBusiness() (reachable via sync ensureEnriched) does NOT call backfillLeadsBaselineScores()", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "src/jobs/businessProcessingJob.ts"),
      "utf8",
    );
    const enrichStart = src.indexOf("async function enrichBusiness(");
    const scoreStart = src.indexOf("async function scoreBusiness(");
    assert.ok(enrichStart > 0 && scoreStart > enrichStart);

    const enrichBody = src.slice(enrichStart, scoreStart);
    const scoreBody = src.slice(scoreStart);

    // Must NOT appear as a call inside enrichBusiness (only comment allowed)
    assert.equal(
      /await\s+backfillLeadsBaselineScores\s*\(/.test(enrichBody),
      false,
      "enrichBusiness() must NEVER await backfillLeadsBaselineScores() synchronously",
    );
    // MUST still run inside async scoreBusiness()
    assert.equal(
      /await\s+backfillLeadsBaselineScores\s*\(/.test(scoreBody),
      true,
      "scoreBusiness() must still run async backfillLeadsBaselineScores()",
    );
  });

  it("poolLookup.ts executes ZERO extra business_opportunity_scores queries (maps explanation_summary from pool_lookup RPC)", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "src/lib/poolLookup.ts"),
      "utf8",
    );
    assert.equal(
      src.includes('.from("business_opportunity_scores")'),
      false,
      "poolLookup.ts must NOT issue a second query to business_opportunity_scores",
    );
    assert.equal(
      src.includes("row.explanation_summary"),
      true,
      "poolLookup.ts must map explanation_summary directly from pool_lookup RPC result",
    );
  });

  it("Runtime Instant Pool delivery maps explanation_summary into deliver_lead_for_user with ZERO extra DB queries", async () => {
    process.env.NODE_ENV ??= "test";
    process.env.SUPABASE_URL ??= "https://example-project.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test-service-role-key";
    process.env.SUPABASE_JWT_SECRET ??= "test-jwt-secret";
    process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/testdb";
    process.env.ALLOWED_ORIGIN ??= "http://localhost:5173";

    const { supabaseAdmin } = await import("../../lib/supabaseAdmin.js");
    const { lookupAndDeliverFromPool } = await import("../../lib/poolLookup.js");

    const origRpc = (supabaseAdmin as any).rpc;
    const origFrom = (supabaseAdmin as any).from;
    const queriedTables: string[] = [];
    let capturedDeliverPayload: Record<string, any> | null = null;

    (supabaseAdmin as any).rpc = async (fnName: string, args: Record<string, any>) => {
      if (fnName === "pool_lookup") {
        return {
          data: [
            {
              business_id: "biz-pool-1",
              opportunity_score: 76,
              explanation_summary: "Invalid SSL certificate; slow website load (>4s).",
            },
          ],
          error: null,
        };
      }
      if (fnName === "deliver_lead_for_user") {
        capturedDeliverPayload = args;
        return { data: [{ status: "delivered", lead_id: 501 }], error: null };
      }
      return { data: null, error: null };
    };

    (supabaseAdmin as any).from = (table: string) => {
      queriedTables.push(table);
      if (table === "businesses") {
        return {
          select: () => ({
            in: async () => ({
              data: [
                {
                  id: "biz-pool-1",
                  name: "Pool Espresso",
                  niche: "Coffee Shops",
                  category: "Coffee shop",
                  address: "100 Main St, Austin, TX",
                  website: "https://poolespresso.com",
                  email: "hello@poolespresso.com",
                  phone: "+15125550100",
                  instagram: "https://instagram.com/poolespresso",
                  reviews_rating: 4.7,
                  reviews_count: 84,
                  signals: {},
                },
              ],
              error: null,
            }),
          }),
        };
      }
      if (table === "lead_activities") {
        return { insert: async () => ({ error: null }) };
      }
      throw new Error(`Unexpected table query during Instant Pool delivery: ${table}`);
    };

    try {
      const res = await lookupAndDeliverFromPool({
        userId: "user-pool-1",
        region: "United States",
        niche: "Coffee Shops",
        professionSlug: "programming_tech",
        rank: true,
        quantity: 5,
        scrapeJobId: "job-pool-1",
        dailyLimit: 50,
        monthlyLimit: 500,
        channels: [],
      });

      assert.equal(res.delivered.length, 1);
      assert.equal(res.delivered[0].opportunityScore, 76);
      assert.equal(
        queriedTables.includes("business_opportunity_scores"),
        false,
        "Instant Pool must NEVER issue an extra query to business_opportunity_scores",
      );
      assert.equal(
        queriedTables.includes("opportunity_audits"),
        false,
        "Instant Pool must NEVER query opportunity_audits synchronously",
      );
      assert.ok(capturedDeliverPayload, "deliver_lead_for_user RPC must be called");
      assert.equal(capturedDeliverPayload.p_lead_row.opportunity_score, 76);
      assert.equal(
        capturedDeliverPayload.p_lead_row.opportunity_reason,
        "Invalid SSL certificate; slow website load (>4s).",
      );
      assert.equal(capturedDeliverPayload.p_lead_row.opportunity_score_source, "baseline_v2");
    } finally {
      (supabaseAdmin as any).rpc = origRpc;
      (supabaseAdmin as any).from = origFrom;
    }
  });
});

describe("Blocker 2 & 4 — Migration 060 RLS Privacy, Team Access, RPCs & Outreach Alignment", () => {
  const mig060 = fs.readFileSync(
    path.join(REPO_ROOT, "migrations/060_opportunity_intelligence_hardening.sql"),
    "utf8",
  );

  it("enforces strict lead-linked isolation on opportunity_audits and workspace access via mast_can_access_user_data", () => {
    // 1. user_service_profiles: workspace SELECT, owner-only INSERT/UPDATE/DELETE
    assert.ok(mig060.includes("CREATE POLICY user_service_profiles_workspace_select"));
    assert.ok(mig060.includes("USING (public.mast_can_access_user_data(user_id))"));
    assert.ok(mig060.includes("CREATE POLICY user_service_profiles_owner_update"));
    assert.ok(mig060.includes("USING (auth.uid() = user_id)"));

    // 2. business_evidence_snapshots: workspace SELECT, write revoked from authenticated
    assert.ok(mig060.includes("CREATE POLICY business_evidence_snapshots_workspace_select"));
    assert.ok(mig060.includes("REVOKE INSERT, UPDATE, DELETE ON public.business_evidence_snapshots FROM authenticated"));

    // 3. opportunity_audits: MUST require BOTH l.opportunity_audit_id = opportunity_audits.id
    // AND l.business_id = opportunity_audits.business_id AND mast_can_access_user_data(l.user_id)
    assert.ok(mig060.includes("l.opportunity_audit_id = opportunity_audits.id"));
    assert.ok(mig060.includes("l.business_id = opportunity_audits.business_id"));
    assert.ok(mig060.includes("public.mast_can_access_user_data(l.user_id)"));
    assert.ok(mig060.includes("REVOKE INSERT, UPDATE, DELETE ON public.opportunity_audits FROM authenticated"));
  });

  it("extends pool_lookup with explanation_summary and updates deliver_lead_for_user with opportunity columns", () => {
    assert.ok(mig060.includes("explanation_summary text"));
    assert.ok(mig060.includes("s.explanation_summary"));
    assert.ok(mig060.includes("p_lead_row->>'opportunity_reason'"));
    assert.ok(mig060.includes("p_lead_row->>'opportunity_audit_status'"));
    assert.ok(mig060.includes("p_lead_row->>'opportunity_score_source'"));
    // Preserves advisory locks, cooldown, and credit reservation
    assert.ok(mig060.includes("pg_advisory_xact_lock"));
    assert.ok(mig060.includes("try_increment_lead_usage"));
    assert.ok(mig060.includes("business_profession_cooldowns"));
  });

  it("outreach.ts uses canonical workspace-owner-first resolveEffectiveServiceProfile()", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "src/server/routes/outreach.ts"),
      "utf8",
    );
    assert.ok(src.includes("resolveEffectiveServiceProfile"));
    assert.ok(src.includes("workspaceOwnerProfile: ownerServiceProfile"));
  });
});

describe("Blocker 3 — Audit Retry State Machine, Concurrent Claim Guard & SQL NULL Filter", () => {
  const webProfile = buildFreelancerServiceProfile({
    professionSlug: "programming_tech",
    services: ["website_development"],
  });

  it("Attempt 1 transient error resets status to pending; Attempt 2 executes and persists scored result", async () => {
    let auditRow = {
      id: "a-retry-ok",
      status: "pending",
      attempts: 0,
      failure_reason: null as string | null,
      opportunity_score: null as number | null,
    };
    let businessFetchCalls = 0;

    const db = {
      from: (table: string) => {
        if (table === "opportunity_audits") {
          return {
            update: (payload: Record<string, unknown>) => {
              // CAS claim
              if (payload.status === "analyzing") {
                return {
                  eq: () => ({
                    or: () => ({
                      select: () => ({
                        maybeSingle: async () => {
                          if (auditRow.status !== "pending") return { data: null, error: null };
                          auditRow.status = "analyzing";
                          return { data: { id: auditRow.id, attempts: auditRow.attempts }, error: null };
                        },
                      }),
                    }),
                  }),
                };
              }
              return {
                eq: async () => {
                  if (typeof payload.attempts === "number") auditRow.attempts = payload.attempts;
                  if (typeof payload.status === "string") auditRow.status = payload.status;
                  if ("failure_reason" in payload) auditRow.failure_reason = payload.failure_reason as string | null;
                  if ("opportunity_score" in payload) auditRow.opportunity_score = payload.opportunity_score as number | null;
                  return { error: null };
                },
              };
            },
          };
        }
        if (table === "business_evidence_snapshots") {
          return {
            select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
            upsert: async () => ({ error: null }),
          };
        }
        if (table === "businesses") {
          return {
            select: () => ({
              eq: () => ({
                single: async () => {
                  businessFetchCalls += 1;
                  if (businessFetchCalls === 1) {
                    return { data: null, error: new Error("transient connection reset") };
                  }
                  return {
                    data: {
                      id: "b-retry",
                      name: "Retry Bistro",
                      category: "Restaurant",
                      website: "https://retrybistro.com",
                      ssl_valid: false,
                      email: "hello@retrybistro.com",
                      signals: { website_reachable: true },
                    },
                    error: null,
                  };
                },
              }),
            }),
          };
        }
        if (table === "leads") {
          return {
            select: () => ({
              eq: async () => ({
                data: [{ id: 99, user_id: "u1", profession_slug: "programming_tech", service_profile_hash: webProfile.serviceProfileHash }],
                error: null,
              }),
            }),
            update: () => ({ in: async () => ({ error: null }) }),
          };
        }
        return {};
      },
    };

    const deps = {
      db: db as any,
      getBoss: async () => ({}) as any,
      inspectWebsiteSnapshot: async () => ({ reachable: true, hasMobileViewport: false, brokenLinks: [], ctaLabels: [] }) as any,
      isEnabled: () => true,
      useAi: () => false,
      timeoutMs: () => 5000,
    };

    // Attempt 1 throws transient error -> status returns to 'pending' (retryable)
    await assert.rejects(
      () =>
        handleOpportunityAuditJob(
          { auditId: "a-retry-ok", businessId: "b-retry", serviceProfileHash: webProfile.serviceProfileHash, profile: webProfile },
          deps,
        ),
      /transient connection reset/,
    );
    assert.equal(auditRow.status, "pending", "Retryable failure must return audit to pending");
    assert.equal(auditRow.attempts, 1);

    // Attempt 2 claims and succeeds!
    const result2 = await handleOpportunityAuditJob(
      { auditId: "a-retry-ok", businessId: "b-retry", serviceProfileHash: webProfile.serviceProfileHash, profile: webProfile },
      deps,
    );
    assert.ok(result2, "Second attempt must execute instead of returning null");
    assert.equal(result2.auditStatus, "scored");
    assert.equal(auditRow.status, "scored");
    assert.equal(auditRow.attempts, 2);
    assert.ok((auditRow.opportunity_score ?? 0) >= 70);
  });

  it("Exhausted attempts mark audit failed and use SQL NULL-safe lead filter", async () => {
    let auditStatus = "pending";
    let leadOrClause: string | null = null;
    const db = {
      from: (table: string) => {
        if (table === "opportunity_audits") {
          return {
            update: (payload: Record<string, unknown>) => {
              if (payload.status === "analyzing") {
                return {
                  eq: () => ({
                    or: () => ({
                      select: () => ({
                        maybeSingle: async () => ({
                          data: { id: "a-exhaust", attempts: MAX_AUDIT_ATTEMPTS - 1 },
                          error: null,
                        }),
                      }),
                    }),
                  }),
                };
              }
              return {
                eq: async () => {
                  if (typeof payload.status === "string") auditStatus = payload.status;
                  return { error: null };
                },
              };
            },
          };
        }
        if (table === "business_evidence_snapshots") {
          return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
        }
        if (table === "businesses") {
          return { select: () => ({ eq: () => ({ single: async () => ({ data: null, error: new Error("timeout") }) }) }) };
        }
        if (table === "leads") {
          return {
            update: () => ({
              eq: () => ({
                or: async (clause: string) => {
                  leadOrClause = clause;
                  return { error: null };
                },
              }),
            }),
          };
        }
        return {};
      },
    };

    await assert.rejects(
      () =>
        handleOpportunityAuditJob(
          { auditId: "a-exhaust", businessId: "b-x", serviceProfileHash: webProfile.serviceProfileHash, profile: webProfile },
          {
            db: db as any,
            getBoss: async () => ({}) as any,
            inspectWebsiteSnapshot: async () => null as any,
            isEnabled: () => true,
            useAi: () => false,
            timeoutMs: () => 5000,
          },
        ),
      /timeout/,
    );

    assert.equal(auditStatus, "failed");
    assert.equal(
      leadOrClause,
      "opportunity_score_source.is.null,opportunity_score_source.neq.council_v1",
      "Lead failure update must use SQL NULL-safe OR filter",
    );
  });

  it("Concurrent claims execute only once (atomic CAS prevents duplicate execution)", async () => {
    let status = "pending";
    let executionCount = 0;

    const db = {
      from: (table: string) => {
        if (table === "opportunity_audits") {
          return {
            update: (payload: Record<string, unknown>) => {
              if (payload.status === "analyzing") {
                return {
                  eq: () => ({
                    or: () => ({
                      select: () => ({
                        maybeSingle: async () => {
                          if (status !== "pending") return { data: null, error: null };
                          status = "analyzing";
                          return { data: { id: "a-race", attempts: 0 }, error: null };
                        },
                      }),
                    }),
                  }),
                };
              }
              return { eq: async () => ({ error: null }) };
            },
          };
        }
        if (table === "business_evidence_snapshots") {
          return {
            select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
            upsert: async () => ({ error: null }),
          };
        }
        if (table === "businesses") {
          return {
            select: () => ({
              eq: () => ({
                single: async () => {
                  executionCount += 1;
                  return {
                    data: { id: "b-race", name: "Race Cafe", category: "Coffee shop", website: "https://race.com", ssl_valid: false, signals: { website_reachable: true } },
                    error: null,
                  };
                },
              }),
            }),
          };
        }
        return {
          select: () => ({ eq: async () => ({ data: [], error: null }) }),
          update: () => ({ in: async () => ({ error: null }) }),
        };
      },
    };

    const deps = {
      db: db as any,
      getBoss: async () => ({}) as any,
      inspectWebsiteSnapshot: async () => ({ reachable: true }) as any,
      isEnabled: () => true,
      useAi: () => false,
      timeoutMs: () => 5000,
    };

    const [r1, r2] = await Promise.all([
      handleOpportunityAuditJob({ auditId: "a-race", businessId: "b-race", serviceProfileHash: webProfile.serviceProfileHash, profile: webProfile }, deps),
      handleOpportunityAuditJob({ auditId: "a-race", businessId: "b-race", serviceProfileHash: webProfile.serviceProfileHash, profile: webProfile }, deps),
    ]);

    assert.equal(executionCount, 1, "Only one concurrent worker may execute the audit");
    assert.ok((r1 !== null && r2 === null) || (r1 === null && r2 !== null));
  });
});

describe("Scoring Calibration — 6 Required Calibration Scenarios", () => {
  it("1. One weak inferred finding stays Low Opportunity (< 45), never inflated to Moderate/Strong", async () => {
    const ev = buildEvidenceBundle({
      id: "b-weak-inf",
      name: "Established Bakery",
      category: "Bakery",
      website: "https://estbakery.com",
      ssl_valid: true,
      website_is_weak: false,
      load_time_ms: 900,
      reviews_count: 55,
      reviews_rating: 4.5,
      has_photos: true,
      email: "hello@estbakery.com",
      owner_profile: { name: "Jane Doe" },
      signals: { website_reachable: true },
    });
    const pkgProfile = buildFreelancerServiceProfile({
      professionSlug: "graphic_design",
      services: ["packaging_design"],
    });
    const res = await runCouncilAudit(ev, pkgProfile);
    assert.equal(res.auditStatus, "scored");
    assert.ok(
      res.opportunityScore != null && res.opportunityScore < 45,
      `Expected weak inferred finding < 45 (Low Opportunity), got ${res.opportunityScore}`,
    );
  });

  it("2. One strong observed finding yields Strong Opportunity (>= 70)", async () => {
    const ev = buildEvidenceBundle({
      id: "b-strong-obs",
      name: "No SSL Cafe",
      category: "Coffee shop",
      website: "https://nosslcafe.com",
      ssl_valid: false,
      website_is_weak: false,
      load_time_ms: 900,
      email: "hello@nosslcafe.com",
      signals: { website_reachable: true },
    });
    const webProfile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    const res = await runCouncilAudit(ev, webProfile);
    assert.equal(res.auditStatus, "scored");
    assert.ok(
      res.opportunityScore != null && res.opportunityScore >= 70,
      `Expected strong observed finding >= 70, got ${res.opportunityScore}`,
    );
  });

  it("3. Multiple duplicated findings do not inflate the score", () => {
    const ev = buildEvidenceBundle({
      id: "b-dup-cal",
      name: "Dup Cafe",
      website: "https://dupcafe.com",
      ssl_valid: false,
      email: "hi@dupcafe.com",
      signals: { website_reachable: true },
    });
    const profile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    const interpreted = interpretFreelancerProfile(profile);
    const finding = {
      id: "f1",
      criticDomain: "website_ux_conversion" as const,
      opportunityType: "visible_deficiency" as const,
      problemKey: "invalid_ssl",
      claim: "Invalid SSL",
      evidenceRefs: ["ev_website_health"],
      status: "observed" as const,
      severity: 0.85,
      confidence: 0.95,
      businessImpact: 0.85,
      matchedServices: [],
      recommendedSolution: "Fix SSL",
    };

    const r1: CriticResult[] = [{ criticDomain: "website_ux_conversion", outcome: "findings", findings: [finding] }];
    const r3: CriticResult[] = [
      { criticDomain: "website_ux_conversion", outcome: "findings", findings: [finding] },
      { criticDomain: "automation_technical", outcome: "findings", findings: [{ ...finding, id: "f2", criticDomain: "automation_technical" }] },
      { criticDomain: "brand_visual_identity", outcome: "findings", findings: [{ ...finding, id: "f3", criticDomain: "brand_visual_identity" }] },
    ];
    const s1 = scoreAdjudicatedAudit({ adjudication: adjudicateFindings(r1, ev, interpreted), evidence: ev, interpreted, criticsRun: ["website_ux_conversion"] });
    const s3 = scoreAdjudicatedAudit({ adjudication: adjudicateFindings(r3, ev, interpreted), evidence: ev, interpreted, criticsRun: ["website_ux_conversion"] });
    assert.equal(s1.opportunityScore, s3.opportunityScore);
  });

  it("4. Several independent strong observed findings score very high (85..100)", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "b-multi-strong",
        name: "Legacy Diner",
        category: "Restaurant",
        website: "https://legacydiner.wixsite.com/home",
        ssl_valid: false,
        website_is_weak: true,
        load_time_ms: 6200,
        email: "owner@legacydiner.com",
        owner_profile: { name: "Sam Owner" },
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          reachable: true,
          hasMobileViewport: false,
          brokenLinks: ["Order Online"],
          ctaLabels: [],
          heroHeadline: null,
        },
      },
    );
    const webProfile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    const res = await runCouncilAudit(ev, webProfile);
    assert.equal(res.auditStatus, "scored");
    assert.ok(
      res.opportunityScore != null && res.opportunityScore >= 85 && res.opportunityScore <= 100,
      `Expected several strong findings in 85..100, got ${res.opportunityScore}`,
    );
  });

  it("5 & 6. Clean business yields no_opportunity (0); inaccessible website yields insufficient_evidence (null)", async () => {
    const webProfile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });

    const cleanEv = buildEvidenceBundle(
      {
        id: "b-clean2",
        name: "Spotless Coffee",
        category: "Coffee shop",
        website: "https://spotlesscoffee.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 500,
        email: "hi@spotlesscoffee.com",
        signals: { website_reachable: true, tech_stack: { booking: true, ecommerce: "shopify" } },
      },
      { httpSnapshot: { reachable: true, hasMobileViewport: true, brokenLinks: [], ctaLabels: ["Order"] } },
    );
    const cleanRes = await runCouncilAudit(cleanEv, webProfile);
    assert.equal(cleanRes.auditStatus, "no_opportunity");
    assert.equal(cleanRes.opportunityScore, 0);

    const blockedEv = buildEvidenceBundle(
      {
        id: "b-blocked2",
        name: "Blocked Coffee",
        category: "Coffee shop",
        website: "https://blockedcoffee.com",
        signals: { website_reachable: false },
      },
      { httpSnapshot: { reachable: false, statusCode: 403 } },
    );
    const blockedRes = await runCouncilAudit(blockedEv, webProfile);
    assert.equal(blockedRes.auditStatus, "insufficient_evidence");
    assert.equal(blockedRes.opportunityScore, null);
  });
});

describe("Resource Contention — Independent Audit Worker Connection Pool", () => {
  it("standalone opportunityAuditWorker passes PG_BOSS_MAX_CONNECTIONS defaulting to 2 while main queue defaults to 4", () => {
    const workerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "src/workers/opportunityAuditWorker.ts"),
      "utf8",
    );
    const queueSrc = fs.readFileSync(
      path.join(REPO_ROOT, "src/lib/queue.ts"),
      "utf8",
    );
    assert.ok(workerSrc.includes("PG_BOSS_MAX_CONNECTIONS || 2"));
    assert.ok(workerSrc.includes("getBoss({ maxConnections: maxPoolConnections })"));
    assert.ok(queueSrc.includes("PG_BOSS_MAX_CONNECTIONS || 4"));
  });
});
