import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PROFESSION_SLUGS } from "../../lib/professions.js";
import {
  buildFreelancerServiceProfile,
  getServicesForProfession,
  interpretFreelancerProfile,
  resolveEffectiveServiceProfile,
} from "../serviceCatalog.js";
import { buildEvidenceBundle } from "../evidenceCollector.js";
import { runCouncilAudit } from "../runner.js";
import { adjudicateFindings } from "../adjudicator.js";
import { scoreAdjudicatedAudit } from "../rubricScorer.js";
import {
  enqueueOpportunityAuditForBusiness,
  handleOpportunityAuditJob,
  scheduleSingleAudit,
} from "../../jobs/opportunityAuditJob.js";
import { backfillLeadsBaselineScores } from "../../scoring/storeOpportunityScores.js";
import { resolveScoreDisplay } from "../../lib/trustPanel.js";
import { leadsToCSV } from "../../lib/leadExport.js";
import type { CriticResult } from "../types.js";
import type { Lead } from "../../lib/api.js";

const REPO_ROOT = path.resolve(process.cwd());

describe("Phase 12 — Zero Synchronous Discovery Impact & Isolation", () => {
  it("1 & 4. No discovery route, worker, or delivery file imports or executes Opportunity Intelligence", () => {
    const discoveryFiles = [
      "src/server/routes/discover.ts",
      "src/discovery/candidatePipeline.ts",
      "src/jobs/discoveryPlanJob.ts",
      "src/server/routes/desktop.ts",
      "src/scraperBridge/deliverLead.ts",
    ];
    for (const relPath of discoveryFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
      assert.equal(
        content.includes("opportunityAuditJob"),
        false,
        `${relPath} must NEVER import opportunityAuditJob`,
      );
      assert.equal(
        content.includes("runCouncilAudit"),
        false,
        `${relPath} must NEVER call runCouncilAudit`,
      );
      assert.equal(
        content.includes("enqueueOpportunityAudit"),
        false,
        `${relPath} must NEVER schedule opportunity audits synchronously`,
      );
    }
  });

  it("5. Background businessProcessingJob schedules opportunity audits ONLY after scoreBusiness()", () => {
    const content = fs.readFileSync(
      path.join(REPO_ROOT, "src/jobs/businessProcessingJob.ts"),
      "utf8",
    );
    const scoreFnIdx = content.indexOf("async function scoreBusiness(");
    const enqueueIdx = content.indexOf("enqueueOpportunityAuditForBusiness(businessId)");
    assert.ok(scoreFnIdx > 0, "scoreBusiness must exist");
    assert.ok(enqueueIdx > scoreFnIdx, "enqueueOpportunityAuditForBusiness must run inside scoreBusiness");
  });

  it("2 & 3. Scheduling degrades cleanly (fail-open) when audit queue is unavailable or feature disabled", async () => {
    const profile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });

    // Disabled feature flag -> instant no-op
    const disabledRes = await enqueueOpportunityAuditForBusiness("biz-1", {
      db: {} as any,
      getBoss: async () => {
        throw new Error("should not be called");
      },
      inspectWebsiteSnapshot: async () => null as any,
      isEnabled: () => false,
      useAi: () => false,
      timeoutMs: () => 5000,
    });
    assert.equal(disabledRes.scheduled, 0);
    assert.equal(disabledRes.skippedReason, "feature_disabled");

    // Queue unavailable (pg-boss throws) -> durable row stays pending, never throws
    const mockDb = {
      from: (table: string) => {
        if (table === "opportunity_audits") {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
                }),
              }),
            }),
            insert: () => ({
              select: () => ({ single: async () => ({ data: { id: "audit-1" }, error: null }) }),
            }),
          };
        }
        return {
          update: () => ({ in: () => ({ is: async () => ({ error: null }) }) }),
        };
      },
    };
    const outcome = await scheduleSingleAudit({
      businessId: "biz-1",
      profile,
      deps: {
        db: mockDb as any,
        getBoss: async () => {
          throw new Error("pg-boss unavailable");
        },
        inspectWebsiteSnapshot: async () => null as any,
        isEnabled: () => true,
        useAi: () => false,
        timeoutMs: () => 5000,
      },
    });
    assert.equal(outcome, "skipped");
  });

  it("6. Duplicate audit prevention skips enqueue when pending/analyzing audit already exists", async () => {
    const profile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    let bossSendCalls = 0;
    const mockDb = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: "existing-audit",
                    status: "pending",
                    last_heartbeat_at: null,
                    expires_at: null,
                  },
                  error: null,
                }),
              }),
            }),
          }),
        }),
      }),
    };
    const outcome = await scheduleSingleAudit({
      businessId: "biz-dup",
      profile,
      deps: {
        db: mockDb as any,
        getBoss: async () => ({ send: async () => { bossSendCalls += 1; } }) as any,
        inspectWebsiteSnapshot: async () => null as any,
        isEnabled: () => true,
        useAi: () => false,
        timeoutMs: () => 5000,
      },
    });
    assert.equal(outcome, "skipped");
    assert.equal(bossSendCalls, 0);
  });
});

