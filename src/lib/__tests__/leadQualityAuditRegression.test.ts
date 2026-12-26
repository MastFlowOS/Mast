import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateNicheRelevance, normalizeBusinessCategory } from "../nicheRelevance.js";
import { interleavePoolCandidatesByNiche } from "../poolLookup.js";
import {
  evaluateEmailQuality,
  evaluateInstagramQuality,
  evaluatePhoneQuality,
  classifySharedEmails,
  normalizeInternationalPhone,
} from "../contactQuality.js";
import { isValidEmail, isValidPhone, sanitizeLeadContacts } from "../leadValidation.js";
import { extractInstagramHandle, normalizeInstagram } from "../instagram.js";
import { normalizeBrandDomain } from "../brandDedup.js";
import { canonicalPlaceId } from "../placeId.js";
import { evaluateWebsiteAnalysisStatus, explainOpportunity } from "../../scoring/explainOpportunity.js";
import { leadsToCSV } from "../leadExport.js";
import type { Lead } from "../api.js";

describe("Category & Relevance Regression Tests", () => {
  it("classifies restaurant, coffee shop, and bakery accurately", () => {
    assert.equal(evaluateNicheRelevance("Restaurant", "Italian restaurant", "Bella Pasta").status, "match");
    assert.equal(evaluateNicheRelevance("Coffee Shop", "Coffee shop", "Bean & Leaf").status, "match");
    assert.equal(evaluateNicheRelevance("Bakery", "Artisan bakery", "Flour Craft").status, "match");
  });

  it("supports multi-category search configurations with OR semantics", () => {
    const query = "Restaurant, Coffee Shop, Bakery";
    assert.equal(evaluateNicheRelevance(query, "Italian restaurant", "Osteria Roma").status, "match");
    assert.equal(evaluateNicheRelevance(query, "Coffee shop", "Morning Brew").status, "match");
    assert.equal(evaluateNicheRelevance(query, "Bakery", "Golden Croissant").status, "match");
  });

  it("rejects clearly unrelated businesses (libraries, indoor playgrounds, coworking spaces)", () => {
    const query = "Restaurant, Coffee Shop, Bakery";
    assert.equal(
      evaluateNicheRelevance(query, "Public library", "Neighborhood Library").status,
      "mismatch",
    );
    assert.equal(
      evaluateNicheRelevance(query, "Indoor playground", "Kids Fun Zone").status,
      "mismatch",
    );
    assert.equal(
      evaluateNicheRelevance(query, "Children's amusement center", "Play World").status,
      "mismatch",
    );
    assert.equal(
      evaluateNicheRelevance(query, "Coworking space", "Shared Desk Hub").status,
      "mismatch",
    );
  });

  it("enforces pure single-niche matching while supporting explicit multi-niche OR queries", () => {
    assert.equal(evaluateNicheRelevance("Coffee Shop", "Bakery cafe", "Sunrise Bakehouse").status, "match");
    assert.equal(evaluateNicheRelevance("Coffee Shop, Bakery", "Bakery", "Artisan Loaves").status, "match");
    assert.equal(evaluateNicheRelevance("Coffee Shop", "Bakery", "Artisan Loaves").status, "mismatch");
    assert.equal(evaluateNicheRelevance("Restaurant", "Cafe & Bakery", "Bistro Tartine").status, "mismatch");
    assert.equal(evaluateNicheRelevance("Restaurant, Bakery", "Cafe & Bakery", "Bistro Tartine").status, "match");
  });

  it("interleaves multi-niche pool candidates instead of starving sibling niches", () => {
    const coffee = Array.from({ length: 5 }, (_, i) => ({
      business_id: `coffee-${i}`,
      opportunity_score: 80,
      discoveryNiche: "Coffee Shop",
    }));
    const restaurant = Array.from({ length: 5 }, (_, i) => ({
      business_id: `rest-${i}`,
      opportunity_score: 80,
      discoveryNiche: "Restaurant",
    }));
    const bakery = Array.from({ length: 5 }, (_, i) => ({
      business_id: `bakery-${i}`,
      opportunity_score: 80,
      discoveryNiche: "Bakery",
    }));

    const interleaved = interleavePoolCandidatesByNiche([coffee, restaurant, bakery]).slice(0, 9);
    const niches = new Set(interleaved.map((c) => c.discoveryNiche));
    assert.deepEqual(niches, new Set(["Coffee Shop", "Restaurant", "Bakery"]));
    assert.equal(interleaved[0].discoveryNiche, "Coffee Shop");
    assert.equal(interleaved[1].discoveryNiche, "Restaurant");
    assert.equal(interleaved[2].discoveryNiche, "Bakery");
  });

  it("preserves individual business category cleanly", () => {
    assert.equal(normalizeBusinessCategory("  Italian restaurant  "), "Italian restaurant");
    assert.equal(normalizeBusinessCategory("   "), null);
    assert.equal(normalizeBusinessCategory(null), null);
  });
});

