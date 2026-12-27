import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import {
  DEEP_INVESTIGATION_RUBRIC_VERSION,
  runDeepInvestigation,
  type DeepRawEvidence,
} from "../deepInvestigation.js";
import { buildFreelancerServiceProfile } from "../serviceCatalog.js";

describe("Phase 9 — Deep Opportunity Investigation Quality & Evidence Integrity", () => {
  const webProfile = buildFreelancerServiceProfile({
    professionSlug: "programming_tech",
    services: ["website_development", "ecommerce_development"],
  });

  it("preserves evidenceRefs, source URLs, timestamps, and consultative talking points", async () => {
    const raw: DeepRawEvidence = {
      executionTarget: "desktop",
      business: {
        id: "biz-1",
        leadId: 10,
        name: "Bistro Lumiere",
        category: "Restaurant",
        niche: "Restaurant",
        website: "https://bistrolumiere.example.com",
        email: "hello@bistrolumiere.example.com",
        phone: "+1-555-0199",
        instagram: "bistrolumiere",
      },
      websitePages: [
        {
          url: "https://bistrolumiere.example.com",
          finalUrl: "https://bistrolumiere.example.com/",
          kind: "homepage",
          status: "inspected",
          statusCode: 200,
          https: true,
          loadTimeMs: 4800,
          title: "Bistro Lumiere",
          metaDescription: "French dining",
          heroHeadline: "Welcome to Bistro Lumiere",
          navItems: ["Home", "Menu", "Contact"],
          ctaLabels: ["View Menu", "Call Us"],
          hasMobileViewport: false,
          mobileOverflowX: true,
          hasContactForm: false,
          hasContactLink: true,
          imageCount: 6,
          htmlTextLength: 1400,
        },
        {
          url: "https://bistrolumiere.example.com/menu",
          finalUrl: "https://bistrolumiere.example.com/menu",
          kind: "internal_page",
          status: "inspected",
          statusCode: 200,
          https: true,
          title: "Menu - Bistro Lumiere",
          menuOrServiceMentions: ["Dinner Menu", "Wine List"],
          pricingMentions: ["$28.00"],
          ctaLabels: ["Menu"],
          imageCount: 3,
          htmlTextLength: 900,
        },
      ],
      publicPresence: {
        instagramHandle: "bistrolumiere",
        instagramUrl: "https://www.instagram.com/bistrolumiere/",
        instagramAccessible: true,
        instagramStatus: "inspected",
        instagramFollowers: 820,
        websiteToSocialLinks: [],
      },
      collectedAt: "2026-12-27T01:00:00.000Z",
      durationMs: 2450,
    };

    const result = await runDeepInvestigation({ raw, profile: webProfile });

    assert.equal(result.outcome, "opportunity_identified");
    assert.ok(typeof result.score === "number" && result.score > 0 && result.score <= 100);
    assert.ok(result.findings.length >= 2);
    for (const f of result.findings) {
      assert.ok(f.title.length > 0);
      assert.ok(f.observation.length > 0);
      assert.ok(f.evidence.length > 0);
      assert.ok(f.sourceUrl && f.sourceUrl.startsWith("https://"));
      assert.equal(f.observedAt, "2026-12-27T01:00:00.000Z");
      assert.ok(f.evidenceRefs.length > 0);
      assert.ok(f.recommendedService.length > 0);
      assert.ok(f.suggestedConversationAngle.length > 0);
    }

    assert.ok(result.talkingPoints.length >= 2 && result.talkingPoints.length <= 5);
    assert.equal(result.talkingPoints.length, Math.min(5, result.findings.length));
    for (const tp of result.talkingPoints) {
      assert.ok(tp.evidenceRef.length > 0);
      assert.ok(tp.sourceUrl);
      assert.ok(!/guaranteed|lost revenue|10x/i.test(tp.conversationStarter));
    }
    assert.ok(result.websiteAudit.pagesInspected === 2);
    assert.deepEqual(result.businessOffering.servicesAndProducts, [
      "Dinner Menu",
      "Wine List",
    ]);
  });

  it("never fabricates weaknesses on blocked/unreachable pages and never returns 0/100 for insufficient_evidence", async () => {
    const raw: DeepRawEvidence = {
      executionTarget: "desktop",
      business: {
        id: "biz-blocked",
        leadId: 11,
        name: "Shielded Cafe",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://shielded.example.com",
        instagram: "shieldedcafe",
      },
      websitePages: [
        {
          url: "https://shielded.example.com",
          finalUrl: "https://shielded.example.com",
          kind: "homepage",
          status: "blocked",
          statusCode: 403,
          wafBlocked: true,
          error: "Blocked by automated anti-bot protection",
        },
      ],
      publicPresence: {
        instagramHandle: "shieldedcafe",
        instagramAccessible: false,
        instagramStatus: "blocked",
        instagramNote: "Instagram required login",
      },
    };

    const result = await runDeepInvestigation({ raw, profile: webProfile });

    assert.equal(result.outcome, "insufficient_evidence");
    assert.equal(result.score, null);
    assert.equal(result.findings.length, 0);
    assert.equal(result.talkingPoints.length, 0);
    assert.ok(result.limitations.length >= 2);
    assert.ok(result.unknowns.length >= 2);
  });

  it("never manufactures 5 talking points when only 1 credible finding exists", async () => {
    const raw: DeepRawEvidence = {
      executionTarget: "desktop",
      business: {
        id: "biz-1-finding",
        leadId: 12,
        name: "Clean Studio",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://cleanstudio.example.com",
        email: "info@cleanstudio.example.com",
      },
      websitePages: [
        {
          url: "https://cleanstudio.example.com",
          finalUrl: "https://cleanstudio.example.com/",
          kind: "homepage",
          status: "inspected",
          statusCode: 200,
          https: true,
          loadTimeMs: 900,
          title: "Clean Studio Coffee",
          metaDescription: "Specialty espresso bar",
          heroHeadline: "Clean Studio Coffee",
          ctaLabels: ["Order Online", "Contact"],
          ecommerceTools: ["Square Online"],
          bookingTools: [],
          hasMobileViewport: true,
          mobileOverflowX: true, // ONLY 1 credible observed finding
          hasContactForm: true,
          hasContactLink: true,
          imageCount: 5,
          htmlTextLength: 1200,
        },
      ],
      publicPresence: { instagramStatus: "missing" },
    };

    const result = await runDeepInvestigation({
      raw,
      profile: webProfile,
      // Even if an AI refiner attempts to inject extra talking points with bogus refs, reject extras!
      aiConversationRefiner: async ({ draftTalkingPoints }) => [
        ...draftTalkingPoints,
        {
          id: "bogus",
          topic: "Invented gap",
          observed: "Fake",
          whyItMatters: "Fake",
          conversationStarter: "Fake?",
          relevantService: "Fake",
          evidenceRef: "nonexistent_ref",
          sourceUrl: null,
          confidence: "high",
        },
      ],
    });

    assert.equal(result.findings.length, 1);
    assert.equal(result.talkingPoints.length, 1);
  });

  it("overrides stale discovery load_time_ms with fresh homepage loadTimeMs and differentiates multi-finding scores", async () => {
    const fastSiteFreshTiming: DeepRawEvidence = {
      executionTarget: "desktop",
      business: {
        id: "biz-fast",
        leadId: 201,
        name: "Fast Bakery",
        niche: "Bakery",
        website: "https://fastbakery.example.com",
        load_time_ms: 5200, // Stale discovery latency that would falsely trip > 4.0s
        email: "hello@fastbakery.example.com",
      },
      websitePages: [
        {
          url: "https://fastbakery.example.com",
          finalUrl: "https://fastbakery.example.com/",
          kind: "homepage",
          status: "inspected",
          statusCode: 200,
          https: true,
          loadTimeMs: 1450, // Fresh Playwright DOM latency
          title: "Fast Bakery",
          metaDescription: "Fresh bread and pastries",
          heroHeadline: "Fast Bakery",
          ctaLabels: ["Order Online", "Menu", "Contact"],
          ecommerceTools: ["Shopify"],
          hasMobileViewport: true,
          mobileOverflowX: false,
          hasContactForm: true,
          imageCount: 6,
          htmlTextLength: 1400,
        },
      ],
      publicPresence: { instagramStatus: "missing" },
    };

    const singleFindingSite: DeepRawEvidence = {
      ...fastSiteFreshTiming,
      business: { ...fastSiteFreshTiming.business, id: "biz-1", leadId: 202 },
      websitePages: [
        {
          ...fastSiteFreshTiming.websitePages[0],
          loadTimeMs: 4300,
        },
      ],
    };

    const multiFindingSite: DeepRawEvidence = {
      executionTarget: "desktop",
      business: {
        id: "biz-3",
        leadId: 203,
        name: "Multi Gap Bakery",
        niche: "Bakery",
        website: "https://multigap.example.com",
        email: null,
        phone: "+1-555-0122",
      },
      websitePages: [
        {
          url: "https://multigap.example.com",
          finalUrl: "https://multigap.example.com/",
          kind: "homepage",
          status: "inspected",
          statusCode: 200,
          https: true,
          loadTimeMs: 4300,
          title: "Multi Gap Bakery",
          heroHeadline: "Multi Gap Bakery",
          ctaLabels: ["Menu"],
          ecommerceTools: ["Shopify"],
          hasMobileViewport: true,
          mobileOverflowX: true,
          hasContactForm: false,
          imageCount: 6,
          brokenImagesCount: 2,
          htmlTextLength: 1100,
        },
      ],
      publicPresence: { instagramStatus: "inspected", instagramHandle: "multigapbakery" },
    };

    const fastRes = await runDeepInvestigation({ raw: fastSiteFreshTiming, profile: webProfile });
    assert.ok(!fastRes.findings.some((f) => f.problemKey === "slow_website_load"));
    assert.equal(fastRes.outcome, "no_opportunity");
    assert.equal(fastRes.score, 0);

    const singleRes = await runDeepInvestigation({ raw: singleFindingSite, profile: webProfile });
    const multiRes = await runDeepInvestigation({ raw: multiFindingSite, profile: webProfile });
    assert.equal(singleRes.outcome, "opportunity_identified");
    assert.equal(multiRes.outcome, "opportunity_identified");
    assert.ok(multiRes.findings.length >= 3);
    assert.ok(
      (multiRes.score ?? 0) > (singleRes.score ?? 0),
      `Expected multi-finding site (${multiRes.score}) > single-finding site (${singleRes.score})`,
    );
  });
});