describe("Phase 12 — All 12 Focus Areas, Multi-Freelancer Profiles & Cache Invalidation", () => {
  it("supports all 12 canonical focus areas with concrete services and critics", () => {
    for (const slug of PROFESSION_SLUGS) {
      const services = getServicesForProfession(slug);
      assert.ok(services.length >= 2, `Expected >=2 services for ${slug}`);
      const profile = buildFreelancerServiceProfile({ professionSlug: slug });
      const interpreted = interpretFreelancerProfile(profile);
      assert.ok(interpreted.activeCritics.length >= 1, `Expected >=1 critic for ${slug}`);
      assert.ok(Object.keys(interpreted.solvableProblemMap).length >= 1, `Expected solvable problems for ${slug}`);
    }
  });

  it("7. Same business receives different opportunity assessments for different freelancer profiles", async () => {
    const evidence = buildEvidenceBundle(
      {
        id: "biz-same",
        name: "Bistro Lumiere",
        category: "Italian restaurant",
        niche: "Restaurant",
        website: "https://bistrolumiere.com",
        ssl_valid: false,
        website_is_weak: true,
        load_time_ms: 5200,
        has_photos: true,
        reviews_rating: 4.7,
        reviews_count: 140,
        email: "hello@bistrolumiere.com",
        signals: { website_reachable: true, tech_stack: { booking: false, analytics: true } },
      },
      {
        httpSnapshot: {
          reachable: true,
          hasMobileViewport: false,
          brokenLinks: ["Reserve Table"],
          ctaLabels: ["Reserve Table"],
          heroHeadline: "Bistro Lumiere",
          hasVideoOrMedia: true,
          imageCount: 12,
        },
      },
    );

    const webDevProfile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    const photoProfile = buildFreelancerServiceProfile({
      professionSlug: "photography",
      services: ["commercial_food_product_photo"],
    });

    const webAudit = await runCouncilAudit(evidence, webDevProfile);
    const photoAudit = await runCouncilAudit(evidence, photoProfile);

    assert.equal(webAudit.auditStatus, "scored");
    assert.ok((webAudit.opportunityScore ?? 0) >= 65, "Web developer should see strong opportunity");
    assert.equal(photoAudit.auditStatus, "no_opportunity");
    assert.equal(photoAudit.opportunityScore, 0);
  });

  it("8. Different services within the SAME focus area activate different critics and produce different results", async () => {
    const evidence = buildEvidenceBundle(
      {
        id: "biz-tech",
        name: "Dental Care Studio",
        category: "Dental clinic",
        website: "https://dentalcarestudio.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 900,
        reviews_rating: 4.8,
        reviews_count: 95,
        email: "office@dentalcarestudio.com",
        signals: { website_reachable: true, tech_stack: { booking: true, chat: false, analytics: true } },
      },
      {
        httpSnapshot: {
          reachable: true,
          hasMobileViewport: true,
          brokenLinks: [],
          ctaLabels: ["Book Appointment"],
          heroHeadline: "Modern Family Dentistry",
          hasVideoOrMedia: true,
          imageCount: 8,
        },
      },
    );

    const webDev = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    const aiChatbotDev = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["ai_integrations"],
    });

    const webAudit = await runCouncilAudit(evidence, webDev);
    const aiAudit = await runCouncilAudit(evidence, aiChatbotDev);

    assert.notEqual(webDev.serviceProfileHash, aiChatbotDev.serviceProfileHash);
    assert.equal(webAudit.auditStatus, "no_opportunity");
    assert.equal(aiAudit.auditStatus, "scored");
    assert.ok(aiAudit.findings.some((f) => f.problemKey === "missing_live_chat_automation"));
  });

  it("17 & 18. Profile changes and website evidence changes produce new deterministic hashes", () => {
    const p1 = buildFreelancerServiceProfile({
      professionSlug: "digital_marketing",
      services: ["seo"],
    });
    const p2 = buildFreelancerServiceProfile({
      professionSlug: "digital_marketing",
      services: ["seo", "paid_advertising"],
    });
    assert.notEqual(p1.serviceProfileHash, p2.serviceProfileHash);

    const ev1 = buildEvidenceBundle({
      id: "biz-hash",
      name: "Roastery",
      website: "https://roastery.com",
      ssl_valid: false,
      signals: { website_reachable: true },
    });
    const ev2 = buildEvidenceBundle({
      id: "biz-hash",
      name: "Roastery",
      website: "https://roastery.com",
      ssl_valid: true,
      signals: { website_reachable: true },
    });
    assert.notEqual(ev1.evidenceHash, ev2.evidenceHash);

    // Canonical workspace owner profile precedence
    const resolved = resolveEffectiveServiceProfile({
      workspaceOwnerProfile: p1,
      actorProfile: p2,
      leadProfessionSlug: "graphic_design",
    });
    assert.equal(resolved?.serviceProfileHash, p1.serviceProfileHash);
  });
});

