import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractWebsiteSignalsFromHtml } from "../../lib/leadInvestigate.js";
import { isValidEmail } from "../../lib/leadValidation.js";
import { evaluateEmailQuality } from "../../lib/contactQuality.js";
import { buildEvidenceBundle } from "../evidenceCollector.js";
import { buildFreelancerServiceProfile } from "../serviceCatalog.js";
import { runCouncilAudit } from "../runner.js";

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

describe("Phase 2.2 — 1. Tightened outdated_site_copyright Rules", () => {
  it("Minuti Coffee (#3463): ©2023 + 1961ms + WooCommerce + Pickup/Delivery -> no_opportunity", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p22-minuti",
        name: "Minuti Coffee",
        category: "Cafe",
        niche: "Coffee Shop",
        website: "https://www.minuticoffee.com/locations/houston-tx-midtown",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 1961,
        reviews_count: 403,
        reviews_rating: 4.4,
        email: "feel@home.the",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Home - Minuti Coffee",
          metaDescription: null,
          cmsOrTech: ["WordPress", "WooCommerce"],
          ecommerceTools: ["WooCommerce"],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: null,
          ctaLabels: [
            "Find a Location Near You!",
            "Shop",
            "Our Menu",
            "Order Delivery (Doordash)",
            "Order Pickup or Delivery",
            "Contact",
            "Shop Minuti",
          ],
          brokenLinks: [],
          copyrightYear: 2023,
          imageCount: 25,
          htmlTextLength: 1800,
          evidenceSourceUrl: "https://minuticoffee.com/",
          usedRootDomainFallback: true,
        },
      },
    );

    assert.equal(ev.facts.emailOwnershipStatus, "invalid");
    assert.equal(ev.facts.hasOrderingCapability, true);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
    assert.equal(res.findings.length, 0);
  });

  it("Copyright age of 3-5 years + 1800ms load does NOT trigger outdated_site_copyright", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p22-mid-age",
        name: "Modern Bakery",
        category: "Bakery",
        website: "https://modernbakery.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 1800,
        reviews_count: 310,
        reviews_rating: 4.7,
        email: "hello@modernbakery.example.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Modern Bakery",
          metaDescription: "Fresh bread daily.",
          cmsOrTech: ["Shopify"],
          ecommerceTools: ["Shopify"],
          hasMobileViewport: true,
          heroHeadline: "Fresh Bread Daily",
          ctaLabels: ["Order Online", "Menu"],
          brokenLinks: [],
          copyrightYear: 2022,
          imageCount: 15,
          htmlTextLength: 1100,
        },
      },
    );
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
  });

  it("Old copyright date ALONE (©2016 with zero material defects) does NOT create an opportunity", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p22-old-clean",
        name: "Classic Roasters",
        category: "Coffee shop",
        website: "https://classicroasters.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 420,
        reviews_count: 500,
        reviews_rating: 4.8,
        email: "hello@classicroasters.example.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Classic Roasters",
          metaDescription: "Small-batch specialty coffee since 2016.",
          cmsOrTech: ["Shopify"],
          ecommerceTools: ["Shopify"],
          hasMobileViewport: true,
          heroHeadline: "Classic Roasters",
          ctaLabels: ["Order Online", "Shop Coffee"],
          brokenLinks: [],
          copyrightYear: 2016,
          imageCount: 14,
          htmlTextLength: 1000,
        },
      },
    );
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
  });

  it("Copyright age >= 6 years WITH material defect (>= 3000ms load) AND Mademoiselle Louise (#3443) remain VALID", async () => {
    const slowLegacyEv = buildEvidenceBundle(
      {
        id: "p22-slow-legacy",
        name: "Heritage Bistro",
        category: "Bakery",
        website: "https://heritagebistro.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 3400,
        reviews_count: 420,
        reviews_rating: 4.6,
        email: "info@heritagebistro.example.com",
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Heritage Bistro",
          metaDescription: "Local bakery.",
          cmsOrTech: ["WordPress"],
          ecommerceTools: ["WooCommerce"],
          hasMobileViewport: true,
          heroHeadline: "Heritage Bistro",
          ctaLabels: ["Shop", "Menu"],
          brokenLinks: [],
          copyrightYear: 2019,
          imageCount: 10,
          htmlTextLength: 900,
        },
      },
    );
    const slowRes = await runCouncilAudit(slowLegacyEv, prodProfile);
    assert.equal(slowRes.auditStatus, "scored");
    assert.ok(slowRes.findings.some((f) => f.problemKey === "outdated_site_copyright" && f.status === "observed"));

    const mademoiselleEv = buildEvidenceBundle(
      {
        id: "p22-mademoiselle",
        name: "Mademoiselle Louise",
        category: "Bakery",
        website: "http://mademoisellelouise.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 1516,
        reviews_count: 799,
        reviews_rating: 4.7,
        email: "contact@mademoisellelouise.com",
        signals: { website_reachable: true, growth_signals: { hiring: true } },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Mademoiselle Louise Bakery",
          metaDescription: null,
          cmsOrTech: ["WordPress"],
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
    const madRes = await runCouncilAudit(mademoiselleEv, prodProfile);
    assert.equal(madRes.auditStatus, "scored");
    assert.ok(madRes.findings.some((f) => f.problemKey === "outdated_site_copyright" && f.status === "observed"));
    assert.deepEqual(madRes.recommendedServices, ["Website Development"]);
  });
});