describe("Phase 9 — Server Deep Audit Isolation (Desktop Never Dispatches to Cloud)", () => {
  let server: http.Server;
  let baseUrl: string;
  let origDeps: any;
  let persistedRows: any[] = [];
  let activitiesRows: any[] = [];

  beforeEach(async () => {
    const jwt = (await import("jsonwebtoken")).default;
    const { env } = await import("../../config/env.js");
    const { intelligenceRouter, deepAuditDeps } = await import("../../server/routes/intelligence.js");

    persistedRows = [];
    activitiesRows = [];
    origDeps = { ...deepAuditDeps };

    const mockDb = {
      from(table: string) {
        if (table === "leads") {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: 55,
                      business_id: "biz-55",
                      business_name: "Desktop Cafe",
                      profession_slug: "programming_tech",
                      website: "https://desktopcafe.example.com",
                      email: "owner@desktopcafe.example.com",
                      phone: "+1-555-0100",
                      instagram_handle: "desktopcafe",
                      niche: "Coffee Shop",
                      location: "Austin, TX",
                      opportunity_score: 64,
                      opportunity_audit_status: "scored",
                      opportunity_score_source: "baseline_v2",
                      opportunity_reason: "Baseline discovery reason",
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "businesses") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: "biz-55",
                    name: "Desktop Cafe",
                    category: "Coffee shop",
                    niche: "Coffee Shop",
                    website: "https://desktopcafe.example.com",
                  },
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === "opportunity_audits") {
          return {
            upsert: async (payload: any) => {
              persistedRows.push(payload);
              return { error: null };
            },
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: async () => ({
                      data: persistedRows,
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "lead_activities") {
          return {
            insert: async (payload: any) => {
              activitiesRows.push(payload);
              return { error: null };
            },
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    order: () => ({
                      limit: async () => ({
                        data: activitiesRows,
                        error: null,
                      }),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        return {};
      },
    };

    deepAuditDeps.db = mockDb;
    deepAuditDeps.resolveWorkspaceContext = async (uid: string) => ({
      workspaceOwnerId: uid,
      actorUserId: uid,
      role: "owner",
      isTeamMember: false,
    });
    deepAuditDeps.resolveUserPlanAndProfession = async (uid: string) => ({
      plan: "free",
      professionSlug: "programming_tech",
      workspaceOwnerId: uid,
    });
    deepAuditDeps.loadUserServiceProfile = async () =>
      buildFreelancerServiceProfile({
        professionSlug: "programming_tech",
        services: ["website_development"],
      });
    deepAuditDeps.collectCloudDeepEvidence = async () => {
      throw new Error("CLOUD_CRAWLER_MUST_NOT_RUN_FOR_DESKTOP");
    };

    const app = express();
    app.use(express.json());
    app.use("/v1/intelligence", intelligenceRouter);

    const token = jwt.sign({ sub: "user-1" }, env.SUPABASE_JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: "1h",
    });
    (app as any)._testToken = token;

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        (server as any)._testToken = token;
        resolve();
      });
    });
  });

  afterEach(async () => {
    const { deepAuditDeps } = await import("../../server/routes/intelligence.js");
    Object.assign(deepAuditDeps, origDeps);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("rejects execution_target='desktop' on cloud /run endpoint", async () => {
    const token = (server as any)._testToken;
    const res = await fetch(`${baseUrl}/v1/intelligence/deep-audit/55/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ execution_target: "desktop" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, "desktop_execution_required");
  });

  it("finalizes desktop-local deep audit without touching cloud crawler and keeps discovery summary separate", async () => {
    const token = (server as any)._testToken;
    const res = await fetch(`${baseUrl}/v1/intelligence/deep-audit/55/finalize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        execution_target: "desktop",
        evidence: {
          executionTarget: "desktop",
          business: { id: "biz-55", leadId: 55, name: "Desktop Cafe" },
          websitePages: [
            {
              url: "https://desktopcafe.example.com",
              finalUrl: "https://desktopcafe.example.com/",
              kind: "homepage",
              status: "inspected",
              statusCode: 200,
              https: false,
              hasMobileViewport: false,
              imageCount: 2,
              htmlTextLength: 500,
            },
          ],
          publicPresence: { instagramStatus: "missing" },
        },
      }),
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.deepAudit.executionTarget, "desktop");
    assert.equal(data.deepAudit.outcome, "opportunity_identified");
    assert.equal(persistedRows.length, 1);
    assert.equal(persistedRows[0].rubric_version, DEEP_INVESTIGATION_RUBRIC_VERSION);
    assert.equal(activitiesRows.length, 1);
    assert.equal(activitiesRows[0].type, "deep_audit_completed");

    // Simulate retry with same local evidence + investigationId after a transient failure:
    // must be idempotent and NOT create duplicate opportunity_audits or lead_activities rows!
    const fixedPayload = {
      execution_target: "desktop",
      investigationId: "deep_retry_idempotent_1",
      evidence: {
        executionTarget: "desktop",
        collectedAt: "2026-12-27T01:00:00.000Z",
        business: { id: "biz-55", leadId: 55, name: "Desktop Cafe" },
        websitePages: [
          {
            url: "https://desktopcafe.example.com",
            finalUrl: "https://desktopcafe.example.com/",
            kind: "homepage",
            status: "inspected",
            statusCode: 200,
            https: false,
            hasMobileViewport: false,
            imageCount: 2,
            htmlTextLength: 500,
          },
        ],
        publicPresence: { instagramStatus: "missing" },
      },
    };

    const retry1 = await fetch(`${baseUrl}/v1/intelligence/deep-audit/55/finalize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(fixedPayload),
    });
    assert.equal(retry1.status, 200);
    const activitiesBeforeRetry = activitiesRows.length;

    const retry2 = await fetch(`${baseUrl}/v1/intelligence/deep-audit/55/finalize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(fixedPayload),
    });
    assert.equal(retry2.status, 200);
    assert.equal(activitiesRows.length, activitiesBeforeRetry);

    // GET keeps discoverySummary separate from deepAudit
    const getRes = await fetch(`${baseUrl}/v1/intelligence/deep-audit/55`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(getRes.status, 200);
    const getData = await getRes.json();
    assert.equal(getData.discoverySummary.score, 64);
    assert.equal(getData.discoverySummary.source, "baseline_v2");
    assert.equal(getData.deepAudit.executionTarget, "desktop");
    assert.equal(getData.history.length, 2);
  });
});
