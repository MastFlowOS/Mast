import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { evaluateNicheRelevance } from "../../lib/nicheRelevance.js";
import { buildEvidenceBundle } from "../evidenceCollector.js";
import { runCouncilAudit } from "../runner.js";
import { buildFreelancerServiceProfile } from "../serviceCatalog.js";

const devProfile = buildFreelancerServiceProfile({
  professionSlug: "programming_tech",
  services: ["Website Development", "E-Commerce", "Mobile Applications", "Business Automation", "AI"],
});

describe("Phase 3 — Opportunity Intelligence Council Accuracy Hardening", () => {
  describe("1. Historical Production False-Positive Replays (Dec 23 Run)", () => {
    it("Case 1: Tribeca Finest Marketplace (Allset external ordering) is NOT flagged for missing_online_ordering or missing_primary_cta", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "prod-tribeca",
          name: "Tribeca Finest Marketplace",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://allsetnow.com/restaurant/tribeca-finest-market-place-2494?referral=5TRIBECABAGELS",
          reviews_count: 145,
          rating: 4.5,
          signals: {
            tech_stack: { cms: "Next.js", analytics: true, booking: false },
          },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 450,
            imageCount: 6,
            heroHeadline: "Tribeca Finest Marketplace",
            ctaLabels: [],
            title: "Tribeca Finest Marketplace | Order on Allset",
            metaDescription: "Order coffee and food pickup online with Allset.",
            isJsShell: false,
          },
        },
      );

      assert.equal(ev.facts.hasOrderingCapability, true);
      assert.equal(ev.facts.techEcommerce, "Allset");

      const audit = await runCouncilAudit(ev, devProfile);
      const keys = audit.findings.map((f) => f.problemKey);
      assert.ok(!keys.includes("missing_online_ordering"), `Unexpected missing_online_ordering: ${keys}`);
      assert.ok(!keys.includes("missing_primary_cta"), `Unexpected missing_primary_cta: ${keys}`);
      assert.equal(audit.auditStatus, "no_opportunity");
    });

    it("Case 2: Gnarwhal Coffee Co. (Squarespace + Toast + contact link) is NOT flagged for missing_primary_cta", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "prod-gnarwhal",
          name: "Gnarwhal Coffee Co.",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://gnarwhalcoffee.com",
          reviews_count: 210,
          rating: 4.8,
          signals: {
            tech_stack: { cms: "Squarespace", ecommerce: "Toast", analytics: true, booking: false },
          },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 780,
            imageCount: 10,
            heroHeadline: "Gnarwhal Coffee Co.",
            ctaLabels: [],
            hasContactLink: true,
            contactFormUrl: "https://gnarwhalcoffee.com/events",
            ecommerceTools: ["Toast"],
            title: "Gnarwhal Coffee Co.",
            metaDescription: "Specialty coffee and espresso in Chicago.",
            isJsShell: false,
          },
        },
      );

      assert.equal(ev.facts.hasOrderingCapability, true);
      assert.equal(ev.facts.hasContactLink, true);

      const audit = await runCouncilAudit(ev, devProfile);
      const keys = audit.findings.map((f) => f.problemKey);
      assert.ok(!keys.includes("missing_primary_cta"), `Unexpected missing_primary_cta: ${keys}`);
      assert.equal(audit.auditStatus, "no_opportunity");
    });

    it("Case 3: Paper Tiger Cafe (Squarespace + contact link) is NOT flagged for missing_primary_cta", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "prod-paper-tiger",
          name: "Paper Tiger Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://papertigercafe.com",
          reviews_count: 95,
          rating: 4.7,
          signals: {
            tech_stack: { cms: "Squarespace", analytics: true, booking: false },
          },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 650,
            imageCount: 8,
            heroHeadline: "Paper Tiger Cafe",
            ctaLabels: [],
            hasContactLink: true,
            contactFormUrl: "https://papertigercafe.com/contact",
            title: "Paper Tiger Cafe",
            metaDescription: "Neighborhood coffee shop and cafe.",
            isJsShell: false,
          },
        },
      );

      const audit = await runCouncilAudit(ev, devProfile);
      const keys = audit.findings.map((f) => f.problemKey);
      assert.ok(!keys.includes("missing_primary_cta"), `Unexpected missing_primary_cta: ${keys}`);
      assert.equal(audit.auditStatus, "no_opportunity");
    });

    it("Case 4: Santee Studios (Photography studio in Coffee Shop run) is rejected by niche relevance and scored 0 / no_opportunity", async () => {
      const relevance = evaluateNicheRelevance("Coffee Shop", "Photography studio", "Santee Studios");
      assert.equal(relevance.status, "mismatch");

      const ev = buildEvidenceBundle(
        {
          id: "prod-santee",
          name: "Santee Studios",
          category: "Photography studio",
          niche: "Coffee Shop",
          website: "https://santeestudios.com",
          reviews_count: 64,
          rating: 4.9,
          signals: {
            tech_stack: { cms: "WordPress", booking: false, analytics: true },
          },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 700,
            imageCount: 12,
            heroHeadline: "Santee Studios",
            ctaLabels: ["Book Session"],
            title: "Santee Studios",
            metaDescription: "Commercial photography studio.",
            isJsShell: false,
          },
        },
      );

      const audit = await runCouncilAudit(ev, devProfile);
      assert.equal(audit.auditStatus, "no_opportunity");
      assert.equal(audit.opportunityScore, 0);
      assert.equal(audit.findings.length, 0);
    });
  });

  describe("2. Broader Council Accuracy Benchmark", () => {
    it("External ordering URLs (DoorDash, Uber Eats, Grubhub, Toast) set hasOrderingCapability=true", async () => {
      const platforms: Array<[string, string]> = [
        ["https://www.doordash.com/store/sample-cafe-123/", "DoorDash"],
        ["https://www.ubereats.com/store/sample-cafe/abc", "Uber Eats"],
        ["https://www.grubhub.com/restaurant/sample-cafe/456", "Grubhub"],
        ["https://order.toasttab.com/online/sample-cafe", "Toast"],
      ];

      for (const [url, expectedLabel] of platforms) {
        const ev = buildEvidenceBundle(
          {
            id: `ext-${expectedLabel}`,
            name: "Sample Cafe",
            category: "Coffee shop",
            niche: "Coffee Shop",
            website: url,
            reviews_count: 120,
            rating: 4.5,
            signals: { tech_stack: { cms: "Next.js", analytics: true } },
          },
          {
            httpSnapshot: {
              checked: true,
              reachable: true,
              statusCode: 200,
              hasMobileViewport: true,
              imageCount: 4,
              heroHeadline: "Sample Cafe",
              ctaLabels: [],
              isJsShell: false,
            },
          },
        );
        assert.equal(ev.facts.hasOrderingCapability, true);
        assert.equal(ev.facts.techEcommerce, expectedLabel);
        const audit = await runCouncilAudit(ev, devProfile);
        assert.ok(!audit.findings.some((f) => f.problemKey === "missing_online_ordering"));
        assert.ok(!audit.findings.some((f) => f.problemKey === "missing_primary_cta"));
      }
    });

    it("Existing booking (bookingTools / Reserve CTA) suppresses missing_online_booking and missing_primary_cta", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "bench-booking",
          name: "Bistro Lumiere",
          category: "French restaurant",
          niche: "Restaurant",
          website: "https://bistrolumiere.example",
          reviews_count: 180,
          rating: 4.6,
          signals: { tech_stack: { cms: "Squarespace", analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 600,
            imageCount: 10,
            heroHeadline: "Bistro Lumiere",
            ctaLabels: ["Reserve a Table"],
            bookingTools: ["OpenTable"],
            title: "Bistro Lumiere",
            metaDescription: "Classic French dining.",
            isJsShell: false,
          },
        },
      );

      assert.equal(ev.facts.techBooking, true);
      const audit = await runCouncilAudit(ev, devProfile);
      assert.ok(!audit.findings.some((f) => f.problemKey === "missing_online_booking"));
      assert.ok(!audit.findings.some((f) => f.problemKey === "missing_primary_cta"));
    });

    it("Empty DOM / JS shell never emits missing_primary_cta", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "bench-js-shell",
          name: "Modern Roasters",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://modernroasters.example",
          reviews_count: 80,
          rating: 4.4,
          signals: { tech_stack: { cms: "Next.js", analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 2,
            heroHeadline: "Modern Roasters",
            ctaLabels: [],
            isJsShell: true,
            title: "Modern Roasters",
            metaDescription: "Specialty coffee.",
          },
        },
      );

      const audit = await runCouncilAudit(ev, devProfile);
      assert.ok(!audit.findings.some((f) => f.problemKey === "missing_primary_cta"));
    });

    it("Unreachable website stays insufficient_evidence with null opportunityScore", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "bench-unreachable",
          name: "Offline Coffee",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://offlinecoffee.example",
          reviews_count: 75,
          rating: 4.4,
          signals: {},
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: false,
            error: "ECONNREFUSED",
          },
        },
      );

      const audit = await runCouncilAudit(ev, devProfile);
      assert.equal(audit.auditStatus, "insufficient_evidence");
      assert.equal(audit.opportunityScore, null);
    });

    it("Genuine missing_primary_cta on static HTML site with no conversion path is still detected", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "bench-genuine-no-cta",
          name: "Static Coffee House",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://staticcoffee.example",
          reviews_count: 90,
          rating: 4.3,
          signals: { tech_stack: { cms: "WordPress", booking: false, analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 900,
            imageCount: 5,
            heroHeadline: "Welcome to Static Coffee House",
            ctaLabels: [],
            hasContactForm: false,
            hasContactLink: false,
            title: "Static Coffee House",
            metaDescription: "Coffee and pastries served daily.",
            isJsShell: false,
          },
        },
      );

      const audit = await runCouncilAudit(ev, devProfile);
      assert.equal(audit.auditStatus, "scored");
      assert.ok(audit.findings.some((f) => f.problemKey === "missing_primary_cta"));
    });

    it("Genuine missing_online_booking on sit-down restaurant without booking is still detected", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "bench-genuine-no-booking",
          name: "Trattoria Bella",
          category: "Italian restaurant",
          niche: "Restaurant",
          website: "https://trattoriabella.example",
          reviews_count: 140,
          rating: 4.6,
          signals: { tech_stack: { cms: "WordPress", booking: false, analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 850,
            imageCount: 8,
            heroHeadline: "Trattoria Bella",
            ctaLabels: ["View Menu"],
            title: "Trattoria Bella",
            metaDescription: "Authentic Italian dining.",
            isJsShell: false,
          },
        },
      );

      const audit = await runCouncilAudit(ev, devProfile);
      assert.equal(audit.auditStatus, "scored");
      assert.ok(audit.findings.some((f) => f.problemKey === "missing_online_booking"));
    });
  });

  describe("3. Coffee Shop Niche Relevance Regression Matrix", () => {
    it("allows pure Coffee Shop categories and rejects non-coffee categories", () => {
      const shouldMatch = ["Cafe", "Coffee roastery", "Coffee shop", "Espresso bar", "Coffee stand"];
      for (const cat of shouldMatch) {
        const res = evaluateNicheRelevance("Coffee Shop", cat, "Example Place");
        assert.notEqual(res.status, "mismatch", `Expected ${cat} NOT to mismatch Coffee Shop`);
      }

      const shouldMismatch = [
        "Photography studio",
        "Social club",
        "Wine bar",
        "Italian restaurant",
        "Retail store",
        "Bakery",
        "Breakfast restaurant",
        "Botanical garden",
        "Distillery",
      ];
      for (const cat of shouldMismatch) {
        const res = evaluateNicheRelevance("Coffee Shop", cat, "Example Place");
        assert.equal(res.status, "mismatch", `Expected ${cat} to mismatch Coffee Shop, got ${res.status}`);
      }
    });
  });
});