describe("Phase 2.2 — 2. Ordering CTA Recognition & Non-Truncation", () => {
  it("Recognizes Place Your Order, Place an Order, Place an Order Online, Order Online, Order Pickup, Start an Order — and NEVER confuses static menu/catering links", () => {
    const validOrderCtas = [
      "Place Your Order",
      "Place an Order",
      "Place an Order Online",
      "Order Online",
      "Order Pickup",
      "Start an Order",
    ];
    for (const label of validOrderCtas) {
      const ev = buildEvidenceBundle(
        {
          id: `p22-order-${label}`,
          name: "Test Shop",
          category: "Coffee shop",
          website: "https://testshop.example.com",
          ssl_valid: true,
          reviews_count: 200,
          reviews_rating: 4.5,
          signals: { website_reachable: true },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            title: "Test Shop",
            hasMobileViewport: true,
            heroHeadline: "Test Shop",
            ctaLabels: ["Menu", label],
            imageCount: 5,
            htmlTextLength: 600,
          },
        },
      );
      assert.equal(ev.facts.hasOrderingCapability, true, `"${label}" must set hasOrderingCapability=true`);
    }

    const nonOrderCtas = ["Catering Menu", "View Menu", "Download Menu", "Request Catering"];
    const evNon = buildEvidenceBundle(
      {
        id: "p22-non-order",
        name: "Static Menu Shop",
        category: "Coffee shop",
        website: "https://staticmenu.example.com",
        ssl_valid: true,
        reviews_count: 200,
        reviews_rating: 4.5,
        signals: { website_reachable: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Static Menu Shop",
          hasMobileViewport: true,
          heroHeadline: "Static Menu Shop",
          ctaLabels: nonOrderCtas,
          imageCount: 5,
          htmlTextLength: 600,
        },
      },
    );
    assert.equal(evNon.facts.hasOrderingCapability, false);
    assert.equal(evNon.facts.techEcommerce, null);
  });

  it("Bubble Boba (#3453) live HTML with CTA #7 'Place Your Order' preserves ordering signal (never truncated by old 5-CTA cap) -> no_opportunity", async () => {
    const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Boba Drinks & Cafe | Bubble Boba Downtown | Houston, TX</title>
      <meta name="description" content="Bubble Boba Houston locations."></head>
      <body><h1>Boba Drinks, Coffee, and Cafe in Downtown Houston</h1>
      <a href="/menu">Menu</a>
      <a href="/texas">Contact Texas Ave Location</a>
      <a href="/gessner">Contact Gessner Rd Location</a>
      <a href="/pasadena">Contact Pasadena, TX Location</a>
      <a href="/richmond">Contact Richmond, TX Location</a>
      <a href="/catering">Request Catering</a>
      <a href="/order">Place Your Order</a>
      <a href="/contact">contact us</a>
      <img src="a.jpg"><img src="b.jpg"></body></html>`;
    const snap = extractWebsiteSignalsFromHtml(html, "https://www.bubblebobahouston.com/", 200);
    assert.ok(
      snap.ctaLabels?.includes("Place Your Order"),
      `Ordering CTA #7 must NEVER be truncated; got ${JSON.stringify(snap.ctaLabels)}`,
    );
    assert.equal(snap.detectedLocationCount, 4);

    const ev = buildEvidenceBundle(
      {
        id: "p22-bubbleboba-live",
        name: "Bubble Boba Downtown",
        category: "Coffee shop",
        website: "https://www.bubblebobahouston.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 123,
        reviews_count: 98,
        reviews_rating: 4.4,
        email: "bubblebobatx@gmail.com",
        signals: { website_reachable: true },
      },
      { httpSnapshot: snap },
    );

    assert.equal(ev.facts.hasOrderingCapability, true);
    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(res.auditStatus, "no_opportunity");
    assert.equal(res.opportunityScore, 0);
  });
});

