import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractWebsiteSignalsFromHtml } from "../../lib/leadInvestigate.js";
import { buildEvidenceBundle } from "../evidenceCollector.js";
import { buildFreelancerServiceProfile, interpretFreelancerProfile } from "../serviceCatalog.js";
import { runCouncilAudit } from "../runner.js";
import { adjudicateFindings } from "../adjudicator.js";
import { scoreAdjudicatedAudit } from "../rubricScorer.js";
import {
  claimOrCreateProcessingTask,
  enqueueBusinessProcessing,
  STALE_QUEUED_BUSINESS_TASK_MS,
} from "../../jobs/businessProcessingJob.js";
import type { CriticResult } from "../types.js";

// Exact freelancer profile used in Production Run 29cb1786-756b-4027-8251-9e254879122f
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

describe("Production Run 29cb1786 — 18 Opportunity Intelligence Quality Regression Tests", () => {
  it("1. Shopify website with Order Online and Shop Now (Ipsento 606 pattern) -> no_opportunity, never Mobile App/AI", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-ipsento",
        name: "Ipsento 606",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://ipsento.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 413,
        email: "info@ipsento.com",
        phone: "+1 (872) 206-8697",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Ipsento Coffee",
          metaDescription: "The Best Coffee in Bucktown",
          cmsOrTech: ["Shopify"],
          ecommerceTools: ["Shopify"],
          bookingTools: [],
          analyticsTools: ["Google Tag / Analytics"],
          hasMobileViewport: true,
          heroHeadline: "The Best Coffee in Bucktown",
          ctaLabels: ["Menu", "Contact", "Order Online", "View Menu", "Shop Now"],
          brokenLinks: [],
          imageCount: 51,
          hasContactForm: false,
          hasContactLink: true,
          contactFormUrl: "https://ipsento.com/pages/contact",
          htmlTextLength: 1800,
        },
      },
    );

    assert.equal(ev.websiteAccess, "reachable");
    assert.equal(ev.facts.hasOrderingCapability, true);
    assert.ok(ev.facts.techEcommerce);

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.deepEqual(res.recommendedServices, []);
  });

  it("2. Shopify website with existing cart & ordering capabilities parsed from live HTML (Segundo Coffee Lab pattern)", async () => {
    const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Segundo Coffee Lab | Houston Specialty Roaster</title>
      <meta name="description" content="Small batch specialty coffee roasters in Houston.">
      <script src="https://cdn.shopify.com/s/files/1/theme.js"></script></head>
      <body><h1>Segundo Coffee Lab</h1><p>Craft specialty coffee roasted daily in Houston East End.</p>
      <a href="/collections/beans">Shop our beans</a><a href="/cart">View cart</a><a href="/order">Order Online</a>
      <img src="coffee1.jpg"><img src="coffee2.jpg"></body></html>`;
    const snap = extractWebsiteSignalsFromHtml(html, "https://segundocoffeelab.com", 200);
    assert.ok(snap.ecommerceTools?.includes("Shopify"));
    assert.equal(snap.reachable, true);

    const ev = buildEvidenceBundle(
      {
        id: "prod-segundo",
        name: "Segundo Coffee Lab",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://segundocoffeelab.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 520,
        email: "hello@segundocoffeelab.com",
        signals: { website_reachable: true },
      },
      { httpSnapshot: snap },
    );
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
  });

  it("3. Squarespace website with Contact Us and Order Online (Jasmine Jo Coffee pattern) -> no_opportunity", async () => {
    const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Jasmine Jo Coffee & Flowers</title>
      <script src="https://static1.squarespace.com/static/site.js"></script></head>
      <body><h1>Jasmine Jo Coffee</h1><p>Coffee bar and floral studio serving fresh espresso and blooms daily.</p>
      <a href="/order-online">Order Online</a><a href="/contact">Contact Us</a>
      <img src="latte.jpg"></body></html>`;
    const snap = extractWebsiteSignalsFromHtml(html, "https://jasminejocoffee.com", 200);
    assert.equal(snap.hasContactLink, true);
    assert.equal(snap.contactFormUrl, "https://jasminejocoffee.com/contact");

    const ev = buildEvidenceBundle(
      {
        id: "prod-jasmine",
        name: "Jasmine Jo Coffee",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://jasminejocoffee.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 610,
        email: "hello@jasminejocoffee.com",
        signals: { website_reachable: true },
      },
      { httpSnapshot: snap },
    );
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
  });

  it("4. Working contact CTA with no extracted form URL NEVER triggers manual_lead_intake", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-contact-cta",
        name: "Apex Consulting Group",
        category: "Business consulting",
        website: "https://apexconsulting.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 600,
        email: "hello@apexconsulting.example.com",
        signals: { website_reachable: true, tech_stack: { cms: "WordPress", booking: true } },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Apex Consulting",
          heroHeadline: "Strategy That Scales",
          hasMobileViewport: true,
          ctaLabels: ["Contact Us", "Book Consultation"],
          hasContactForm: false,
          contactFormUrl: null, // Not extracted!
          imageCount: 5,
          htmlTextLength: 900,
        },
      },
    );

    assert.equal(ev.facts.hasContactLink, true);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(
      res.findings.some((f) => f.problemKey === "manual_lead_intake"),
      false,
      "Working Contact CTA with null contactFormUrl must never emit manual_lead_intake",
    );
  });

  it("5. Website returning a JavaScript shell -> websiteAccess='unverifiable', verdict='insufficient_evidence', score=null", async () => {
    const jsShellHtml = `<!doctype html><html><head><title>Loading...</title>
      <script src="/static/bundle.js"></script><script src="/static/vendor.js"></script></head>
      <body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript></body></html>`;
    const snap = extractWebsiteSignalsFromHtml(jsShellHtml, "https://spasite.example.com", 200);
    assert.equal(snap.isJsShell, true);

    const ev = buildEvidenceBundle(
      {
        id: "prod-js-shell",
        name: "Brick Road Coffee - Tempe",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://spasite.example.com",
        ssl_valid: true,
        load_time_ms: 283,
        email: "info@spasite.example.com",
        signals: { website_reachable: true }, // Stale discovery flag must NOT override JS shell!
      },
      { httpSnapshot: snap },
    );

    assert.equal(ev.websiteAccess, "unverifiable");
    assert.equal(ev.byId.ev_website_structure, undefined);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "insufficient_evidence");
    assert.equal(res.opportunityScore, null);
  });

  it("6. WAF-blocked website returning 403 / Cloudflare challenge HTML -> websiteAccess='blocked', verdict='insufficient_evidence'", async () => {
    const cfHtml = `<!doctype html><html><head><title>Just a moment...</title></head>
      <body><h1>Attention Required! | Cloudflare</h1><div id="cf-browser-verification">Checking your browser</div></body></html>`;
    const snap = extractWebsiteSignalsFromHtml(cfHtml, "https://cornerbakerycafe.com/location", 403);
    assert.equal(snap.wafBlocked, true);
    assert.equal(snap.reachable, false);

    const ev = buildEvidenceBundle(
      {
        id: "prod-waf-blocked",
        name: "Corner Bakery Cafe",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://cornerbakerycafe.com/location",
        ssl_valid: true,
        load_time_ms: 520,
        email: "support@cornerbakerycafe.com",
        signals: { website_reachable: true }, // Must NOT override WAF block!
      },
      { httpSnapshot: snap },
    );

    assert.equal(ev.websiteAccess, "blocked");
    assert.equal(ev.byId.ev_website_structure, undefined);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "insufficient_evidence");
    assert.equal(res.opportunityScore, null);
  });

  it("7. Legitimately minimalist website (sparse text, 0 images, real heading & copy) -> websiteAccess='reachable'", async () => {
    const minimalistHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Quiet Roasters — Single Origin Coffee</title>
      <meta name="description" content="Minimalist specialty coffee bar in Portland.">
      </head><body><h1>Quiet Roasters</h1>
      <p>We roast small-lot single-origin coffees every Tuesday and serve pour-overs from 7am to 3pm daily at our Burnside counter. Stop in for espresso, filter flights, and whole bean bags.</p>
      <a href="/menu">View Menu</a><a href="/order">Order Online</a></body></html>`;
    const snap = extractWebsiteSignalsFromHtml(minimalistHtml, "https://quietroasters.com", 200);
    assert.equal(snap.isJsShell, false);
    assert.equal(snap.wafBlocked, false);
    assert.equal(snap.imageCount, 0);
    assert.ok((snap.htmlTextLength ?? 0) >= 150);

    const ev = buildEvidenceBundle(
      {
        id: "prod-minimalist",
        name: "Quiet Roasters",
        category: "Coffee shop",
        website: "https://quietroasters.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 310,
        email: "hi@quietroasters.com",
      },
      { httpSnapshot: snap },
    );

    assert.equal(ev.websiteAccess, "reachable");
    assert.ok(ev.byId.ev_website_structure);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
  });

  it("8. Webflow website using href='#' for a working modal (WhirlyBall / Playa Bowls pattern) -> zero broken_cta_links", async () => {
    const webflowHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Playa Bowls Bucktown</title><script src="https://cdn.website-files.com/app.js"></script></head>
      <body><h1>Playa Bowls</h1><p>Fresh acai, pitaya, and coconut bowls made to order daily.</p>
      <a href="#">Order Now</a>
      <a href="https://order.playabowls.com/bucktown">Order now</a>
      <a href="/contact">Contact Us</a>
      <img src="bowl1.jpg"><img src="bowl2.jpg"></body></html>`;
    const snap = extractWebsiteSignalsFromHtml(webflowHtml, "https://www.playabowls.com/location/bucktown", 200);
    assert.deepEqual(snap.brokenLinks, [], "href='#' Webflow modal triggers must NOT be flagged as broken links");

    const ev = buildEvidenceBundle(
      {
        id: "prod-playabowls",
        name: "Playa Bowls",
        category: "Health food restaurant",
        niche: "Coffee Shop",
        website: "https://www.playabowls.com/location/bucktown",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 680,
        email: "info@playabowls.com",
      },
      { httpSnapshot: snap },
    );
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.findings.some((f) => f.problemKey === "broken_cta_links"), false);
    assert.equal(res.auditStatus, "no_opportunity");
  });

  it("9. Coffee shop with existing online ordering -> no_opportunity and NEVER Mobile Applications", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-ordering-cafe",
        name: "Brass Tacks",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://brasstacks.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 510,
        email: "hello@brasstacks.example.com",
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Brass Tacks Coffee",
          heroHeadline: "Coffee & Bakery",
          hasMobileViewport: true,
          ctaLabels: ["Menu", "Order Online", "Contact Us"],
          imageCount: 14,
          htmlTextLength: 800,
        },
      },
    );
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.recommendedServices.includes("Mobile Applications"), false);
  });

  it("10. Coffee shop on a static non-CMS site with no online ordering -> genuine Low-band web ordering opp, NEVER Mobile App", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-static-cafe",
        name: "Neighborhood Roasters",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://neighborhoodroasters.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 540,
        reviews_count: 455,
        reviews_rating: 4.5,
        email: "hello@neighborhoodroasters.example.com",
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Neighborhood Roasters",
          heroHeadline: "Neighborhood Coffee House",
          cmsOrTech: [],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          ctaLabels: ["Menu", "Contact", "Coffee Menu"],
          hasContactLink: true,
          imageCount: 6,
          htmlTextLength: 750,
        },
      },
    );

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "scored");
    assert.ok(res.findings.some((f) => f.problemKey === "missing_online_ordering"));
    assert.equal(res.findings.some((f) => f.problemKey === "manual_lead_intake"), false);
    assert.equal(res.recommendedServices.includes("Mobile Applications"), false, "Must NEVER recommend Mobile Applications for plain missing web ordering");
    assert.ok(
      res.recommendedServices.includes("Website Development") ||
        res.recommendedServices.includes("Web Applications & Portals"),
      `Expected web dev/app recommendation, got ${JSON.stringify(res.recommendedServices)}`,
    );
    assert.ok(
      res.opportunityScore != null && res.opportunityScore < 45,
      `Inferred-only web ordering opportunity must remain in Low band (<45), got ${res.opportunityScore}`,
    );
  });

  it("11. Park returned by a Coffee Shop search (Discovery Green pattern) -> NEVER pitched food ordering", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-park",
        name: "Discovery Green",
        category: "Park",
        niche: "Coffee Shop",
        website: "http://www.discoverygreen.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 480,
        email: "info@discoverygreen.com",
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Discovery Green Houston",
          heroHeadline: "Houston's Downtown Park",
          cmsOrTech: ["WordPress"],
          hasMobileViewport: true,
          ctaLabels: ["VIEW ALL", "Contact Us"],
          imageCount: 26,
          htmlTextLength: 1400,
        },
      },
    );

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.findings.length, 0);
  });

  it("12. Gift shop returned by a Coffee Shop search (Virtu pattern) -> NEVER pitched food ordering", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-giftshop",
        name: "Virtu",
        category: "Gift shop",
        niche: "Coffee Shop",
        website: "http://www.virtuforyou.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 490,
        email: "hello@virtuforyou.com",
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Virtu Gift Shop",
          heroHeadline: "Curated Gifts",
          cmsOrTech: ["Shopify"],
          ecommerceTools: ["Shopify"],
          hasMobileViewport: true,
          ctaLabels: ["Shop By Designer", "Shop By Collections"],
          imageCount: 20,
          htmlTextLength: 1200,
        },
      },
    );

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.findings.some((f) => f.problemKey === "missing_online_ordering"), false);
  });

  it("13. Restaurant with existing reservation system (Cafe Robey / Antico pattern) -> zero booking findings", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-caferobey",
        name: "Cafe Robey",
        category: "American restaurant",
        niche: "Coffee Shop",
        website: "https://caferobey.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 420,
        email: "info@caferobey.example.com",
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Cafe Robey Chicago",
          heroHeadline: "Neighborhood Dining",
          bookingTools: [],
          hasMobileViewport: true,
          ctaLabels: ["Menu", "Book a Table", "Order Online"],
          imageCount: 34,
          htmlTextLength: 1500,
        },
      },
    );

    assert.equal(ev.facts.techBooking, true, "'Book a Table' CTA must normalize techBooking=true");
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.findings.some((f) => f.problemKey === "missing_online_booking"), false);
    assert.equal(res.findings.some((f) => f.problemKey === "manual_booking_workflow"), false);
    assert.equal(res.auditStatus, "no_opportunity");
  });

  it("14. Fast-casual restaurant / food court where table reservations are irrelevant -> zero booking findings", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-fastcasual",
        name: "Underground Hall",
        category: "Food court",
        niche: "Coffee Shop",
        website: "http://www.undergroundhall.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 510,
        email: "info@undergroundhall.com",
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Underground Hall Houston",
          heroHeadline: "Downtown Food Hall",
          bookingTools: [],
          hasMobileViewport: true,
          ctaLabels: ["Contact Us", "View Our Menu"],
          imageCount: 38,
          htmlTextLength: 1300,
        },
      },
    );

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.findings.some((f) => f.problemKey === "missing_online_booking"), false);
    assert.equal(res.findings.some((f) => f.problemKey === "manual_booking_workflow"), false);
  });

  it("15. Same business assessed for different freelancer services (Mademoiselle Louise © 2016)", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-mademoiselle",
        name: "Mademoiselle Louise",
        category: "Bakery",
        niche: "Coffee Shop",
        website: "https://mademoisellelouise.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 1516,
        email: "contact@mademoisellelouise.example.com",
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Mademoiselle Louise Bakery",
          heroHeadline: "French Bakery",
          cmsOrTech: ["WordPress"],
          hasMobileViewport: true,
          ctaLabels: ["Menu", "Shop", "Contact Us"],
          copyrightYear: 2016,
          imageCount: 9,
          htmlTextLength: 900,
        },
      },
    );

    const webDevOnly = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["website_development"],
    });
    const mobileOnly = buildFreelancerServiceProfile({
      professionSlug: "programming_tech",
      services: ["mobile_applications"],
    });

    const webRes = await runCouncilAudit(ev, webDevOnly);
    const mobileRes = await runCouncilAudit(ev, mobileOnly);

    assert.equal(webRes.auditStatus, "scored");
    assert.ok(webRes.findings.some((f) => f.problemKey === "outdated_site_copyright"));
    assert.equal(webRes.findings.some((f) => f.problemKey === "missing_online_ordering"), false);
    assert.equal(mobileRes.auditStatus, "no_opportunity");
    assert.equal(mobileRes.opportunityScore, 0);
  });

  it("16. Two critics identifying the same underlying booking problem deduplicate to 1 finding with zero score inflation", () => {
    const ev = buildEvidenceBundle(
      {
        id: "prod-dup-booking",
        name: "Bistro Bella",
        category: "Italian restaurant",
        website: "https://bistrobella.example.com",
        ssl_valid: true,
        email: "hello@bistrobella.example.com",
        signals: { website_reachable: true, tech_stack: { booking: false, ecommerce: "toast" } },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Bistro Bella",
          heroHeadline: "Authentic Italian Dining",
          bookingTools: [],
          hasMobileViewport: true,
          ctaLabels: ["Menu", "Order Online"],
          imageCount: 12,
          htmlTextLength: 950,
        },
      },
    );

    const interpreted = interpretFreelancerProfile(prodProfile);
    const f1 = {
      id: "website_ux_conversion:missing_online_booking",
      criticDomain: "website_ux_conversion" as const,
      opportunityType: "growth_opportunity" as const,
      problemKey: "missing_online_booking",
      claim: "Restaurant lacks online table reservations.",
      evidenceRefs: ["ev_tech_stack", "ev_maps_profile"],
      status: "observed" as const,
      severity: 0.68,
      confidence: 0.78,
      businessImpact: 0.76,
      matchedServices: [],
      recommendedSolution: "Add self-serve table reservations.",
    };
    const f2 = {
      id: "automation_technical:manual_booking_workflow",
      criticDomain: "automation_technical" as const,
      opportunityType: "operational_opportunity" as const,
      problemKey: "manual_booking_workflow",
      claim: "Restaurant relies on manual phone/email booking.",
      evidenceRefs: ["ev_tech_stack", "ev_maps_profile"],
      status: "inferred" as const,
      severity: 0.64,
      confidence: 0.72,
      businessImpact: 0.72,
      matchedServices: [],
      recommendedSolution: "Automate reservations and reminders.",
    };

    const singleAdj = adjudicateFindings(
      [{ criticDomain: "website_ux_conversion", outcome: "findings", findings: [f1] }],
      ev,
      interpreted,
    );
    const dualAdj = adjudicateFindings(
      [
        { criticDomain: "website_ux_conversion", outcome: "findings", findings: [f1] },
        { criticDomain: "automation_technical", outcome: "findings", findings: [f2] },
      ],
      ev,
      interpreted,
    );

    assert.equal(dualAdj.acceptedFindings.length, 1, "Same underlying booking problem must deduplicate across critics");
    assert.equal(dualAdj.deduplicatedCount, 1);

    const singleScore = scoreAdjudicatedAudit({ adjudication: singleAdj, evidence: ev, interpreted, criticsRun: ["website_ux_conversion"] });
    const dualScore = scoreAdjudicatedAudit({ adjudication: dualAdj, evidence: ev, interpreted, criticsRun: ["website_ux_conversion", "automation_technical"] });
    assert.equal(
      dualScore.scoreBreakdown?.identifiedNeed,
      singleScore.scoreBreakdown?.identifiedNeed,
      "Deduplicated cross-critic booking finding must NOT inflate identifiedNeed",
    );
  });

  it("17. Clean business with no genuine opportunity -> no_opportunity (0) and multiple weak inferences stay Low (<45)", async () => {
    const cleanEv = buildEvidenceBundle(
      {
        id: "prod-clean",
        name: "Spotless Roastery",
        category: "Coffee shop",
        website: "https://spotlessroastery.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 420,
        email: "hello@spotlessroastery.example.com",
        signals: { website_reachable: true, tech_stack: { cms: "Shopify", analytics: true, booking: true } },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Spotless Roastery",
          metaDescription: "Specialty coffee roasted daily.",
          heroHeadline: "Freshly Roasted Daily",
          cmsOrTech: ["Shopify"],
          ecommerceTools: ["Shopify"],
          hasMobileViewport: true,
          ctaLabels: ["Menu", "Shop Now", "Contact Us"],
          imageCount: 18,
          htmlTextLength: 1200,
        },
      },
    );
    const cleanRes = await runCouncilAudit(cleanEv, prodProfile);
    assert.equal(cleanRes.auditStatus, "no_opportunity");
    assert.equal(cleanRes.opportunityScore, 0);

    // Also verify 2 weak inferred findings CANNOT stack into Medium (>=45)
    const interpreted = interpretFreelancerProfile(prodProfile);
    const twoInferred: CriticResult[] = [
      {
        criticDomain: "website_ux_conversion",
        outcome: "findings",
        findings: [
          {
            id: "f-inf-1",
            criticDomain: "website_ux_conversion",
            opportunityType: "growth_opportunity",
            problemKey: "missing_online_ordering",
            claim: "Inferred ordering opportunity",
            evidenceRefs: ["ev_tech_stack", "ev_maps_profile"],
            status: "inferred",
            severity: 0.54,
            confidence: 0.66,
            businessImpact: 0.64,
            matchedServices: [],
            recommendedSolution: "Add online ordering.",
          },
        ],
      },
      {
        criticDomain: "automation_technical",
        outcome: "findings",
        findings: [
          {
            id: "f-inf-2",
            criticDomain: "automation_technical",
            opportunityType: "operational_opportunity",
            problemKey: "manual_lead_intake",
            claim: "Inferred manual intake",
            evidenceRefs: ["ev_contacts", "ev_tech_stack"],
            status: "inferred",
            severity: 0.5,
            confidence: 0.65,
            businessImpact: 0.58,
            matchedServices: [],
            recommendedSolution: "Add CRM intake form.",
          },
        ],
      },
    ];
    const adj = adjudicateFindings(twoInferred, cleanEv, interpreted);
    const scored = scoreAdjudicatedAudit({
      adjudication: adj,
      evidence: cleanEv,
      interpreted,
      criticsRun: ["website_ux_conversion", "automation_technical"],
    });
    assert.ok(
      scored.opportunityScore != null && scored.opportunityScore < 45,
      `Two weak inferred findings must stay Low (<45), got ${scored.opportunityScore}`,
    );
  });

  it("18. Stale queued processing task recovery (Standing Passengers / Damn Fine / Café Colao zombie task pattern)", async () => {
    const nowMs = Date.parse("2026-12-20T23:30:00.000Z");
    const taskRow = {
      id: "task-zombie-1",
      business_id: "biz-zombie-1",
      kind: "score",
      status: "queued",
      last_heartbeat_at: null as string | null,
      created_at: "2026-10-10T00:00:02.000Z",
      started_at: "2026-10-10T00:00:04.000Z" as string | null,
      error: "Engine 2.0 'score' subprocess exited with code -11.",
    };

    const makeMockDb = () => ({
      from: (table: string) => {
        assert.equal(table, "business_processing_tasks");
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { ...taskRow }, error: null }),
              }),
            }),
          }),
          update: (payload: Record<string, unknown>) => ({
            eq: (_col1: string, idVal: string) => ({
              eq: (_col2: string, statusVal: string) => ({
                eq: (_col3: string, startedVal: string) => ({
                  select: () => ({
                    maybeSingle: async () => {
                      if (
                        taskRow.id === idVal &&
                        taskRow.status === statusVal &&
                        taskRow.started_at === startedVal
                      ) {
                        taskRow.started_at = String(payload.started_at);
                        taskRow.error = payload.error as any;
                        return { data: { id: taskRow.id }, error: null };
                      }
                      return { data: null, error: null };
                    },
                  }),
                }),
                is: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      },
    });

    // A. If pg-boss ALREADY has an active job, do NOT reclaim or duplicate
    const skippedWhenActive = await claimOrCreateProcessingTask("biz-zombie-1", "score", {
      db: makeMockDb(),
      nowMs: () => nowMs,
      staleQueuedMs: STALE_QUEUED_BUSINESS_TASK_MS,
      hasActiveJob: async () => true,
    });
    assert.equal(skippedWhenActive, null, "Must not re-dispatch when pg-boss job is still active");

    // B. When pg-boss confirms NO active job, reclaim atomically and dispatch ONCE under concurrent callers
    const sentJobs: Array<{ queue: string; data: unknown }> = [];
    const mockBoss = {
      send: async (queue: string, data: unknown) => {
        sentJobs.push({ queue, data });
        return "job-reclaimed-1";
      },
    };
    const db = makeMockDb();
    await Promise.all([
      enqueueBusinessProcessing("biz-zombie-1", "score", {
        db,
        getBoss: async () => mockBoss as any,
        nowMs: () => nowMs,
        staleQueuedMs: STALE_QUEUED_BUSINESS_TASK_MS,
        hasActiveJob: async () => false,
      }),
      enqueueBusinessProcessing("biz-zombie-1", "score", {
        db,
        getBoss: async () => mockBoss as any,
        nowMs: () => nowMs,
        staleQueuedMs: STALE_QUEUED_BUSINESS_TASK_MS,
        hasActiveJob: async () => false,
      }),
    ]);

    assert.equal(sentJobs.length, 1, "Stale queued task must be reclaimed and dispatched exactly ONCE");
    assert.deepEqual(sentJobs[0], { queue: "business.score", data: { taskId: "task-zombie-1" } });
    assert.equal(taskRow.error, null);
    assert.equal(taskRow.started_at, new Date(nowMs).toISOString());
  });
});
