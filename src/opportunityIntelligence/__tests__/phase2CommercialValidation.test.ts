import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractWebsiteSignalsFromHtml } from "../../lib/leadInvestigate.js";
import { evaluateEmailQuality, evaluateInstagramQuality } from "../../lib/contactQuality.js";
import { buildEvidenceBundle } from "../evidenceCollector.js";
import { buildFreelancerServiceProfile } from "../serviceCatalog.js";
import { runCouncilAudit } from "../runner.js";

// Exact saved freelancer profile from Production Run 29cb1786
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

const fullCommerceProfile = buildFreelancerServiceProfile({
  professionSlug: "programming_tech",
  services: [
    "website_development",
    "ecommerce_development",
    "web_applications",
    "mobile_applications",
    "ai_integrations",
    "business_automation",
  ],
});

describe("Phase 2 — Business-Model Understanding & Commercial Opportunity Validation (14 Required Cases)", () => {
  it("1. Fine-dining restaurant with existing reservations and no takeout ordering -> no_opportunity", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-fine-dining",
        name: "Potente",
        category: "Italian restaurant",
        niche: "Coffee Shop",
        website: "https://www.potentehouston.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 374,
        reviews_count: 1013,
        reviews_rating: 4.7,
        email: "gm@potentehouston.com",
        phone: "+1 (713) 237-1515",
        instagram: "https://www.instagram.com/potentehouston/",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Potente Houston — Italian Fine Dining",
          metaDescription: "Modern Italian fine dining in downtown Houston.",
          cmsOrTech: ["WordPress"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: null,
          ctaLabels: ["MENU", "RESERVE", "book now", "CONTACT"],
          brokenLinks: [],
          copyrightYear: 2022,
          imageCount: 13,
          htmlTextLength: 1400,
        },
      },
    );

    assert.equal(ev.facts.businessModel?.model, "fine_dining_sit_down");
    assert.equal(ev.facts.techBooking, true);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.findings.some((f) => f.problemKey === "missing_online_ordering"), false);
    assert.equal(res.findings.some((f) => f.problemKey === "outdated_site_copyright"), false);
  });

  it("2. Counter-service cafe with existing Shopify ordering (even if Maps says Restaurant) -> no_opportunity", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-counter-cafe",
        name: "La La Land",
        category: "Restaurant",
        niche: "Coffee Shop",
        website: "https://lalalandkindcafe.com/pages/montrose",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 330,
        reviews_count: 556,
        reviews_rating: 4.5,
        email: "marketing@lalalandcafe.com",
        phone: "+1 (713) 993-6496",
        signals: { website_reachable: true, growth_signals: { hiring: true } },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "La La Land Kind Cafe",
          metaDescription: "Kind cafe serving matcha and espresso.",
          cmsOrTech: ["Shopify"],
          ecommerceTools: ["Shopify"],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: null,
          ctaLabels: ["order now", "Order ahead", "shop"],
          brokenLinks: [],
          imageCount: 2,
          htmlTextLength: 900,
        },
      },
    );

    assert.equal(ev.facts.businessModel?.model, "counter_service_cafe");
    assert.equal(ev.facts.businessModel?.supportsReservations, false);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.findings.some((f) => f.problemKey === "missing_online_booking"), false);
  });

  it("3. Four-location boba chain without online ordering -> extracts multiLocation=true & recommends multi-location ordering portal", async () => {
    const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Bubble Boba Houston — Boba Drinks & Coffee</title>
      <meta name="description" content="Fresh boba teas and espresso across four Houston neighborhoods."></head>
      <body><h1>Boba Drinks, Coffee, and Cafe in Downtown Houston</h1>
      <p>Customizable boba drinks, milk teas, and specialty coffee across our four Houston stores.</p>
      <a href="/menu">Menu</a>
      <a href="/texas-ave">Contact Texas Ave Location</a>
      <a href="/gessner">Contact Gessner Rd Location</a>
      <a href="/pasadena">Contact Pasadena, TX Location</a>
      <a href="/richmond">Contact Richmond, TX Location</a>
      <img src="boba1.jpg"><img src="boba2.jpg"></body></html>`;
    const snap = extractWebsiteSignalsFromHtml(html, "https://www.bubblebobahouston.com", 200);
    assert.equal(snap.detectedLocationCount, 4, "Must extract all 4 distinct location CTAs from HTML");

    const ev = buildEvidenceBundle(
      {
        id: "p2-boba-chain",
        name: "Bubble Boba Downtown",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://www.bubblebobahouston.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 155,
        reviews_count: 98,
        reviews_rating: 4.6,
        email: "bubblebobatx@gmail.com",
        phone: "+1 (832) 685-4367",
        instagram: "https://www.instagram.com/bubblebobadowntown/",
        signals: { website_reachable: true },
      },
      { httpSnapshot: snap },
    );

    assert.equal(ev.facts.multiLocation, true);
    assert.equal(ev.facts.detectedLocationCount, 4);
    assert.equal(ev.facts.businessModel?.model, "multi_location_cafe_chain");
    assert.equal(ev.facts.businessModel?.justifiesCustomOrderingPortal, true);

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "scored");
    assert.ok(
      res.findings.some((f) => f.problemKey === "multi_location_ordering_portal"),
      `Expected multi_location_ordering_portal, got ${JSON.stringify(res.findings.map((f) => f.problemKey))}`,
    );
    assert.ok(res.recommendedServices.includes("Website Development"));
    assert.ok(res.recommendedServices.includes("Web Applications & Portals"));
    assert.equal(
      res.recommendedServices.includes("Mobile Applications"),
      false,
      "Must NOT pitch a native Mobile App before basic multi-location web ordering exists",
    );
  });

  it("4. Walk-up coffee shack with menu-only website -> classified as walk_up_coffee_shack, zero ordering/web-app pitch", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-coffee-shack",
        name: "Deseo A Coffee Shack",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://deseoacoffeeshack.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 152,
        reviews_count: 621,
        reviews_rating: 4.8,
        email: "hello@rfuenzalida.com",
        phone: "+1 (602) 275-3155",
        instagram: "https://www.instagram.com/deseoacoffeeshack.com/",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Deseo A Coffee Shack",
          metaDescription: "Walk-up espresso shack in Phoenix.",
          cmsOrTech: [],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: "About Deseo A Coffee Shack",
          ctaLabels: ["MENU"],
          brokenLinks: [],
          imageCount: 5,
          htmlTextLength: 650,
        },
      },
    );

    assert.equal(ev.facts.businessModel?.model, "walk_up_coffee_shack");
    assert.equal(ev.facts.emailOwnershipStatus, "invalid");
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.recommendedServices.includes("Web Applications & Portals"), false);
  });

  it("5. Catering business with quote-based conversion -> classified as catering_quote_service, no consumer checkout pitch", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-catering",
        name: "Allez Café",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://www.allezcafechicago.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 116,
        reviews_count: 45,
        email: "hello@allezcafechicago.com",
        phone: "+1 (847) 921-0865",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Allez Café — Catering & Espresso Cart",
          metaDescription: "Specialty mobile espresso cart for Chicago events.",
          cmsOrTech: ["Squarespace"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: "Catering & Espresso Cart",
          ctaLabels: ["Contact Us", "GET A QUOTE"],
          brokenLinks: [],
          hasContactLink: true,
          imageCount: 10,
          htmlTextLength: 850,
        },
      },
    );

    assert.equal(ev.facts.businessModel?.model, "catering_quote_service");
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.findings.some((f) => f.problemKey === "missing_online_ordering"), false);
  });

  it("6. Entertainment venue with event booking -> classified as entertainment_venue, no food-ordering pitch", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-entertainment",
        name: "WhirlyBall",
        category: "Restaurant",
        niche: "Coffee Shop",
        website: "http://www.whirlyball.com/chicago",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 79,
        reviews_count: 2975,
        reviews_rating: 4.5,
        email: "info@whirlyball.com",
        phone: "+1 (773) 486-7777",
        signals: { website_reachable: true, growth_signals: { hiring: true } },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "WhirlyBall Chicago — Events, Dining & Games",
          metaDescription: "Group events, bowling, laser tag, and dining.",
          cmsOrTech: ["Webflow"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: "VIEW YOUR LOCATION",
          ctaLabels: ["Contact Us", "BOOK NOW", "BOOK ONLINE", "View Events & Promotions", "BOOK AN EVENT"],
          brokenLinks: [],
          imageCount: 52,
          htmlTextLength: 1800,
        },
      },
    );

    assert.equal(ev.facts.businessModel?.model, "entertainment_venue");
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.findings.some((f) => f.problemKey === "missing_online_ordering"), false);
  });

  it("7. Church-based coffee counter -> classified as institutional_counter, zero commercial pitches", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-church-coffee",
        name: "CCV Coffee at the District",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://ccv.church/downtownphoenix",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 374,
        reviews_count: 21,
        email: "danstarks@ccv.church",
        phone: "+1 (623) 561-3550",
        instagram: "https://www.instagram.com/ccvonline/",
        signals: { website_reachable: true, growth_signals: { hiring: true } },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "CCV Downtown Phoenix",
          metaDescription: "Christ's Church of the Valley campus.",
          cmsOrTech: [],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: "Downtown Phoenix",
          ctaLabels: ["Get"],
          brokenLinks: [],
          imageCount: 7,
          htmlTextLength: 700,
        },
      },
    );

    assert.equal(ev.facts.businessModel?.model, "institutional_counter");
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
  });

  it("8. Fast responsive website with ©2022 -> does NOT trigger outdated_site_copyright redesign finding", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-fast-2022",
        name: "Modern Espresso Co.",
        category: "Coffee shop",
        website: "https://modernespresso.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 243,
        reviews_count: 350,
        email: "hello@modernespresso.example.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Modern Espresso Co.",
          metaDescription: "Specialty coffee and pastries.",
          cmsOrTech: ["Shopify"],
          ecommerceTools: ["Shopify"],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: "Freshly Roasted Coffee",
          ctaLabels: ["Menu", "Order Online", "Contact Us"],
          brokenLinks: [],
          copyrightYear: 2022,
          imageCount: 18,
          htmlTextLength: 1200,
        },
      },
    );

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.findings.some((f) => f.problemKey === "outdated_site_copyright"), false);
  });

  it("9. Ten-year-old website (©2016) with genuine technical & metadata deficiencies -> strong observed redesign opportunity", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-legacy-2016",
        name: "Mademoiselle Louise",
        category: "Bakery",
        niche: "Coffee Shop",
        website: "http://mademoisellelouise.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 1516,
        reviews_count: 799,
        reviews_rating: 4.5,
        email: "contact@mademoisellelouise.com",
        phone: "+1 (346) 863-6528",
        signals: { website_reachable: true, growth_signals: { hiring: true } },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Mademoiselle Louise Bakery",
          metaDescription: null, // Missing SEO meta description
          cmsOrTech: ["WordPress"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: "Mademoiselle Louise",
          ctaLabels: ["Menu", "Shop", "Contact Us"],
          brokenLinks: [],
          copyrightYear: 2016,
          imageCount: 9,
          htmlTextLength: 900,
        },
      },
    );

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "scored");
    const ageFinding = res.findings.find((f) => f.problemKey === "outdated_site_copyright");
    assert.ok(ageFinding, "Expected corroborated 10-year-old website finding");
    assert.equal(ageFinding.status, "observed");
    assert.ok(ageFinding.severity >= 0.65, `Expected strong severity >= 0.65, got ${ageFinding.severity}`);
    assert.ok(
      res.opportunityScore != null && res.opportunityScore >= 60,
      `Expected strong redesign opportunity >= 60, got ${res.opportunityScore}`,
    );
    assert.deepEqual(res.recommendedServices, ["Website Development"]);
  });

  it("10. Squarespace navigation toggle ('Open Menu Close Menu') without meaningful CTA -> stripped & flagged unverifiable/insufficient_evidence", async () => {
    const sqHtml = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Paper Co. Coffee Bar</title>
      <script src="https://static1.squarespace.com/static/site.js"></script></head>
      <body><button class="header-burger-btn">Open Menu Close Menu</button>
      <img src="p1.jpg"><img src="p2.jpg"></body></html>`;
    const snap = extractWebsiteSignalsFromHtml(sqHtml, "http://www.papercohouston.com", 200);
    assert.deepEqual(snap.ctaLabels, [], "Pure Squarespace nav toggle must be stripped from ctaLabels");

    // Also test legacy stored snapshot where raw ctaLabels still contains ["Open Menu Close Menu"]
    const ev = buildEvidenceBundle(
      {
        id: "p2-paperco",
        name: "Paper Co. Coffee Bar",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "http://www.papercohouston.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 86,
        reviews_count: 403,
        email: "info@papercohouston.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Paper Co. Coffee Bar",
          metaDescription: "Houston coffee bar",
          cmsOrTech: ["Squarespace"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: null,
          ctaLabels: ["Open Menu Close Menu"],
          brokenLinks: [],
          imageCount: 12,
          htmlTextLength: 400,
        },
      },
    );

    assert.equal(ev.facts.meaningfulCtaCount, 0);
    assert.equal(ev.websiteAccess, "unverifiable");
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "insufficient_evidence");
    assert.equal(res.opportunityScore, null);
  });

  it("11. Third-party directory website mistakenly associated with a business -> third_party_directory & insufficient_evidence", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-wormhole-dir",
        name: "The Wormhole Coffee",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://thewormholecoffee.shop",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 1293,
        reviews_count: 0,
        email: "placejoys.com@gmail.com",
        phone: "+1 (773) 661-2468",
        instagram: "https://www.instagram.com/placejoys/",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "The Wormhole Coffee in Chicago",
          heroHeadline: "The Wormhole Coffee in Chicago",
          ctaLabels: ["Explore"],
          hasMobileViewport: true,
          imageCount: 22,
          htmlTextLength: 900,
        },
      },
    );

    assert.equal(ev.facts.websiteOwnershipStatus, "third_party_directory");
    assert.equal(ev.websiteAccess, "unverifiable");
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "insufficient_evidence");
    assert.equal(res.opportunityScore, null);
    assert.equal(res.findings.length, 0);
  });

  it("12. Third-party font/template email incorrectly associated with a business -> flagged invalid/mismatch & zero email actionability credit", () => {
    // Known font designer email (hello@rfuenzalida.com)
    const fontEmail = evaluateEmailQuality(
      "hello@rfuenzalida.com",
      "https://deseoacoffeeshack.com",
      "Deseo A Coffee Shack",
    );
    assert.equal(fontEmail.status, "invalid");

    // Malformed domain-as-handle Instagram URL
    const badIg = evaluateInstagramQuality(
      "https://www.instagram.com/deseoacoffeeshack.com/",
      "https://deseoacoffeeshack.com",
      "Deseo A Coffee Shack",
    );
    assert.equal(badIg.status, "invalid");

    // Unknown third-party agency/developer custom domain email (unrelated to business)
    const agencyEmail = evaluateEmailQuality(
      "support@randomwebagency.co",
      "https://deseoacoffeeshack.com",
      "Deseo A Coffee Shack",
    );
    assert.equal(agencyEmail.domainType, "third_party");

    // Embedded third-party domain inside Gmail local part
    const dirGmail = evaluateEmailQuality(
      "placejoys.com@gmail.com",
      "https://thewormholecoffee.shop",
      "The Wormhole Coffee",
    );
    assert.equal(dirGmail.status, "invalid");
  });

  it("13. Casual sit-down restaurant legitimately needing BOTH reservations and online ordering -> emits both independently", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-both-res-order",
        name: "Casa Sol Kitchen",
        category: "Mexican restaurant",
        niche: "Restaurant",
        website: "https://casasolkitchen.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 480,
        reviews_count: 820,
        reviews_rating: 4.6,
        email: "hello@casasolkitchen.example.com",
        phone: "+1 (602) 555-0192",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Casa Sol Kitchen — Dine-In & Takeout Mexican Restaurant",
          metaDescription: "Fresh Mexican dining and takeout in Phoenix.",
          cmsOrTech: ["WordPress"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: "Neighborhood Mexican Dining & Takeout",
          ctaLabels: ["Dine-In Menu", "Takeout Menu", "Contact Us"],
          brokenLinks: [],
          imageCount: 16,
          htmlTextLength: 1200,
        },
      },
    );

    assert.equal(ev.facts.businessModel?.model, "casual_sit_down_restaurant");
    assert.equal(ev.facts.businessModel?.supportsReservations, true);
    assert.equal(ev.facts.businessModel?.supportsOnlineOrdering, true);

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "scored");
    assert.ok(res.findings.some((f) => f.problemKey === "missing_online_booking"), "Should identify missing reservations");
    assert.ok(res.findings.some((f) => f.problemKey === "missing_online_ordering"), "Should identify missing online ordering");
    assert.deepEqual(res.recommendedServices, ["Website Development"]);
  });

  it("14. Single-location cafe (static non-CMS) where standard commerce integration is preferable to a custom portal -> Website/E-Commerce Dev ONLY, NEVER Web Applications & Portals", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p2-single-cafe",
        name: "Cornerstone Roasters",
        category: "Coffee shop",
        niche: "Coffee Shop",
        website: "https://cornerstoneroasters.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 286,
        reviews_count: 552,
        reviews_rating: 4.7,
        email: "hello@cornerstoneroasters.example.com",
        phone: "+1 (602) 396-7215",
        instagram: "https://www.instagram.com/cornerstoneroasters/",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Cornerstone Roasters Phoenix",
          metaDescription: "Specialty coffee in downtown Phoenix.",
          cmsOrTech: [],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: "House Classics",
          ctaLabels: ["Contact", "Menu"],
          brokenLinks: [],
          imageCount: 17,
          htmlTextLength: 950,
        },
      },
    );

    assert.equal(ev.facts.businessModel?.model, "specialty_coffee_shop");
    assert.equal(ev.facts.businessModel?.justifiesCustomOrderingPortal, false);

    // Against prodProfile (Website Dev + Web Apps + Mobile + AI + Automation):
    const prodRes = await runCouncilAudit(ev, prodProfile);
    assert.equal(prodRes.auditStatus, "scored");
    assert.deepEqual(prodRes.recommendedServices, ["Website Development"]);
    assert.equal(prodRes.recommendedServices.includes("Web Applications & Portals"), false);
    assert.equal(prodRes.recommendedServices.includes("Mobile Applications"), false);

    // Against fullCommerceProfile (includes E-Commerce Development):
    const commRes = await runCouncilAudit(ev, fullCommerceProfile);
    assert.equal(commRes.auditStatus, "scored");
    assert.ok(commRes.recommendedServices.includes("Website Development"));
    assert.ok(commRes.recommendedServices.includes("E-Commerce Development"));
    assert.equal(
      commRes.recommendedServices.includes("Web Applications & Portals"),
      false,
      "Single-location cafe must prefer Website/E-Commerce integration over custom Web Applications & Portals",
    );
  });
});