describe("Phase 2.2 — 3. Stop Weak Inferred Missing-Ordering on Clean Modern Single-Location Cafes", () => {
  const cleanModernCafes = [
    {
      id: "p22-lavita-live",
      name: "La Vita Coffee",
      category: "Coffee shop",
      website: "https://washingtonpatio.com/lavitacoffee/",
      cmsOrTech: ["WordPress", "WooCommerce"],
      ecommerceTools: ["WooCommerce"],
      loadTimeMs: 2289,
      reviewsCount: 585,
      ctaLabels: ["La Vita Menu", "Food Menu", "Catering Menu", "Contact Us"],
      email: "contact@lavitacoffee.com",
    },
    {
      id: "p22-agora",
      name: "Agora",
      category: "Coffee shop",
      website: "https://www.agorahouston.com",
      cmsOrTech: ["Webflow", "Square"],
      ecommerceTools: [],
      loadTimeMs: 119,
      reviewsCount: 3603,
      ctaLabels: ["Menu", "View On Instagram"],
      email: "info@agorahouston.com",
    },
    {
      id: "p22-kahvi",
      name: "Kahvi Coffee and Cafe",
      category: "Coffee shop",
      website: "https://www.drinkkahvi.com",
      cmsOrTech: ["Squarespace"],
      ecommerceTools: [],
      loadTimeMs: 127,
      reviewsCount: 400,
      ctaLabels: ["MENU", "CONTACT"],
      email: "info@drinkkahvi.com",
    },
    {
      id: "p22-giant",
      name: "Giant Coffee",
      category: "Coffee shop",
      website: "https://www.giantcoffeeaz.com",
      cmsOrTech: ["Webflow"],
      ecommerceTools: [],
      loadTimeMs: 286,
      reviewsCount: 552,
      ctaLabels: ["Contact", "Menu"],
      email: "hello@giantcoffeeaz.com",
    },
    {
      id: "p22-coffeegarden",
      name: "The Coffee Garden",
      category: "Coffee shop",
      website: "https://thecoffeegarden.com/galleria-coffee-shop",
      cmsOrTech: ["WordPress"],
      ecommerceTools: [],
      loadTimeMs: 713,
      reviewsCount: 455,
      ctaLabels: ["Menu", "Contact", "Coffee Menu"],
      email: "info@thecoffeegarden.com",
    },
    {
      id: "p22-empire",
      name: "Empire Café",
      category: "Cafe",
      website: "https://empirecafe.com",
      cmsOrTech: ["WordPress", "Elementor"],
      ecommerceTools: [],
      loadTimeMs: 243,
      reviewsCount: 3266,
      ctaLabels: ["Menu", "Contact Us", "See The Menu"],
      email: "empirecafe94@gmail.com",
    },
  ];

  for (const cafe of cleanModernCafes) {
    it(`Clean modern single-location cafe ${cafe.name} -> no_opportunity (never promoted solely from missing homepage ordering button)`, async () => {
      const ev = buildEvidenceBundle(
        {
          id: cafe.id,
          name: cafe.name,
          category: cafe.category,
          website: cafe.website,
          ssl_valid: true,
          website_is_weak: false,
          load_time_ms: cafe.loadTimeMs,
          reviews_count: cafe.reviewsCount,
          reviews_rating: 4.5,
          email: cafe.email,
          signals: { website_reachable: true },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            title: cafe.name,
            metaDescription: `${cafe.name} specialty coffee.`,
            cmsOrTech: cafe.cmsOrTech,
            ecommerceTools: cafe.ecommerceTools,
            bookingTools: [],
            hasMobileViewport: true,
            heroHeadline: cafe.name,
            ctaLabels: cafe.ctaLabels,
            brokenLinks: [],
            imageCount: 15,
            htmlTextLength: 1100,
          },
        },
      );
      const res = await runCouncilAudit(ev, prodProfile);
      assert.equal(res.auditStatus, "no_opportunity", `${cafe.name} should be no_opportunity, got ${res.auditStatus} (${res.opportunityScore})`);
      assert.equal(res.opportunityScore, 0);
    });
  }

  it("Multi-location cafe on a modern CMS without ordering does NOT automatically receive a custom Web Applications & Portals recommendation", async () => {
    const ev = buildEvidenceBundle(
      {
        id: "p22-multiloc-wp",
        name: "Twin Roast Coffee",
        category: "Coffee shop",
        website: "https://twinroast.example.com",
        ssl_valid: true,
        website_is_weak: false,
        load_time_ms: 350,
        reviews_count: 320,
        reviews_rating: 4.6,
        email: "hello@twinroast.example.com",
        signals: { website_reachable: true, multi_location: true },
      },
      {
        httpSnapshot: {
          checked: true,
          reachable: true,
          statusCode: 200,
          title: "Twin Roast Coffee",
          metaDescription: "Two locations serving coffee.",
          cmsOrTech: ["WordPress"],
          ecommerceTools: [],
          bookingTools: [],
          hasMobileViewport: true,
          heroHeadline: "Two Locations",
          ctaLabels: ["Menu", "Contact North Location", "Contact South Location"],
          brokenLinks: [],
          imageCount: 10,
          htmlTextLength: 900,
        },
      },
    );

    const res = await runCouncilAudit(ev, prodProfile);
    assert.equal(
      res.recommendedServices.includes("Web Applications & Portals"),
      false,
      "2-location WordPress cafe must NOT automatically receive a custom Web Applications & Portals recommendation",
    );
  });
});

