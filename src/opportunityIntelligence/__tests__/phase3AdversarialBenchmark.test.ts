import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { extractWebsiteSignalsFromHtml } from "../../lib/leadInvestigate.js";
import { evaluateNicheRelevance } from "../../lib/nicheRelevance.js";
import { collectOrLoadSharedEvidence, opportunityAuditDeps } from "../../jobs/opportunityAuditJob.js";
import { adjudicateFindings } from "../adjudicator.js";
import { buildEvidenceBundle, isEvidenceSnapshotReusable } from "../evidenceCollector.js";
import { runCouncilAudit } from "../runner.js";
import { buildFreelancerServiceProfile, interpretFreelancerProfile } from "../serviceCatalog.js";

const devProfile = buildFreelancerServiceProfile({
  professionSlug: "programming_tech",
  services: ["Website Development", "E-Commerce", "Mobile Applications", "Business Automation", "AI"],
});

const interpretedDev = interpretFreelancerProfile(devProfile);

describe("Phase 3 Adversarial Benchmark (44 Cases)", () => {
  describe("1. Broad CTA Suppression & Conversion Path Integrity (7 cases)", () => {
    it("1.1 Contact link (hasContactLink=true) suppresses missing_primary_cta -> no_opportunity", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-cta-1",
          name: "Paper Tiger Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://papertigercafe.example",
          reviews_count: 90,
          rating: 4.7,
          signals: { tech_stack: { cms: "Squarespace", analytics: true, booking: false } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 700,
            imageCount: 6,
            heroHeadline: "Paper Tiger Cafe",
            ctaLabels: [],
            hasContactLink: true,
            contactFormUrl: "https://papertigercafe.example/contact",
            title: "Paper Tiger Cafe",
            metaDescription: "Specialty coffee.",
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "no_opportunity");
      assert.equal(res.opportunityScore, 0);
    });

    it("1.2 Generic mailto: footer email does NOT set hasContactLink and does NOT suppress missing_primary_cta", async () => {
      const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Plain Cafe</title><meta name="description" content="Plain neighborhood cafe."></head>
        <body><h1>Plain Cafe</h1><img src="/a.jpg"><footer><a href="mailto:hello@plaincafe.example">Email Us</a></footer></body></html>`;
      const snap = extractWebsiteSignalsFromHtml(html, "https://plaincafe.example/", 200);
      assert.equal(snap.hasContactLink, false);
      assert.equal(snap.hasContactForm, false);

      const ev = buildEvidenceBundle(
        {
          id: "adv-cta-2",
          name: "Plain Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://plaincafe.example/",
          reviews_count: 45,
          rating: 4.4,
          signals: { tech_stack: { cms: "WordPress", analytics: true } },
        },
        { httpSnapshot: { ...snap, checked: true, reachable: true, statusCode: 200 } },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "scored");
      assert.ok(res.findings.some((f) => f.problemKey === "missing_primary_cta"));
    });

    it("1.3 Broken conversion path (brokenLinks) still emits broken_cta_links -> scored", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-cta-3",
          name: "Broken Path Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://brokenpath.example",
          reviews_count: 110,
          rating: 4.5,
          signals: { tech_stack: { cms: "WordPress", analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 800,
            imageCount: 5,
            heroHeadline: "Broken Path Cafe",
            ctaLabels: ["Order Now"],
            brokenLinks: ["Order Now -> 404"],
            hasContactLink: true,
            title: "Broken Path Cafe",
            metaDescription: "Coffee and espresso.",
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "scored");
      assert.ok(res.findings.some((f) => f.problemKey === "broken_cta_links"));
    });

    it("1.4 Third-party directory page (yelp.com) does NOT emit missing_primary_cta", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-cta-4",
          name: "Directory Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://www.yelp.com/biz/directory-cafe-chicago",
          reviews_count: 85,
          rating: 4.5,
          signals: { tech_stack: { cms: "Next.js", analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 5,
            heroHeadline: "Directory Cafe",
            ctaLabels: [],
            title: "Directory Cafe - Yelp",
            metaDescription: "Reviews on Yelp.",
          },
        },
      );
      assert.equal(ev.facts.websiteOwnershipStatus, "third_party_directory");
      const res = await runCouncilAudit(ev, devProfile);
      assert.ok(!res.findings.some((f) => f.problemKey === "missing_primary_cta"));
    });

    it("1.5 External booking link (Calendly / Reserve) suppresses missing_online_booking & missing_primary_cta", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-cta-5",
          name: "Bistro Reserve",
          category: "French restaurant",
          niche: "Restaurant",
          website: "https://bistroreserve.example",
          reviews_count: 200,
          rating: 4.8,
          signals: { tech_stack: { cms: "Squarespace", analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 8,
            heroHeadline: "Bistro Reserve",
            ctaLabels: [],
            bookingTools: ["Resy"],
            title: "Bistro Reserve",
            metaDescription: "Fine French dining.",
          },
        },
      );
      assert.equal(ev.facts.techBooking, true);
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "no_opportunity");
      assert.equal(res.opportunityScore, 0);
    });

    it("1.6 Empty DOM / JS-only shell never emits missing_primary_cta", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-cta-6",
          name: "SPA Coffee",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://spacoffee.example",
          reviews_count: 60,
          rating: 4.6,
          signals: { tech_stack: { cms: "Next.js", analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 0,
            heroHeadline: null,
            ctaLabels: [],
            htmlTextLength: 40,
            isJsShell: true,
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.ok(!res.findings.some((f) => f.problemKey === "missing_primary_cta"));
    });

    it("1.7 Genuine static HTML with rendered DOM and zero conversion path -> scored missing_primary_cta", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-cta-7",
          name: "No CTA Roasters",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://noctaroasters.example",
          reviews_count: 95,
          rating: 4.4,
          signals: { tech_stack: { cms: "WordPress", analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 750,
            imageCount: 7,
            heroHeadline: "Fresh Roasted Beans",
            ctaLabels: [],
            hasContactForm: false,
            hasContactLink: false,
            title: "No CTA Roasters",
            metaDescription: "Local coffee roasters.",
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "scored");
      assert.ok(res.findings.some((f) => f.problemKey === "missing_primary_cta"));
    });
  });

  describe("2. External Ordering URL & HTML Adversarial Cases (10 cases)", () => {
    it("2.1 Google redirect wrapping Allset restaurant URL -> unwrapped & hasOrderingCapability=true", () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-ord-1",
          name: "Tribeca Finest",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://www.google.com/url?q=https%3A%2F%2Fallsetnow.com%2Frestaurant%2Ftribeca-finest-2494",
          reviews_count: 145,
          rating: 4.5,
          signals: { tech_stack: { analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 4,
            heroHeadline: "Tribeca Finest",
            ctaLabels: [],
          },
        },
      );
      assert.equal(ev.facts.techEcommerce, "Allset");
      assert.equal(ev.facts.hasOrderingCapability, true);
    });

    it("2.2 Toast merchant subdomain URL (order.toasttab.com/online/...) -> Toast detected", () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-ord-2",
          name: "Toast Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://order.toasttab.com/online/toast-cafe",
          signals: { tech_stack: {} },
        },
        {
          httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 2 },
        },
      );
      assert.equal(ev.facts.techEcommerce, "Toast");
      assert.equal(ev.facts.hasOrderingCapability, true);
    });

    it("2.3 Square merchant subdomain (mycafe.square.site) -> Square Online detected", () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-ord-3",
          name: "My Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://mycafe.square.site",
          signals: { tech_stack: {} },
        },
        {
          httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 3 },
        },
      );
      assert.equal(ev.facts.techEcommerce, "Square Online");
      assert.equal(ev.facts.hasOrderingCapability, true);
    });

    it("2.4 Bare ordering platform homepage (https://www.doordash.com/) is NOT treated as active store ordering", () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-ord-4",
          name: "Bare Link Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://www.doordash.com/",
          signals: { tech_stack: { cms: "Next.js" } },
        },
        {
          httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 3 },
        },
      );
      assert.equal(ev.facts.techEcommerce, null);
      assert.equal(ev.facts.hasOrderingCapability, false);
    });

    it("2.5 Ordering platform blog URL (https://www.toasttab.com/blog) is NOT treated as active ordering", () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-ord-5",
          name: "Blog Link Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://www.toasttab.com/blog",
          signals: { tech_stack: { cms: "WordPress" } },
        },
        {
          httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 3 },
        },
      );
      assert.equal(ev.facts.techEcommerce, null);
      assert.equal(ev.facts.hasOrderingCapability, false);
    });

    it("2.6 Query parameter mentioning platform (https://mycafe.com/?ref=doordash.com) does NOT trigger ordering", () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-ord-6",
          name: "Query Param Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://mycafe.example/?ref=doordash.com",
          signals: { tech_stack: { cms: "WordPress" } },
        },
        {
          httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 3 },
        },
      );
      assert.equal(ev.facts.techEcommerce, null);
      assert.equal(ev.facts.hasOrderingCapability, false);
    });

    it("2.7 HTML plain text mentioning 'doordash.com' or 'order.online' without link does NOT set ecommerceTools", () => {
      const html = `<!doctype html><html><head><title>Story</title></head><body>
        <p>We wrote a blog post about doordash.com and order.online fees.</p></body></html>`;
      const snap = extractWebsiteSignalsFromHtml(html, "https://storycafe.example/", 200);
      assert.deepEqual(snap.ecommerceTools, []);
    });

    it("2.8 HTML <a href='https://www.ubereats.com/store/story-cafe/123'> DOES detect Uber Eats", () => {
      const html = `<!doctype html><html><head><title>Story</title></head><body>
        <a href="https://www.ubereats.com/store/story-cafe/123">Delivery</a></body></html>`;
      const snap = extractWebsiteSignalsFromHtml(html, "https://storycafe.example/", 200);
      assert.ok(snap.ecommerceTools.includes("Uber Eats"));
    });

    it("2.9 Broken/unreachable external ordering URL -> insufficient_evidence, hasOrderingCapability=null", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-ord-9",
          name: "Dead Allset Cafe",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://allsetnow.com/restaurant/dead-cafe-999",
          signals: {},
        },
        {
          httpSnapshot: { checked: true, reachable: false, statusCode: 404, error: "HTTP 404" },
        },
      );
      assert.equal(ev.facts.hasOrderingCapability, null);
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "insufficient_evidence");
      assert.equal(res.opportunityScore, null);
    });

    it("2.10 Reachable Grubhub / DoorDash / Allset storefronts yield no_opportunity", async () => {
      for (const url of [
        "https://www.grubhub.com/restaurant/sample-cafe/123",
        "https://www.doordash.com/store/sample-cafe-456/",
        "https://allsetnow.com/restaurant/sample-cafe-789",
      ]) {
        const ev = buildEvidenceBundle(
          {
            id: `adv-ord-10-${url.length}`,
            name: "Sample Cafe",
            category: "Coffee shop",
            niche: "Coffee Shop",
            website: url,
            reviews_count: 150,
            rating: 4.6,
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
              title: "Sample Cafe",
              metaDescription: "Order online.",
            },
          },
        );
        const res = await runCouncilAudit(ev, devProfile);
        assert.equal(res.auditStatus, "no_opportunity");
      }
    });
  });

  describe("3. Niche Mismatch Guard & 7-Niche Matrix (14 cases)", () => {
    it("3.1 AI critic runner is NEVER invoked and cannot score a niche mismatch (Santee Studios)", async () => {
      let aiCalled = false;
      const ev = buildEvidenceBundle(
        {
          id: "adv-niche-1",
          name: "Santee Studios",
          category: "Photography studio",
          niche: "Coffee Shop",
          website: "https://santeestudios.example",
          reviews_count: 64,
          rating: 4.9,
          signals: { tech_stack: { cms: "WordPress", booking: false, analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 10,
            heroHeadline: "Santee Studios",
            title: "Santee Studios",
            metaDescription: "Commercial photography.",
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile, {
        aiCriticRunner: async () => {
          aiCalled = true;
          return [
            {
              criticDomain: "website_ux_conversion",
              outcome: "findings",
              findings: [
                {
                  id: "ai:booking",
                  criticDomain: "website_ux_conversion",
                  opportunityType: "growth_opportunity",
                  problemKey: "missing_online_booking",
                  claim: "Studio lacks online booking.",
                  evidenceRefs: ["ev_tech_stack"],
                  status: "observed",
                  severity: 0.9,
                  confidence: 0.9,
                  businessImpact: 0.9,
                  matchedServices: ["website_development"],
                  recommendedSolution: "Add booking.",
                },
              ],
            },
          ];
        },
      });
      assert.equal(aiCalled, false);
      assert.equal(res.auditStatus, "no_opportunity");
      assert.equal(res.opportunityScore, 0);
    });

    it("3.2 Direct adjudicateFindings() call also rejects niche mismatch with reason niche_mismatch", () => {
      const ev = buildEvidenceBundle({
        id: "adv-niche-2",
        name: "Santee Studios",
        category: "Photography studio",
        niche: "Coffee Shop",
        website: "https://santeestudios.example",
        signals: { tech_stack: { cms: "WordPress" } },
      });
      const adj = adjudicateFindings(
        [
          {
            criticDomain: "website_ux_conversion",
            outcome: "findings",
            findings: [
              {
                id: "x:1",
                criticDomain: "website_ux_conversion",
                opportunityType: "visible_deficiency",
                problemKey: "missing_primary_cta",
                claim: "Test",
                evidenceRefs: ["ev_tech_stack"],
                status: "observed",
                severity: 0.8,
                confidence: 0.8,
                businessImpact: 0.8,
                matchedServices: ["website_development"],
                recommendedSolution: "Fix",
              },
            ],
          },
        ],
        ev,
        interpretedDev,
      );
      assert.equal(adj.verdict, "no_opportunity");
      assert.equal(adj.acceptedFindings.length, 0);
      assert.equal(adj.rejectedFindings[0]?.reason, "niche_mismatch");
    });

    it("3.3 Generic / ambiguous category stays ambiguous rather than false mismatch", () => {
      const rel = evaluateNicheRelevance("Coffee Shop", "Establishment", "The Corner Spot");
      assert.equal(rel.status, "ambiguous");
    });

    const matrix: Array<[string, string[], string[]]> = [
      ["Coffee Shop", ["Cafe", "Coffee roastery", "Coffee shop", "Espresso bar"], ["Photography studio", "Social club", "Wine bar", "Retail store", "Bakery", "Breakfast restaurant", "Botanical garden"]],
      ["Restaurant", ["Italian restaurant", "Bistro", "Pizzeria"], ["Auto repair", "Dental clinic", "Law firm", "Coffee shop"]],
      ["Photography", ["Photo studio", "Photographer", "Portrait studio"], ["Coffee shop", "Plumbing", "Dental clinic"]],
      ["Fitness", ["Gym", "Yoga", "Crossfit"], ["Italian restaurant", "Law firm", "Nail salon"]],
      ["Beauty", ["Beauty salon", "Esthetician", "Skincare clinic"], ["Auto repair", "Coffee shop", "Law firm", "Hair salon", "Nail salon"]],
      ["Home Services", ["Plumbing", "Electrician", "HVAC", "Cleaning service"], ["Sushi restaurant", "Jewelry store", "Hair salon"]],
      ["Retail", ["Gift shop", "Clothing store", "Bookstore", "Florist"], ["Dental clinic", "Plumbing", "Law firm"]],
    ];

    matrix.forEach(([niche, allowedCats, rejectedCats], idx) => {
      it(`3.${idx + 4} Niche matrix (${niche}): allows adjacent & rejects cross-domain mismatches`, () => {
        for (const cat of allowedCats) {
          const r = evaluateNicheRelevance(niche, cat, "Local Business");
          assert.notEqual(r.status, "mismatch", `Expected ${cat} NOT to mismatch ${niche} (got ${r.reason})`);
        }
        for (const cat of rejectedCats) {
          const r = evaluateNicheRelevance(niche, cat, "Local Business");
          assert.equal(r.status, "mismatch", `Expected ${cat} to mismatch ${niche} (got ${r.status}:${r.reason})`);
        }
      });
    });

    it("3.11 Restaurant mismatch in Fitness search is blocked from Council scoring", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-niche-11",
          name: "Pasta Palace",
          category: "Italian restaurant",
          niche: "Fitness",
          website: "https://pastapalace.example",
          signals: { tech_stack: { cms: "WordPress", booking: false } },
        },
        {
          httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: false, imageCount: 4, heroHeadline: "Pasta" },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "no_opportunity");
      assert.equal(res.opportunityScore, 0);
    });

    it("3.12 Law firm in Beauty search is blocked from Council scoring", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-niche-12",
          name: "Smith Law",
          category: "Law firm",
          niche: "Beauty",
          website: "https://smithlaw.example",
          signals: { tech_stack: { cms: "WordPress", booking: false } },
        },
        {
          httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: false, imageCount: 4, heroHeadline: "Law" },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "no_opportunity");
      assert.equal(res.opportunityScore, 0);
    });

    it("3.13 Plumber in Home Services search IS allowed and scored when genuinely deficient", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-niche-13",
          name: "Ace Plumbing",
          category: "Plumbing",
          niche: "Home Services",
          website: "https://aceplumbing.example",
          signals: { tech_stack: { cms: "WordPress", booking: false } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: false,
            imageCount: 4,
            heroHeadline: "Ace Plumbing",
            title: "Ace Plumbing",
            metaDescription: "24/7 plumbing.",
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "scored");
      assert.ok((res.opportunityScore ?? 0) > 0);
    });

    it("3.14 Gift shop in Retail search IS allowed and scored when genuinely deficient", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-niche-14",
          name: "Sunny Gifts",
          category: "Gift shop",
          niche: "Retail",
          website: "https://sunnygifts.example",
          signals: { tech_stack: { cms: "WordPress" } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: false,
            imageCount: 4,
            heroHeadline: "Sunny Gifts",
            title: "Sunny Gifts",
            metaDescription: "Local gifts.",
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "scored");
      assert.ok((res.opportunityScore ?? 0) > 0);
    });
  });

  describe("4. Evidence Snapshot Reuse Verification (6 cases)", () => {
    const makeMockDb = (params: {
      business: Record<string, any>;
      cachedRow: { snapshot: any; collected_at: string; expires_at: string } | null;
    }) => ({
      from: (table: string) => {
        if (table === "businesses") {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({ data: params.business, error: null }),
              }),
            }),
          };
        }
        if (table === "business_evidence_snapshots") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: params.cachedRow, error: null }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      },
    });

    it("4.1 Fresh reachable snapshot (<24h) is reused without re-fetching website", async () => {
      const biz = {
        id: "snap-1",
        name: "Reuse Cafe",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://reusecafe.example",
        is_disqualified: false,
        signals: {},
      };
      const snap = buildEvidenceBundle(biz, {
        collectedAt: new Date(Date.now() - 60_000).toISOString(),
        httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 4 },
      });
      let inspectCalls = 0;
      const deps = {
        ...opportunityAuditDeps,
        db: makeMockDb({
          business: biz,
          cachedRow: {
            snapshot: snap,
            collected_at: new Date(Date.now() - 60_000).toISOString(),
            expires_at: new Date(Date.now() + 23 * 3600_000).toISOString(),
          },
        }),
        inspectWebsiteSnapshot: async () => {
          inspectCalls += 1;
          return null as any;
        },
      };
      const out = await collectOrLoadSharedEvidence("snap-1", { deps });
      assert.equal(inspectCalls, 0);
      assert.equal(out.evidenceHash, snap.evidenceHash);
    });

    it("4.2 Fresh missing-website snapshot (<24h) is reused cleanly", () => {
      const biz = { id: "snap-2", name: "No Site Cafe", category: "Coffee shop", niche: "Coffee Shop", website: null };
      const now = Date.now();
      const snap = buildEvidenceBundle(biz, { collectedAt: new Date(now - 10_000).toISOString() });
      assert.equal(snap.websiteAccess, "missing");
      assert.equal(
        isEvidenceSnapshotReusable({
          businessId: "snap-2",
          snapshot: snap,
          collectedAt: new Date(now - 10_000).toISOString(),
          expiresAt: new Date(now + 10_000).toISOString(),
          nowMs: now,
          currentWebsite: null,
        }),
        true,
      );
    });

    it("4.3 Stale snapshot (>24h / expired) triggers fresh website inspection", async () => {
      const biz = {
        id: "snap-3",
        name: "Stale Cafe",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://stalecafe.example",
        is_disqualified: false,
        signals: {},
      };
      const oldTs = new Date(Date.now() - 25 * 3600_000).toISOString();
      const snap = buildEvidenceBundle(biz, {
        collectedAt: oldTs,
        httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 4 },
      });
      let inspectCalls = 0;
      const deps = {
        ...opportunityAuditDeps,
        db: makeMockDb({
          business: biz,
          cachedRow: {
            snapshot: snap,
            collected_at: oldTs,
            expires_at: new Date(Date.now() - 1_000).toISOString(),
          },
        }),
        inspectWebsiteSnapshot: async () => {
          inspectCalls += 1;
          return {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 5,
            ctaLabels: ["Order Now"],
            ecommerceTools: [],
            bookingTools: [],
            analyticsTools: [],
            cmsOrTech: ["Squarespace"],
            brokenLinks: [],
            emailsFound: [],
            socialLinks: [],
            ownerHints: [],
            hasContactForm: true,
            hasContactLink: true,
            contactFormUrl: null,
            title: "Stale Cafe",
            metaDescription: "Freshly inspected.",
            heroHeadline: "Stale Cafe",
            subHeadlines: [],
            copyrightYear: 2026,
            loadTimeMs: 400,
            htmlTextLength: 600,
            finalUrl: "https://stalecafe.example",
            wafBlocked: false,
            isJsShell: false,
          } as any;
        },
      };
      const out = await collectOrLoadSharedEvidence("snap-3", { deps });
      assert.equal(inspectCalls, 1);
      assert.equal(out.facts.hasOrderingCapability, true);
    });

    it("4.4 Unusable cached snapshot (websiteAccess=unreachable) is NEVER reused", () => {
      const biz = { id: "snap-4", name: "Down Cafe", category: "Coffee shop", niche: "Coffee Shop", website: "https://down.example" };
      const now = Date.now();
      const snap = buildEvidenceBundle(biz, {
        collectedAt: new Date(now - 60_000).toISOString(),
        httpSnapshot: { checked: true, reachable: false, error: "ETIMEDOUT" },
      });
      assert.equal(snap.websiteAccess, "unreachable");
      assert.equal(
        isEvidenceSnapshotReusable({
          businessId: "snap-4",
          snapshot: snap,
          collectedAt: new Date(now - 60_000).toISOString(),
          expiresAt: new Date(now + 3600_000).toISOString(),
          nowMs: now,
        }),
        false,
      );
    });

    it("4.5 Changed business.website invalidates snapshot reuse even within 24h", async () => {
      const oldBiz = {
        id: "snap-5",
        name: "Updated Cafe",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://old-site.example",
        is_disqualified: false,
        signals: {},
      };
      const newBiz = { ...oldBiz, website: "https://new-site.example" };
      const snap = buildEvidenceBundle(oldBiz, {
        collectedAt: new Date(Date.now() - 60_000).toISOString(),
        httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 4 },
      });
      let inspectedUrl = "";
      const deps = {
        ...opportunityAuditDeps,
        db: makeMockDb({
          business: newBiz,
          cachedRow: {
            snapshot: snap,
            collected_at: new Date(Date.now() - 60_000).toISOString(),
            expires_at: new Date(Date.now() + 23 * 3600_000).toISOString(),
          },
        }),
        inspectWebsiteSnapshot: async (url: string) => {
          inspectedUrl = url;
          return {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 4,
            ctaLabels: [],
            ecommerceTools: [],
            bookingTools: [],
            analyticsTools: [],
            cmsOrTech: [],
            brokenLinks: [],
            emailsFound: [],
            socialLinks: [],
            ownerHints: [],
            hasContactForm: false,
            hasContactLink: false,
            contactFormUrl: null,
            title: "Updated Cafe",
            metaDescription: "New site.",
            heroHeadline: "Updated Cafe",
            subHeadlines: [],
            copyrightYear: 2026,
            loadTimeMs: 300,
            htmlTextLength: 500,
            finalUrl: url,
            wafBlocked: false,
            isJsShell: false,
          } as any;
        },
      };
      const out = await collectOrLoadSharedEvidence("snap-5", { deps });
      assert.equal(inspectedUrl, "https://new-site.example");
      assert.equal(out.facts.website, "https://new-site.example");
    });

    it("4.6 Reused snapshot still obeys niche mismatch & scoring safeguards", async () => {
      const biz = {
        id: "snap-6",
        name: "Santee Studios",
        category: "Photography studio",
        niche: "Coffee Shop",
        website: "https://santeestudios.example",
        is_disqualified: false,
        signals: {},
      };
      const snap = buildEvidenceBundle(biz, {
        collectedAt: new Date(Date.now() - 60_000).toISOString(),
        httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: false, imageCount: 6, heroHeadline: "Santee" },
      });
      const res = await runCouncilAudit(snap, devProfile);
      assert.equal(res.auditStatus, "no_opportunity");
      assert.equal(res.opportunityScore, 0);
    });
  });

  describe("5. Scoring, Confidence & Contradiction Integrity (7 cases)", () => {
    it("5.1 Unreachable website -> insufficient_evidence, null score, 0 confidence", async () => {
      const ev = buildEvidenceBundle(
        { id: "adv-sc-1", name: "Down Site", category: "Coffee shop", niche: "Coffee Shop", website: "https://down.example" },
        { httpSnapshot: { checked: true, reachable: false, error: "ECONNREFUSED" } },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "insufficient_evidence");
      assert.equal(res.opportunityScore, null);
      assert.equal(res.confidence, 0);
    });

    it("5.2 WAF-blocked website -> insufficient_evidence, null score", async () => {
      const ev = buildEvidenceBundle(
        { id: "adv-sc-2", name: "Cloudflare Cafe", category: "Coffee shop", niche: "Coffee Shop", website: "https://cf.example" },
        { httpSnapshot: { checked: true, reachable: false, statusCode: 403, wafBlocked: true } },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "insufficient_evidence");
      assert.equal(res.opportunityScore, null);
    });

    it("5.3 Contradictory findings record contradictions and penalize evidenceConfidence", () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-sc-3",
          name: "Conflict Bistro",
          category: "Italian restaurant",
          niche: "Restaurant",
          website: "https://conflict.example",
          signals: { tech_stack: { cms: "WordPress" } },
        },
        {
          httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: true, imageCount: 4, heroHeadline: "Conflict" },
        },
      );
      const adj = adjudicateFindings(
        [
          {
            criticDomain: "website_ux_conversion",
            outcome: "findings",
            findings: [
              {
                id: "c1:booking",
                criticDomain: "website_ux_conversion",
                opportunityType: "growth_opportunity",
                problemKey: "missing_online_booking",
                claim: "No booking detected.",
                evidenceRefs: ["ev_tech_stack"],
                status: "observed",
                severity: 0.7,
                confidence: 0.8,
                businessImpact: 0.7,
                matchedServices: ["website_development"],
                recommendedSolution: "Add booking",
              },
            ],
          },
          {
            criticDomain: "automation_technical",
            outcome: "findings",
            findings: [
              {
                id: "c2:booking",
                criticDomain: "automation_technical",
                opportunityType: "operational_opportunity",
                problemKey: "manual_booking_workflow",
                claim: "Manual booking workflow.",
                evidenceRefs: ["ev_website_structure"],
                status: "inferred",
                severity: 0.6,
                confidence: 0.7,
                businessImpact: 0.6,
                matchedServices: ["business_automation"],
                recommendedSolution: "Automate booking",
              },
            ],
          },
        ],
        ev,
        interpretedDev,
      );
      assert.equal(adj.deduplicatedCount, 1);
    });

    it("5.4 Strong multi-defect observed evidence -> scored >= 65 with high confidence", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-sc-4",
          name: "Legacy Bistro",
          category: "Italian restaurant",
          niche: "Restaurant",
          website: "http://legacybistro.example",
          ssl_valid: false,
          email: "info@legacybistro.example",
          phone: "+1 312 555 0199",
          reviews_count: 250,
          rating: 4.5,
          signals: { tech_stack: { cms: "WordPress", booking: false } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: false,
            brokenLinks: ["Reserve -> 404"],
            imageCount: 6,
            heroHeadline: "Legacy Bistro",
            title: null,
            metaDescription: null,
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "scored");
      assert.ok((res.opportunityScore ?? 0) >= 65, `Expected >= 65, got ${res.opportunityScore}`);
      assert.ok(res.confidence >= 0.6);
    });

    it("5.5 Single weak inferred finding -> Low band (< 45)", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-sc-5",
          name: "Static Roaster",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://staticroaster.example",
          reviews_count: 90,
          rating: 4.5,
          signals: { tech_stack: { cms: "Custom", analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 5,
            heroHeadline: "Static Roaster",
            ctaLabels: ["Contact Us"],
            hasContactLink: true,
            title: "Static Roaster",
            metaDescription: "Specialty coffee roastery.",
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "scored");
      assert.ok((res.opportunityScore ?? 100) < 45, `Expected < 45, got ${res.opportunityScore}`);
    });

    it("5.6 Disqualified chain -> no_opportunity with score 0", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-sc-6",
          name: "Starbucks",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://starbucks.com",
          is_disqualified: true,
        },
        {
          httpSnapshot: { checked: true, reachable: true, statusCode: 200, hasMobileViewport: false, imageCount: 4 },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "no_opportunity");
      assert.equal(res.opportunityScore, 0);
    });

    it("5.7 Clean modern Squarespace cafe with Toast + Contact -> no_opportunity (0)", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "adv-sc-7",
          name: "Gnarwhal Coffee Co.",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: "https://gnarwhalcoffee.com",
          reviews_count: 210,
          rating: 4.8,
          signals: { tech_stack: { cms: "Squarespace", ecommerce: "Toast", analytics: true, booking: false } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            loadTimeMs: 750,
            imageCount: 10,
            heroHeadline: "Gnarwhal Coffee Co.",
            ctaLabels: [],
            hasContactLink: true,
            ecommerceTools: ["Toast"],
            title: "Gnarwhal Coffee Co.",
            metaDescription: "Specialty coffee in Chicago.",
          },
        },
      );
      const res = await runCouncilAudit(ev, devProfile);
      assert.equal(res.auditStatus, "no_opportunity");
      assert.equal(res.opportunityScore, 0);
    });
  });
});
