import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildEvidenceBundle } from "../evidenceCollector.js";
import { buildFreelancerServiceProfile } from "../serviceCatalog.js";
import { runCouncilAudit } from "../runner.js";
import {
  collectOrLoadSharedEvidence,
  extractDeepLocationRootOrigin,
  isWebsiteSnapshotUninspectable,
} from "../../jobs/opportunityAuditJob.js";

const REPO_ROOT = path.resolve(process.cwd());

const prodProfile = buildFreelancerServiceProfile({
  professionSlug: "programming_tech",
  services: [
    "website_development",
    "mobile_applications",
    "web_applications",
    "ai_integrations",
    "business_automation",
  ],
});

function makeEmptySnapshot(url: string) {
  return {
    checked: true,
    reachable: true,
    url,
    finalUrl: url,
    statusCode: 200,
    https: url.startsWith("https://"),
    title: "Location Page",
    metaDescription: null,
    cmsOrTech: [],
    ecommerceTools: [],
    bookingTools: [],
    analyticsTools: [],
    emailsFound: [],
    socialLinks: [],
    ownerHints: [],
    hasContactForm: false,
    contactFormUrl: null,
    hasContactLink: false,
    hasMobileViewport: true,
    heroHeadline: null,
    subHeadlines: [],
    ctaLabels: [],
    brokenLinks: [],
    hasVideoOrMedia: false,
    imageCount: 0,
    copyrightYear: null,
    htmlTextLength: 0,
    isJsShell: false,
    wafBlocked: false,
    error: null,
  };
}

function makeInspectableSnapshot(url: string, overrides: Record<string, unknown> = {}) {
  return {
    ...makeEmptySnapshot(url),
    title: "Press Coffee Roasters",
    metaDescription: "Arizona specialty coffee roasters.",
    cmsOrTech: ["Shopify"],
    ecommerceTools: ["Shopify"],
    heroHeadline: "Quality-Driven Specialty Coffee",
    ctaLabels: ["Order Online", "Shop Coffee", "Locations"],
    imageCount: 18,
    htmlTextLength: 1400,
    ...overrides,
  };
}

function makeMockAuditDb(businessRow: Record<string, unknown>) {
  return {
    from: (table: string) => {
      if (table === "business_evidence_snapshots") {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
          upsert: async () => ({ error: null }),
        };
      }
      if (table === "businesses") {
        return {
          select: () => ({ eq: () => ({ single: async () => ({ data: businessRow, error: null }) }) }),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  };
}

describe("Phase 2.1 — 1. Catering Menu & Static Menu CTA Fix", () => {
  it("Catering Menu, Food Menu, Download Full Menu, and static menu CTAs NEVER set hasOrderingCapability=true", () => {
    const ev = buildEvidenceBundle(
      {
        id: "p21-lavita",
        name: "La Vita Coffee",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://lavitacoffee.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 2289,
        reviews_count: 585,
        reviews_rating: 4.8,
        email: "contact@lavitacoffee.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "La Vita Coffee Houston",
          metaDescription: null,
          cmsOrTech: ["WordPress"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: null,
          ctaLabels: ["La Vita Menu", "Food Menu", "Catering Menu", "Contact Us", "VIEW OUR MENU", "Download Full Menu"],
          brokenLinks: [],
          imageCount: 14,
          htmlTextLength: 950,
        },
      },
    );

    assert.equal(ev.facts.techEcommerce, null, "Static Catering Menu must NOT populate techEcommerce");
    assert.equal(ev.facts.hasOrderingCapability, false, "Static Catering Menu must NOT set hasOrderingCapability=true");
    assert.equal(ev.facts.businessModel?.model, "specialty_coffee_shop");
  });

  it("Static Catering Menu does not fake ordering capability, and clean modern WordPress La Vita Coffee (#3388) is NOT promoted solely from absent homepage CTA", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p21-lavita-audit",
        name: "La Vita Coffee",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://lavitacoffee.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 2289,
        reviews_count: 585,
        reviews_rating: 4.8,
        email: "contact@lavitacoffee.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "La Vita Coffee Houston",
          metaDescription: null,
          cmsOrTech: ["WordPress"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: null,
          ctaLabels: ["La Vita Menu", "Food Menu", "Catering Menu", "Contact Us", "VIEW OUR MENU"],
          brokenLinks: [],
          imageCount: 14,
          htmlTextLength: 950,
        },
      },
    );

    assert.equal(ev.facts.hasOrderingCapability, false);
    assert.equal(ev.facts.techEcommerce, null);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
  });

  it("Preserves legitimate ordering signals: Order Online, Order Pickup, and Start an Order", () => {
    for (const label of ["Order Online", "Order Pickup", "Start an Order"]) {
      const ev = buildEvidenceBundle(
        {
          id: `p21-legit-${label}`,
          name: "Test Cafe",
          category: "Coffee shop",
          website: "https://testcafe.example.com",
          ssl_valid: true,
          reviews_count: 300,
          reviews_rating: 4.6,
          signals: { website_reachable: true },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            title: "Test Cafe",
            hasMobileViewport: true,
            heroHeadline: "Test Cafe",
            ctaLabels: ["Menu", label],
            imageCount: 6,
            htmlTextLength: 600,
          },
        },
      );
      assert.equal(ev.facts.hasOrderingCapability, true, `"${label}" must set hasOrderingCapability=true`);
      assert.ok(ev.facts.techEcommerce?.includes(label));
    }
  });
});