describe("Phase 2.2 — 4. Email Validation (Invalid Pseudo-TLD Rejection Without Overcorrecting)", () => {
  it("Rejects feel@home.the and malformed/non-IANA pseudo-TLD addresses", () => {
    assert.equal(isValidEmail("feel@home.the"), false);
    assert.equal(isValidEmail("contact@site.local"), false);
    assert.equal(isValidEmail("info@company.invalid"), false);
    assert.equal(isValidEmail("user@domain.and"), false);
    assert.equal(isValidEmail("a..b@valid.com"), false);
    assert.equal(isValidEmail(".leading@valid.com"), false);
    assert.equal(isValidEmail("trailing.@valid.com"), false);

    const q = evaluateEmailQuality("feel@home.the", "https://minuticoffee.com", "Minuti Coffee");
    assert.equal(q.status, "invalid");
  });

  it("Accepts normal commercial domains, valid uncommon TLDs, international ccTLDs, and public Gmail/Yahoo", () => {
    // Normal commercial domains
    assert.equal(isValidEmail("info@otrocafe.com"), true);
    assert.equal(isValidEmail("contact@mademoisellelouise.com"), true);

    // Valid uncommon ICANN gTLDs
    assert.equal(isValidEmail("hello@roaster.coffee"), true);
    assert.equal(isValidEmail("order@bistro.cafe"), true);
    assert.equal(isValidEmail("dan@campus.church"), true);
    assert.equal(isValidEmail("team@studio.design"), true);
    assert.equal(isValidEmail("chef@trattoria.kitchen"), true);
    assert.equal(isValidEmail("contact@shop.berlin"), true);

    // Valid international ccTLD emails (including .in, .it, .at, .co.uk, .com.mx, .fr, .jp)
    assert.equal(isValidEmail("info@cafe.co.uk"), true);
    assert.equal(isValidEmail("hola@cafeteria.com.mx"), true);
    assert.equal(isValidEmail("bonjour@boulangerie.fr"), true);
    assert.equal(isValidEmail("hello@roasters.in"), true);
    assert.equal(isValidEmail("ciao@caffe.it"), true);
    assert.equal(isValidEmail("info@shop.jp"), true);

    // Public Gmail/Yahoo addresses preserved honestly as public_provider
    const gmail = evaluateEmailQuality("empirecafe94@gmail.com", "https://empirecafe.com", "Empire Café");
    assert.equal(gmail.status, "unverified");
    assert.equal(gmail.domainType, "public_provider");
    const yahoo = evaluateEmailQuality("owner@yahoo.com", "https://examplecafe.com", "Example Cafe");
    assert.equal(yahoo.status, "unverified");
    assert.equal(yahoo.domainType, "public_provider");
  });

  it("Preserves existing third-party ownership mismatch protections", () => {
    const fontEmail = evaluateEmailQuality("hello@rfuenzalida.com", "https://deseoacoffeeshack.com", "Deseo A Coffee Shack");
    assert.equal(fontEmail.status, "invalid");

    const dirGmail = evaluateEmailQuality("placejoys.com@gmail.com", "https://thewormholecoffee.shop", "The Wormhole Coffee");
    assert.equal(dirGmail.status, "invalid");

    const thirdParty = evaluateEmailQuality("support@unrelatedagency.co", "https://localcafe.com", "Local Cafe");
    assert.equal(thirdParty.domainType, "third_party");
  });
});