describe("Contact Data Quality Regression Tests", () => {
  it("classifies valid business email as matched and Gmail as unverified (not rejected)", () => {
    const own = evaluateEmailQuality("hello@artisanroasters.com", "https://artisanroasters.com", "Artisan Roasters");
    assert.equal(own.status, "matched");
    assert.equal(own.domainType, "business");

    const gmail = evaluateEmailQuality("artisanroasters@gmail.com", "https://artisanroasters.com", "Artisan Roasters");
    assert.equal(gmail.status, "unverified");
    assert.equal(gmail.domainType, "public_provider");
    assert.equal(isValidEmail("artisanroasters@gmail.com"), true);
  });

  it("rejects malformed, disposable, and third-party vendor/font/ordering SaaS emails", () => {
    assert.equal(evaluateEmailQuality("not-an-email", null, "Test").status, "invalid");
    assert.equal(evaluateEmailQuality("support@getsauce.com", "https://mybistro.com", "My Bistro").status, "invalid");
    assert.equal(evaluateEmailQuality("team@latofonts.com", "https://mybistro.com", "My Bistro").status, "invalid");
    assert.equal(evaluateEmailQuality("temp@mailinator.com", "https://mybistro.com", "My Bistro").status, "invalid");
    assert.equal(evaluateEmailQuality("", null, "Test").status, "missing");
  });

  it("distinguishes multi-location brand shared emails from duplicate emails on unrelated businesses", () => {
    const map = classifySharedEmails([
      { id: 1, businessName: "Blue Bottle - Downtown", website: "https://bluebottlecoffee.com/downtown", email: "hello@bluebottlecoffee.com" },
      { id: 2, businessName: "Blue Bottle - Midtown", website: "https://bluebottlecoffee.com/midtown", email: "hello@bluebottlecoffee.com" },
      { id: 3, businessName: "Taco Fiesta", website: "https://tacofiesta.com", email: "agency@thirdparty.io" },
      { id: 4, businessName: "Green Leaf Bakery", website: "https://greenleafbakery.com", email: "agency@thirdparty.io" },
      { id: 5, businessName: "Solo Espresso", website: "https://soloespresso.com", email: "info@soloespresso.com" },
    ]);

    assert.equal(map.get(1), "multi_location_brand");
    assert.equal(map.get(2), "multi_location_brand");
    assert.equal(map.get(3), "duplicate_unrelated_business");
    assert.equal(map.get(4), "duplicate_unrelated_business");
    assert.equal(map.get(5), "unique");
  });

  it("validates Instagram profiles and rejects /location/, /explore/, /wix/, and non-Instagram URLs", () => {
    assert.equal(extractInstagramHandle("https://www.instagram.com/location/"), null);
    assert.equal(extractInstagramHandle("https://www.instagram.com/explore/"), null);
    assert.equal(extractInstagramHandle("https://www.instagram.com/accounts/login/"), null);
    assert.equal(extractInstagramHandle("https://www.instagram.com/wix/"), null);
    assert.equal(extractInstagramHandle("https://lasandwicherie.com/location/miami"), null);

    const valid = evaluateInstagramQuality("https://instagram.com/artisanroasters", "https://artisanroasters.com", "Artisan Roasters");
    assert.equal(valid.status, "matched");
    assert.equal(valid.profileUrl, "https://www.instagram.com/artisanroasters/");

    const unrelated = evaluateInstagramQuality("https://instagram.com/randomperson99", "https://artisanroasters.com", "Artisan Roasters");
    assert.equal(unrelated.status, "unverified");

    const missing = evaluateInstagramQuality(null, "https://artisanroasters.com", "Artisan Roasters");
    assert.equal(missing.status, "missing");

    const lead = { instagram: "https://www.instagram.com/wix/", email: "info@goodcafe.com" };
    const dropped = sanitizeLeadContacts(lead);
    assert.deepEqual(dropped, ["instagram"]);
    assert.equal(lead.instagram, "");
  });

  it("validates and normalizes international phone numbers while rejecting placeholders", () => {
    assert.equal(normalizeInternationalPhone("+1 (713) 555-0199"), "+17135550199");
    assert.equal(normalizeInternationalPhone("+44 20 7946 0958"), "+442079460958");
    assert.equal(evaluatePhoneQuality("+1 713-555-0199").status, "matched");
    assert.equal(evaluatePhoneQuality("713-555-0199").status, "unverified");
    assert.equal(isValidPhone("1234567890"), false);
    assert.equal(isValidPhone("0000000000"), false);
    assert.equal(evaluatePhoneQuality("1234567890").status, "invalid");
  });
});