describe("Phase 12 — Three Opportunity Types, Verdicts & Adjudication Rules", () => {
  it("9, 10, 11. Independently classifies visible_deficiency, growth_opportunity, and operational_opportunity", async () => {
    const evidence = buildEvidenceBundle(
      {
        id: "biz-all3",
        name: "Prime Salon & Spa",
        category: "Hair salon",
        website: "https://primesalon.com",
        ssl_valid: false,
        reviews_rating: 4.8,
        reviews_count: 110,
        has_photos: true,
        email: "hello@primesalon.com",
        signals: {
          website_reachable: true,
          tech_stack: { booking: false, chat: false, analytics: true },
          growth_signals: { hiring: true, new_location: true },
        },
        raw_data: { multi_location: true },
      },
      {
        httpSnapshot: {
          reachable: true,
          hasMobileViewport: true,
          brokenLinks: [],
          ctaLabels: ["Call Us"],
          heroHeadline: "Prime Salon",
          hasVideoOrMedia: false,
          imageCount: 6,
        },
      },
    );

    const fullProfile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development", "web_applications", "business_automation"],
    });

    const audit = await runCouncilAudit(evidence, fullProfile);
    assert.equal(audit.auditStatus, "scored");
    assert.ok(audit.opportunityTypeBreakdown.visible_deficiency >= 1, "Expected visible_deficiency");
    assert.ok(audit.opportunityTypeBreakdown.growth_opportunity >= 1, "Expected growth_opportunity");
    assert.ok(audit.opportunityTypeBreakdown.operational_opportunity >= 1, "Expected operational_opportunity");
  });

  it("12 & 13. Returns honest no_opportunity vs insufficient_evidence (with null score) when evidence is blocked", async () => {
    // Blocked site + blocked IG -> insufficient_evidence (NEVER a numeric score)
    const blockedEv = buildEvidenceBundle(
      {
        id: "biz-blocked",
        name: "Opaque Bistro",
        category: "Restaurant",
        website: "https://opaquebistro.com",
        instagram: "https://www.instagram.com/opaquebistro/",
        signals: { website_reachable: false, instagram_profile_status: "blocked" },
      },
      { httpSnapshot: { reachable: false, statusCode: 403 } },
    );

    const webProfile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    const socialProfile = buildFreelancerServiceProfile({
      professionSlug: "digital_marketing",
      services: ["social_media_marketing"],
    });

    const webAudit = await runCouncilAudit(blockedEv, webProfile);
    const socialAudit = await runCouncilAudit(blockedEv, socialProfile);

    assert.equal(webAudit.auditStatus, "insufficient_evidence");
    assert.equal(webAudit.opportunityScore, null);
    assert.equal(socialAudit.auditStatus, "insufficient_evidence");
    assert.equal(socialAudit.opportunityScore, null);
  });

  it("14, 15, 16. Rejects hallucinated evidenceRefs, out-of-scope findings, and deduplicates overlapping problemKeys", () => {
    const evidence = buildEvidenceBundle({
      id: "biz-adj",
      name: "Artisan Bakery",
      category: "Bakery",
      website: "https://artisanbakery.com",
      ssl_valid: false,
      email: "hello@artisanbakery.com",
      signals: { website_reachable: true },
    });

    const profile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    const interpreted = interpretFreelancerProfile(profile);

    const fakeCriticResults: CriticResult[] = [
      {
        criticDomain: "website_ux_conversion",
        outcome: "findings",
        findings: [
          // Valid finding #1
          {
            id: "c1:invalid_ssl",
            criticDomain: "website_ux_conversion",
            opportunityType: "visible_deficiency",
            problemKey: "invalid_ssl",
            claim: "SSL invalid",
            evidenceRefs: ["ev_website_health"],
            status: "observed",
            severity: 0.85,
            confidence: 0.95,
            businessImpact: 0.85,
            matchedServices: [],
            recommendedSolution: "Fix SSL",
          },
          // Hallucinated finding (nonexistent evidence ref)
          {
            id: "c1:hallucinated",
            criticDomain: "website_ux_conversion",
            opportunityType: "visible_deficiency",
            problemKey: "broken_cta_links",
            claim: "Imaginary broken checkout",
            evidenceRefs: ["ev_nonexistent_ref"],
            status: "observed",
            severity: 0.9,
            confidence: 0.9,
            businessImpact: 0.9,
            matchedServices: [],
            recommendedSolution: "Fix checkout",
          },
          // Out-of-scope finding (packaging design for a web developer)
          {
            id: "c1:out_of_scope",
            criticDomain: "brand_visual_identity",
            opportunityType: "growth_opportunity",
            problemKey: "retail_packaging_brand_opportunity",
            claim: "Needs packaging",
            evidenceRefs: ["ev_maps_profile"],
            status: "inferred",
            severity: 0.8,
            confidence: 0.8,
            businessImpact: 0.8,
            matchedServices: [],
            recommendedSolution: "Design boxes",
          },
        ],
      },
      // Duplicate finding on the SAME problemKey from a second critic
      {
        criticDomain: "automation_technical",
        outcome: "findings",
        findings: [
          {
            id: "c2:invalid_ssl_dup",
            criticDomain: "automation_technical",
            opportunityType: "visible_deficiency",
            problemKey: "invalid_ssl",
            claim: "Duplicate SSL report",
            evidenceRefs: ["ev_website_health"],
            status: "observed",
            severity: 0.8,
            confidence: 0.85,
            businessImpact: 0.8,
            matchedServices: [],
            recommendedSolution: "Fix SSL",
          },
        ],
      },
    ];

    const adj = adjudicateFindings(fakeCriticResults, evidence, interpreted);
    assert.equal(adj.verdict, "scored");
    assert.equal(adj.acceptedFindings.length, 1);
    assert.equal(adj.deduplicatedCount, 1);
    assert.ok(adj.rejectedFindings.some((r) => r.reason === "missing_or_invalid_evidence_ref"));
    assert.ok(adj.rejectedFindings.some((r) => r.reason === "out_of_scope_for_freelancer_services"));

    // Verify deduplication produces the EXACT same score as a single finding (zero inflation)
    const singleAdj = adjudicateFindings([
      {
        criticDomain: "website_ux_conversion",
        outcome: "findings",
        findings: [fakeCriticResults[0].findings[0]],
      },
    ], evidence, interpreted);
    const sDup = scoreAdjudicatedAudit({ adjudication: adj, evidence, interpreted, criticsRun: ["website_ux_conversion"] });
    const sSingle = scoreAdjudicatedAudit({ adjudication: singleAdj, evidence, interpreted, criticsRun: ["website_ux_conversion"] });
    assert.equal(sDup.opportunityScore, sSingle.opportunityScore);
  });

  it("19. Audit worker persists failure_reason on error and rethrows for pg-boss retry (never swallows)", async () => {
    const profile = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    let persistedFailureStatus: string | null = null;
    let persistedFailureReason: string | null = null;

    const mockDb = {
      from: (table: string) => {
        if (table === "opportunity_audits") {
          return {
            update: (payload: Record<string, unknown>) => {
              if (payload.status === "failed") {
                persistedFailureStatus = String(payload.status);
                persistedFailureReason = String(payload.failure_reason ?? "");
              }
              return {
                eq: () => ({
                  or: () => ({
                    select: () => ({ maybeSingle: async () => ({ data: { id: "a-fail", attempts: 0 }, error: null }) }),
                  }),
                }),
              };
            },
          };
        }
        if (table === "business_evidence_snapshots") {
          return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
        }
        if (table === "businesses") {
          return {
            select: () => ({ eq: () => ({ single: async () => ({ data: null, error: { code: "PGRST116", message: "Row not found" } }) }) }),
          };
        }
        return { update: () => ({ eq: () => ({ or: async () => ({ error: null }) }) }) };
      },
    };

    await assert.rejects(
      () =>
        handleOpportunityAuditJob(
          { auditId: "a-fail", businessId: "biz-missing", serviceProfileHash: profile.serviceProfileHash, profile },
          {
            db: mockDb as any,
            getBoss: async () => ({}) as any,
            inspectWebsiteSnapshot: async () => null as any,
            isEnabled: () => true,
            useAi: () => false,
            timeoutMs: () => 5000,
          },
        ),
      /Business not found/,
    );

    assert.equal(persistedFailureStatus, "failed");
    assert.ok(persistedFailureReason && persistedFailureReason.includes("biz-missing"));
  });
});