describe("Phase 2.1 — 2. Missing Review-Count Normalization & Strict Demand Thresholds", () => {
  it("Normalizes reviews_count===0 with positive reviews_rating to null (unknown), and NEVER allows null to satisfy numeric review thresholds (The Brewed #3379)", async () => {
    const brewedEv = buildEvidenceBundle(
      {
        id: "p21-the-brewed",
        name: "The Brewed",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://www.thebrewedcoffee.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 176,
        reviews_count: 0,
        reviews_rating: 4.8,
        email: "contact@thebrewedcoffee.com",
        phone: "+1 (773) 697-7542",
        instagram: "https://www.instagram.com/thebrewed/",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "The Brewed Coffee Chicago",
          metaDescription: "Specialty coffee shop in Chicago.",
          cmsOrTech: ["Squarespace"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: null,
          ctaLabels: ["Menu", "Contact", "Open Menu Close Menu"],
          brokenLinks: [],
          imageCount: 5,
          htmlTextLength: 750,
        },
      },
    );

    assert.equal(brewedEv.facts.reviewsRating, 4.8);
    assert.equal(brewedEv.facts.reviewsCount, null, "reviews_count=0 with positive rating must normalize to null (unknown)");

    // Unknown review count alone MUST NOT satisfy >= 50 demand threshold -> rejected cleanly
    const res = await runCouncilAudit(brewedEv, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.findings.length, 0);
  });

  it("A business with unknown review count (0 + positive rating -> null) STILL qualifies via independently observed technical deficiencies", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p21-unknown-rev-with-ssl-bug",
        name: "Broken SSL Cafe",
        category: "Coffee shop",
        website: "https://brokensslcafe.example.com",
        ssl_valid: false, // Independently observed technical defect
        website_is_weak: false,
        load_time_ms: 420,
        reviews_count: 0,
        reviews_rating: 4.7,
        email: "hello@brokensslcafe.example.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Broken SSL Cafe",
          hasMobileViewport: true,
          heroHeadline: "Broken SSL Cafe",
          ctaLabels: ["Menu", "Contact"],
          imageCount: 8,
          htmlTextLength: 800,
        },
      },
    );

    assert.equal(ev.facts.reviewsCount, null);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "scored");
    assert.ok(res.findings.some((f) => f.problemKey === "invalid_ssl"), "Observed SSL defect must still qualify");
    assert.equal(
      res.findings.some((f) => f.problemKey === "missing_online_ordering"),
      false,
      "Unknown review count must NOT simultaneously trigger inferred missing_online_ordering",
    );
  });

  it("Genuinely unreviewed (0 / null) or genuinely low-demand (12 / 4.6) businesses are NOT accidentally promoted", async () => {
    const unreviewedEv = buildEvidenceBundle(
      {
        id: "p21-genuinely-unreviewed",
        name: "Brand New Cafe",
        category: "Coffee shop",
        website: "https://brandnewcafe.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 210,
        reviews_count: 0,
        reviews_rating: null,
        email: "hi@brandnewcafe.example.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Brand New Cafe",
          hasMobileViewport: true,
          heroHeadline: "Opening Soon",
          ctaLabels: ["Menu", "Contact"],
          imageCount: 4,
          htmlTextLength: 600,
        },
      },
    );
    assert.equal(unreviewedEv.facts.reviewsCount, 0, "Genuinely unreviewed business keeps reviewsCount=0");
    const unreviewedRes = await runCouncilAudit(unreviewedEv, prodProfile);
    assert.equal(unreviewedRes.auditStatus, "no_opportunity");

    const lowVolumeEv = buildEvidenceBundle(
      {
        id: "p21-low-volume",
        name: "Tiny Corner Coffee",
        category: "Coffee shop",
        website: "https://tinycorner.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 210,
        reviews_count: 12,
        reviews_rating: 4.6,
        email: "hi@tinycorner.example.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Tiny Corner Coffee",
          hasMobileViewport: true,
          heroHeadline: "Neighborhood Coffee",
          ctaLabels: ["Menu", "Contact"],
          imageCount: 4,
          htmlTextLength: 600,
        },
      },
    );
    assert.equal(lowVolumeEv.facts.reviewsCount, 12);
    const lowVolumeRes = await runCouncilAudit(lowVolumeEv, prodProfile);
    assert.equal(lowVolumeRes.auditStatus, "no_opportunity");
  });
});