describe("Identity, Brand Dedup & Qualification Honesty Tests", () => {
  it("canonicalizes duplicate Place IDs and treats ordering SaaS domains as non-brand domains", () => {
    assert.equal(
      canonicalPlaceId("ChIJN1t_tDeuEmsRUsoyG83frY4"),
      canonicalPlaceId("  ChIJN1t_tDeuEmsRUsoyG83frY4  "),
    );
    assert.equal(normalizeBrandDomain("https://www.getsauce.com/order/bistro"), null);
    assert.equal(normalizeBrandDomain("https://www.artisanroasters.com/menu"), "artisanroasters.com");
    assert.equal(normalizeBrandDomain("http://artisanroasters.com/?utm=1"), "artisanroasters.com");
  });

  it("reports explicit unknown status when website analysis has not been performed", () => {
    const unanalyzed = { website: "https://mybakery.com" };
    assert.equal(evaluateWebsiteAnalysisStatus(unanalyzed), "unknown");
    const explanation = explainOpportunity(
      unanalyzed,
      {
        score: 50,
        breakdown: { website: 40, branding: 40, social: 40, growth: 0, newness: 40, tech: 40 },
      },
      "programming_tech",
    );
    const webReason = explanation.reasons.find((r) => r.component === "website");
    assert.ok(webReason?.detail.toLowerCase().includes("unknown"));
  });
});

describe("CSV Export Integrity Regression Tests", () => {
  it("exports separate Niche and Business Category, normalizes IG, drops invalid contacts, and leaves missing fields empty", () => {
    const leads: Lead[] = [
      {
        id: 101,
        businessId: "biz-1",
        businessName: "Osteria Roma",
        instagramHandle: "https://instagram.com/osteriaroma",
        email: "info@osteriaroma.com",
        website: "https://osteriaroma.com",
        phone: "+1 713-555-0199",
        niche: "Restaurant",
        category: "Italian restaurant",
        location: "Houston, TX",
        status: "new",
        igFollowers: null,
        igBio: null,
        tags: null,
        priority: null,
        notes: null,
        opportunityScore: 78,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      {
        id: 102,
        businessId: "biz-2",
        businessName: "Java Coffee & Tea",
        instagramHandle: "https://www.instagram.com/wix/",
        email: "support@getsauce.com",
        website: "https://javacoffeetea.com",
        phone: null,
        niche: "Coffee Shop",
        category: "Coffee shop",
        location: "Houston, TX",
        status: "new",
        igFollowers: null,
        igBio: null,
        tags: null,
        priority: null,
        notes: null,
        opportunityScore: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
    ];

    const csv = leadsToCSV(leads);
    const lines = csv.split("\n");
    assert.equal(lines.length, 3);
    const parseRow = (line: string) => line.split('","').map((c) => c.replace(/^"|"$/g, ""));
    const headers = parseRow(lines[0]);
    const row1 = parseRow(lines[1]);
    const row2 = parseRow(lines[2]);

    const col = (row: string[], name: string) => row[headers.indexOf(name)];

    // Row 1: valid business
    assert.equal(col(row1, "Niche"), "Restaurant");
    assert.equal(col(row1, "Business Category"), "Italian restaurant");
    assert.equal(col(row1, "Instagram Handle"), "https://www.instagram.com/osteriaroma/");
    assert.equal(col(row1, "Email"), "info@osteriaroma.com");
    assert.equal(col(row1, "Email Status"), "matched");
    assert.equal(col(row1, "Shared Email"), "unique");
    assert.equal(col(row1, "Instagram Status"), "matched");
    assert.equal(col(row1, "Phone Status"), "matched");
    assert.equal(col(row1, "Opportunity Score"), "78");
    // Missing fields remain strictly empty (never fabricated)
    assert.equal(col(row1, "IG Followers"), "");
    assert.equal(col(row1, "IG Bio"), "");
    assert.equal(col(row1, "Tags"), "");
    assert.equal(col(row1, "Priority"), "");
    assert.equal(col(row1, "Notes"), "");

    // Row 2: invalid IG (/wix/) and invalid SaaS email (getsauce.com) are not exported as valid contacts
    assert.equal(col(row2, "Niche"), "Coffee Shop");
    assert.equal(col(row2, "Business Category"), "Coffee shop");
    assert.equal(col(row2, "Instagram Handle"), "");
    assert.equal(col(row2, "Instagram Status"), "invalid");
    assert.equal(col(row2, "Email"), "");
    assert.equal(col(row2, "Email Status"), "invalid");
    assert.equal(col(row2, "Phone Status"), "missing");
    assert.equal(col(row2, "Opportunity Score"), "");
  });
});
