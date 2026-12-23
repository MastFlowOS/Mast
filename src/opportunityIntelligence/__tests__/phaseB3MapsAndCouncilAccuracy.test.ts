import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildEvidenceBundle } from "../evidenceCollector.js";
import { runCouncilAudit } from "../runner.js";
import { buildFreelancerServiceProfile } from "../serviceCatalog.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..", "..");

const devProfile = buildFreelancerServiceProfile({
  professionSlug: "programming_tech",
  services: ["Website Development", "Mobile Applications", "Business Automation", "AI"],
});

describe("Phase B PR 3 — Maps Failure Isolation & Council Accuracy", () => {
  describe("1. Maps Failure Isolation Wiring", () => {
    it("observeTerminalPlan never terminates plan on transient DB error or null row", () => {
      const src = readFileSync(path.join(repoRoot, "src", "jobs", "discoveryPlanJob.ts"), "utf8");
      const start = src.indexOf("const observeTerminalPlan = async");
      const body = src.slice(start, start + 700);
      assert.match(body, /if\s*\(error\s*\|\|\s*!data\)\s*\{/);
      assert.match(body, /return lastTerminalReason;/);
    });
  });

  describe("2. Council Accuracy — False-Positive Elimination", () => {
    it("empty DOM (imageCount=0, heroHeadline=null, ctaLabels=[]) does NOT emit missing_primary_cta", async () => {
      const ev = buildEvidenceBundle({
        id: "biz-empty-dom",
        name: "JS Shell Cafe",
        category: "Coffee shop",
        website: "https://jsshellcafe.io",
        signals: { tech_stack: { cms: "Wix" } },
      }, {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          hasMobileViewport: true,
          ctaLabels: [],
          imageCount: 0,
          heroHeadline: null,
          htmlTextLength: 50,
          isJsShell: true,
        },
      });
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.findings.some((f) => f.problemKey === "missing_primary_cta"), false);
      assert.equal(res.auditStatus, "insufficient_evidence");
    });

    it("existing ordering/waitlist/delivery CTAs suppress missing_online_booking & missing_online_ordering", async () => {
      const ev = buildEvidenceBundle({
        id: "biz-has-order",
        name: "Yolk & Bird Bistro",
        category: "Breakfast restaurant",
        website: "https://yolkbird.io",
        reviews_count: 150,
        reviews_rating: 4.5,
        signals: { tech_stack: { cms: "WordPress", booking: false } },
      }, {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          hasMobileViewport: true,
          ctaLabels: ["Order Online", "Join the Waitlist", "Take Out + Delivery"],
          imageCount: 10,
          heroHeadline: "Brunch & Coffee",
          htmlTextLength: 800,
        },
      });
      assert.equal(ev.facts.hasOrderingCapability, true);
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.findings.some((f) => f.problemKey === "missing_online_booking"), false);
      assert.equal(res.findings.some((f) => f.problemKey === "missing_online_ordering"), false);
      assert.equal(res.auditStatus, "no_opportunity");
    });

    it("DoorDash / Grubhub CTAs suppress missing_online_ordering", async () => {
      const ev = buildEvidenceBundle({
        id: "biz-doordash",
        name: "MILAVA",
        category: "Dessert shop",
        website: "https://milava.io",
        reviews_count: 120,
        reviews_rating: 4.7,
        signals: { tech_stack: {} },
      }, {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          hasMobileViewport: true,
          ctaLabels: ["Menu", "Order on DoorDash", "Order on Grubhub"],
          imageCount: 3,
          heroHeadline: "Coffee & Desserts",
          htmlTextLength: 500,
        },
      });
      assert.equal(ev.facts.hasOrderingCapability, true);
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.findings.some((f) => f.problemKey === "missing_online_ordering"), false);
      assert.equal(res.auditStatus, "no_opportunity");
    });

    it("outdated copyright (2015) + missing meta description alone does NOT emit outdated_site_copyright", async () => {
      const ev = buildEvidenceBundle({
        id: "biz-loba",
        name: "Loba Pastry + Coffee",
        category: "Coffee shop",
        website: "https://lobapastry.io",
        ssl_valid: true,
        load_time_ms: 450,
        seo: { has_title: true, has_meta_description: false },
        signals: { tech_stack: { cms: "Squarespace", ecommerce: "Squarespace" } },
      }, {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          hasMobileViewport: true,
          ctaLabels: ["Cart 0", "Hours & Location"],
          imageCount: 42,
          heroHeadline: "Loba Pastry",
          copyrightYear: 2015,
          htmlTextLength: 900,
        },
      });
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.findings.some((f) => f.problemKey === "outdated_site_copyright"), false);
      assert.equal(res.auditStatus, "no_opportunity");
    });

    it("unreachable and WAF-blocked websites return insufficient_evidence with null score", async () => {
      for (const snap of [
        { checked: true, reachable: false, error: "ETIMEDOUT" },
        { checked: true, reachable: false, statusCode: 403, wafBlocked: true },
      ]) {
        const ev = buildEvidenceBundle(
          { id: "biz-unreach", name: "Blocked Cafe", category: "Coffee shop", website: "https://blocked.io" },
          { httpSnapshot: snap },
        );
        const res = await runCouncilAudit(ev, devProfile);
        assert.equal(res.auditStatus, "insufficient_evidence");
        assert.equal(res.opportunityScore, null);
      }
    });

    it("genuine missing_mobile_viewport on a rendered website still classifies as scored", async () => {
      const ev = buildEvidenceBundle({
        id: "biz-valid-opp",
        name: "New York Bagel Cafe",
        category: "Bagel shop",
        website: "https://nybcafe.io",
        signals: { tech_stack: { cms: "WordPress" } },
      }, {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          hasMobileViewport: false,
          ctaLabels: ["Order Now"],
          imageCount: 8,
          heroHeadline: "Fresh Bagels",
          htmlTextLength: 700,
        },
      });
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "scored");
      assert.ok(res.findings.some((f) => f.problemKey === "missing_mobile_viewport"));
    });
  });
});