describe("Phase 12 — Lead, UI, Baseline Backfill & CSV Export Consistency", () => {
  it("20. Distinguishes Council vs Baseline vs Insufficient Evidence in UI and CSV (zero fabricated numbers)", () => {
    // Verify fabricated 94/78/62 simulation was removed from LeadDetailsDrawer
    const drawerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "src/components/mast/LeadDetailsDrawer.tsx"),
      "utf8",
    );
    assert.equal(drawerSrc.includes("? 94 :"), false, "Fabricated score simulation must be removed");

    assert.equal(
      resolveScoreDisplay(82, { auditStatus: "scored", scoreSource: "council_v1" }).sourceLabel,
      "Council",
    );
    assert.equal(
      resolveScoreDisplay(65, { scoreSource: "baseline_v2" }).sourceLabel,
      "Baseline",
    );
    const insuff = resolveScoreDisplay(75, { auditStatus: "insufficient_evidence", scoreSource: "council_v1" });
    assert.equal(insuff.isScored, false);
    assert.equal(insuff.score, null);
    assert.equal(insuff.label, "—");

    const leads: Lead[] = [
      {
        id: 1,
        businessId: "b-1",
        businessName: "Osteria Roma",
        niche: "Restaurant",
        category: "Italian restaurant",
        status: "new",
        opportunityScore: 84,
        opportunityReason: "Visible deficiency: SSL invalid — matches Website Development.",
        opportunityAuditStatus: "scored",
        opportunityScoreSource: "council_v1",
        recommendedServices: ["Website Development"],
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      {
        id: 2,
        businessId: "b-2",
        businessName: "Blocked Cafe",
        niche: "Coffee Shop",
        category: "Coffee shop",
        status: "new",
        opportunityScore: 55, // even if stale baseline existed, insufficient_evidence must hide numeric score
        opportunityReason: "Insufficient verified public evidence.",
        opportunityAuditStatus: "insufficient_evidence",
        opportunityScoreSource: "council_v1",
        recommendedServices: [],
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
    ];

    const csv = leadsToCSV(leads);
    const lines = csv.split("\n");
    const parseRow = (line: string) => line.split('","').map((c) => c.replace(/^"|"$/g, ""));
    const headers = parseRow(lines[0]);
    const r1 = parseRow(lines[1]);
    const r2 = parseRow(lines[2]);
    const col = (r: string[], name: string) => r[headers.indexOf(name)];

    assert.equal(col(r1, "Opportunity Score"), "84");
    assert.equal(col(r1, "Opportunity Audit Status"), "scored");
    assert.equal(col(r1, "Score Source"), "council_v1");
    assert.equal(col(r1, "Recommended Services"), "Website Development");

    assert.equal(col(r2, "Opportunity Score"), "");
    assert.equal(col(r2, "Opportunity Audit Status"), "insufficient_evidence");
  });

  it("baseline backfill populates live leads without ever overwriting an existing council_v1 verdict", async () => {
    const updates: Array<{ id: number; payload: Record<string, unknown> }> = [];
    const mockDb = {
      from: () => ({
        select: () => ({
          eq: async () => ({
            data: [
              { id: 10, profession_slug: "programming_tech", opportunity_score_source: null },
              { id: 11, profession_slug: "programming_tech", opportunity_score_source: "council_v1" },
            ],
            error: null,
          }),
        }),
        update: (payload: Record<string, unknown>) => ({
          eq: async (_col: string, id: number) => {
            updates.push({ id, payload });
            return { error: null };
          },
        }),
      }),
    };

    const count = await backfillLeadsBaselineScores(
      "biz-1",
      {
        business_id: "biz-1",
        is_disqualified: false,
        health_score: 70,
        universal_breakdown: {},
        profession_scores: {
          programming_tech: {
            score: 72.4,
            breakdown: {},
            summary: "Surfaced mainly for: website, automation & tooling.",
            reasons: [],
          },
        },
      },
      mockDb,
    );

    assert.equal(count, 1);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].id, 10);
    assert.equal(updates[0].payload.opportunity_score, 72);
    assert.equal(updates[0].payload.opportunity_score_source, "baseline_v2");
  });
});