describe("Phase 2.1 — 3. Standalone Async Audit Worker Root-Domain Fallback", () => {
  it("extractDeepLocationRootOrigin matches deep location paths and ignores root URLs", () => {
    assert.equal(
      extractDeepLocationRootOrigin("https://betterbuzzcoffee.com/pages/tempe-market-station"),
      "https://betterbuzzcoffee.com",
    );
    assert.equal(
      extractDeepLocationRootOrigin("https://presscoffee.com/pages/location-skywater"),
      "https://presscoffee.com",
    );
    assert.equal(
      extractDeepLocationRootOrigin("https://cornerbakerycafe.com/location/national-press"),
      "https://cornerbakerycafe.com",
    );
    assert.equal(
      extractDeepLocationRootOrigin("https://www.minuticoffee.com/locations/houston-tx-midtown"),
      "https://www.minuticoffee.com",
    );
    assert.equal(extractDeepLocationRootOrigin("https://laymoon.cafe"), null);
    assert.equal(extractDeepLocationRootOrigin("https://laymoon.cafe/"), null);
    assert.equal(extractDeepLocationRootOrigin("https://example.com/about"), null);
  });

  it("Deep location subpage returning empty HTML triggers EXACTLY ONE fallback fetch to root origin, preserves original URL, and records evidenceSourceUrl", async () => {
    const fetchedUrls: string[] = [];
    const deepUrl = "https://presscoffee.com/pages/location-skywater";
    const rootUrl = "https://presscoffee.com";

    const bundle = await collectOrLoadSharedEvidence("biz-press-skywater", {
      forceRefresh: true,
      deps: {
        db: makeMockAuditDb({
          id: "biz-press-skywater",
          name: "Press Coffee - Skywater",
          category: "Coffee shop",
          niche: "Coffee Shop",
          website: deepUrl,
          ssl_valid: true,
          website_is_weak: false,
          load_time_ms: 334,
          reviews_count: 406,
          reviews_rating: 4.5,
          signals: { website_reachable: true, tech_stack: { cms: "Shopify", ecom: "magento" } },
        }) as any,
        getBoss: async () => ({}) as any,
        inspectWebsiteSnapshot: async (url: string | null | undefined) => {
          fetchedUrls.push(String(url));
          if (url === deepUrl) return makeEmptySnapshot(deepUrl);
          if (url === rootUrl) return makeInspectableSnapshot(`${rootUrl}/`);
          throw new Error(`Unexpected URL: ${url}`);
        },
        isEnabled: () => true,
        useAi: () => false,
        timeoutMs: () => 5000,
      },
    });

    assert.deepEqual(fetchedUrls, [deepUrl, rootUrl], "Must perform exactly 1 fallback fetch to root origin");
    assert.equal(bundle.websiteAccess, "reachable");
    assert.equal(bundle.facts.website, deepUrl, "Must preserve original deep location URL");
    assert.equal(bundle.facts.evidenceSourceUrl, `${rootUrl}/`, "Must record which URL supplied the evidence");
    assert.equal(bundle.facts.usedRootDomainFallback, true);
    assert.equal(bundle.byId.ev_website_health?.data.website, deepUrl);
    assert.equal(bundle.byId.ev_website_health?.data.evidenceSourceUrl, `${rootUrl}/`);
    assert.equal(bundle.byId.ev_website_health?.data.usedRootDomainFallback, true);

    const res = await runCouncilAudit(bundle, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
  });

  it("If BOTH deep location URL and root origin are uninspectable, retains insufficient_evidence and ignores unreliable tech_stack.ecom='magento'", async () => {
    const fetchedUrls: string[] = [];
    const deepUrl = "https://cornerbakerycafe.com/location/national-press";
    const rootUrl = "https://cornerbakerycafe.com";

    const bundle = await collectOrLoadSharedEvidence("biz-corner-bakery", {
      forceRefresh: true,
      deps: {
        db: makeMockAuditDb({
          id: "biz-corner-bakery",
          name: "Corner Bakery Cafe",
          category: "Coffee shop",
          website: deepUrl,
          ssl_valid: true,
          website_is_weak: false,
          load_time_ms: 520,
          reviews_count: 0,
          reviews_rating: null,
          signals: {
            website_reachable: true,
            // Unreliable upstream magento false positive must NEVER make the site inspected or qualified
            tech_stack: { cms: "wordpress", ecom: "magento", raw: { magento: true, wordpress: true } },
          },
        }) as any,
        getBoss: async () => ({}) as any,
        inspectWebsiteSnapshot: async (url: string | null | undefined) => {
          fetchedUrls.push(String(url));
          return makeEmptySnapshot(String(url));
        },
        isEnabled: () => true,
        useAi: () => false,
        timeoutMs: () => 5000,
      },
    });

    assert.deepEqual(fetchedUrls, [deepUrl, rootUrl], "Must attempt exactly one fallback and stop");
    assert.equal(bundle.websiteAccess, "unverifiable");
    assert.equal(bundle.facts.website, deepUrl);
    assert.equal(bundle.facts.evidenceSourceUrl, null);
    assert.equal(bundle.facts.usedRootDomainFallback, false);
    assert.equal(bundle.facts.techEcommerce, null);

    const res = await runCouncilAudit(bundle, prodProfile);
    assert.equal(res.auditStatus, "insufficient_evidence");
    assert.equal(res.opportunityScore, null);
  });

  it("Does NOT fetch root origin when deep location URL is already inspectable, nor when URL is already a root domain", async () => {
    const deepFetches: string[] = [];
    const goodDeepUrl = "https://lalalandkindcafe.com/pages/montrose";
    await collectOrLoadSharedEvidence("biz-good-deep", {
      forceRefresh: true,
      deps: {
        db: makeMockAuditDb({
          id: "biz-good-deep",
          name: "La La Land",
          category: "Restaurant",
          website: goodDeepUrl,
          signals: { website_reachable: true },
        }) as any,
        getBoss: async () => ({}) as any,
        inspectWebsiteSnapshot: async (url: string | null | undefined) => {
          deepFetches.push(String(url));
          return makeInspectableSnapshot(String(url));
        },
        isEnabled: () => true,
        useAi: () => false,
        timeoutMs: () => 5000,
      },
    });
    assert.deepEqual(deepFetches, [goodDeepUrl]);

    const rootFetches: string[] = [];
    const rootOnlyUrl = "https://laymoon.cafe";
    const rootBundle = await collectOrLoadSharedEvidence("biz-root-wix", {
      forceRefresh: true,
      deps: {
        db: makeMockAuditDb({
          id: "biz-root-wix",
          name: "Laymoon Cafe",
          category: "Coffee shop",
          website: rootOnlyUrl,
          signals: { website_reachable: true, tech_stack: { cms: "Wix", ecom: "magento" } },
        }) as any,
        getBoss: async () => ({}) as any,
        inspectWebsiteSnapshot: async (url: string | null | undefined) => {
          rootFetches.push(String(url));
          return makeEmptySnapshot(String(url));
        },
        isEnabled: () => true,
        useAi: () => false,
        timeoutMs: () => 5000,
      },
    });
    assert.deepEqual(rootFetches, [rootOnlyUrl]);
    assert.equal(rootBundle.websiteAccess, "unverifiable");
    assert.equal(isWebsiteSnapshotUninspectable(makeEmptySnapshot(rootOnlyUrl)), true);
  });

  it("Root-domain fallback exists EXCLUSIVELY in opportunityAuditJob.ts — never imported or called in discovery", () => {
    const discoveryFiles = [
      "src/server/routes/discover.ts",
      "src/discovery/candidatePipeline.ts",
      "src/jobs/discoveryPlanJob.ts",
      "src/server/routes/desktop.ts",
      "src/scraperBridge/deliverLead.ts",
      "src/lib/poolLookup.ts",
      "src/jobs/businessProcessingJob.ts",
    ];
    for (const relPath of discoveryFiles) {
      const src = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
      assert.equal(src.includes("extractDeepLocationRootOrigin"), false, `${relPath} must not use root fallback`);
      assert.equal(src.includes("collectOrLoadSharedEvidence"), false, `${relPath} must not run evidence collection`);
      assert.equal(src.includes("inspectWebsiteSnapshot"), false, `${relPath} must not inspect websites synchronously`);
    }
  });
});
