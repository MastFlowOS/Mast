/**
 * MAST — Phase 2: Universal Niche Purity Hardening (TypeScript Regression Suite)
 *
 * Verifies:
 *   1. All 7 required Coffee Shop rejections when contradictory website or
 *      secondary Google Maps category evidence is present.
 *   2. TownHall is NEVER automatically accepted as a coffee shop (classified as
 *      ambiguous with reviewRequired when weak coffee mention exists alongside
 *      an explicit restaurant headline, or mismatch without coffee mention).
 *   3. All 10 required legitimate specialty coffee / hybrid coffee preservations.
 *   4. Missing website/secondary evidence never invents a mismatch.
 *   5. Universal cross-niche secondary-category and website-title contradiction checks.
 *   6. End-to-end candidatePipeline.ts pre-enrichment & post-enrichment enforcement
 *      and raw_data.categories persistence without DB migrations.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateNicheRelevance } from "../nicheRelevance.js";
import { processDiscoveredCandidate } from "../../discovery/candidatePipeline.js";
import type { EngineLead } from "../../scraperBridge/pythonBridge.js";

describe("Phase 2 — Universal Niche Purity Hardening", () => {
  describe("1. Required Coffee Shop Rejections (Contradictory Website & Secondary Categories)", () => {
    const rejectionCases = [
      {
        name: "Montgomery Street Cafe",
        category: "Cafe",
        context: {
          websiteTitle: "Montgomery Street Cafe",
          websiteDescription:
            "Consistently excellent country-style cooking and huge breakfasts are served in this down-home diner, where the folks wearing cowboy hats are actual cowboys.",
        },
      },
      {
        name: "Vickery Cafe",
        category: "Cafe",
        context: {
          websiteTitle: "Vickery Cafe 2421 West 7th Street Ste 109, Fort Worth, TX 76107, USA American,Breakfast Restaurant",
          websiteDescription: "American,Breakfast Restaurant",
        },
      },
      {
        name: "The Trailhead at Clearfork",
        category: "Cafe",
        context: {
          websiteTitle: "Shopping + Dining | Discover Clearfork | Fort Worth",
          websiteDescription: "Discover Fort Worth",
        },
      },
      {
        name: "Kennedy's Kakes",
        category: "Coffee shop",
        context: {
          websiteTitle: "Kennedy's Kakes | Custom Designed Cakes | Columbus, OH",
          websiteDescription: "Kennedy",
        },
      },
      {
        name: "Belle's Bread Japanese Bakery and Café",
        category: "Coffee shop",
        context: {
          websiteTitle: "Belle's Bread | Japan Marketplace",
          websiteDescription:
            "Belle's Bread is a French-inspired Japanese bakery specializing in delicious pastries, cakes, bread, and crepes. Named One of America's Best Japanese Bakeries.",
        },
      },
      {
        name: "Lavash Cafe",
        category: "Cafe",
        context: {
          websiteTitle: "Lavash Cafe",
          websiteDescription: "",
          secondaryCategories: ["Cafe", "Mediterranean restaurant"],
        },
      },
      {
        name: "Yolk - Sundance Square",
        category: "Coffee shop",
        context: {
          websiteTitle: "Breakfast, Brunch, Lunch & Catering | Yolk.",
          websiteDescription:
            "Fresh breakfast, brunch and lunch in Chicago, Dallas-Fort Worth and South Florida. See menus and hours, or order online.",
        },
      },
    ];

    for (const c of rejectionCases) {
      it(`rejects ${c.name} (${c.category}) as mismatch`, () => {
        const res = evaluateNicheRelevance("Coffee Shop", c.category, c.name, c.context);
        assert.equal(res.status, "mismatch", `Expected mismatch for ${c.name}, got ${res.status} (${res.reason})`);
      });
    }

    it("classifies TownHall as ambiguous (with weak coffee mention) or mismatch (without) — never match", () => {
      const withWeakCoffee = evaluateNicheRelevance("Coffee Shop", "Cafe", "TownHall", {
        websiteTitle: "TownHall | Healthy Organic Restaurant | Cleveland & Columbus",
        websiteDescription:
          "TownHall is a healthy, organic restaurant in Cleveland and Columbus serving 100% non-GMO, seed-oil-free food, lab-tested coffee and clean cocktails.",
      });
      assert.equal(withWeakCoffee.status, "ambiguous");
      assert.equal(withWeakCoffee.reviewRequired, true);
      assert.match(withWeakCoffee.reason, /^conflicting_vertical/);

      const withoutCoffee = evaluateNicheRelevance("Coffee Shop", "Cafe", "TownHall", {
        websiteTitle: "TownHall | Healthy Organic Restaurant | Cleveland & Columbus",
        websiteDescription: "TownHall is a healthy, organic restaurant in Cleveland and Columbus serving 100% non-GMO food and cocktails.",
      });
      assert.equal(withoutCoffee.status, "mismatch");
    });
  });

  describe("2. Required Coffee Shop Preservations (Specialty & Legitimate Hybrid Coffee Businesses)", () => {
    const preservationCases = [
      {
        name: "Crude Craft Coffee Bar",
        category: "Coffee shop",
        context: { websiteTitle: "CRUDE CRAFT COFFEE BAR", websiteDescription: "" },
      },
      {
        name: "Roots Coffeehouse",
        category: "Coffee shop",
        context: { websiteTitle: "Roots Coffeehouse", websiteDescription: "Specialty coffeehouse serving espresso drinks and fresh pastries." },
      },
      {
        name: "Avoca Coffee Roasters",
        category: "Espresso bar",
        context: { websiteTitle: "Avoca Coffee Roasters", websiteDescription: "Small-batch craft coffee roasters in Fort Worth." },
      },
      {
        name: "Fox in the Snow Cafe",
        category: "Cafe",
        context: {
          websiteTitle: "Fox in the Snow Cafe",
          websiteDescription: "A neighborhood bakery and coffee shop in Columbus serving hand-poured coffee, espresso drinks, and rustic baked goods.",
          secondaryCategories: ["Cafe", "Bakery"],
        },
      },
      {
        name: "Pax & Beneficia Coffee",
        category: "Coffee shop",
        context: {
          websiteTitle: "Pax & Beneficia Coffee",
          websiteDescription: "Specialty Turkish coffee, pour over, espresso bar, and breakfast bites.",
        },
      },
      {
        name: "One Line Coffee",
        category: "Coffee shop",
        context: {
          websiteTitle: "One Line Coffee | Specialty Coffee Roasters",
          websiteDescription: "Direct-trade specialty coffee roaster serving espresso and pour-over coffee.",
        },
      },
      {
        name: "Kaida Coffee and Bakery",
        category: "Coffee shop",
        context: {
          websiteTitle: "Kaida Coffee and Bakery",
          websiteDescription: "Artisan Japanese bakery and specialty coffee shop serving matcha latte and pour over.",
          secondaryCategories: ["Coffee shop", "Bakery"],
        },
      },
      {
        name: "Ampersand Coffee & Cocktails",
        category: "Coffee shop",
        context: {
          websiteTitle: "Ampersand Coffee & Cocktails | Home Page",
          websiteDescription:
            "Explore Ampersand Coffee & Cocktails in Fort Worth for premium coffee, craft cocktails, community events, and nightlife experiences.",
          secondaryCategories: ["Coffee shop", "Cocktail bar"],
        },
      },
      {
        name: "Freedom a la Cart Café + Bakery + Catering",
        category: "Cafe",
        context: {
          websiteTitle: "Freedom a la Cart Café + Bakery + Catering",
          websiteDescription: "Downtown Columbus cafe serving locally roasted coffee, espresso, fresh bakery items, and catering.",
          secondaryCategories: ["Cafe", "Bakery", "Caterer"],
        },
      },
      {
        name: "Dough Mama Clintonville",
        category: "Cafe",
        context: {
          websiteTitle: "Dough Mama",
          websiteDescription: "",
        },
      },
    ];

    for (const c of preservationCases) {
      it(`preserves ${c.name} (${c.category}) as match`, () => {
        const res = evaluateNicheRelevance("Coffee Shop", c.category, c.name, c.context);
        assert.equal(res.status, "match", `Expected match for ${c.name}, got ${res.status} (${res.reason})`);
      });
    }

    it("never invents a mismatch when website and secondary category evidence are absent", () => {
      const noContext = evaluateNicheRelevance("Coffee Shop", "Cafe", "Neighborhood Corner Cafe");
      assert.equal(noContext.status, "match");

      const emptyContext = evaluateNicheRelevance("Coffee Shop", "Cafe", "Neighborhood Corner Cafe", {
        websiteTitle: "",
        websiteDescription: "",
        secondaryCategories: [],
      });
      assert.equal(emptyContext.status, "match");
    });
  });

  describe("3. Universal Multi-Niche Secondary Categories & Website Contradiction", () => {
    it("rejects secondary anti-match across non-Coffee niches (e.g. Dentist with Dental supply store)", () => {
      const res = evaluateNicheRelevance("Dentist", "Dentist", "Metro Dental", {
        secondaryCategories: ["Dentist", "Dental supply store"],
      });
      assert.equal(res.status, "mismatch");
      assert.match(res.reason, /secondary_category_anti_match/);
    });

    it("rejects unrelated website title domain on non-Coffee niches", () => {
      const res = evaluateNicheRelevance("Hair Salon", "Hair salon", "Studio Glow", {
        websiteTitle: "Studio Glow | Commercial Photography Studio",
        websiteDescription: "Portrait and commercial photography.",
      });
      assert.equal(res.status, "mismatch");
      assert.match(res.reason, /website_title_domain_mismatch/);
    });
  });

  describe("4. End-to-End candidatePipeline Enforcement & raw_data.categories Support", () => {
    function makeLead(overrides: Partial<EngineLead> = {}): EngineLead {
      return {
        name: "Lavash Cafe",
        address: "2985 N High St, Columbus, OH 43202, United States",
        city: "Columbus",
        country: "United States",
        country_code: "US",
        query: "Coffee Shop in Columbus",
        niche: "Coffee Shop",
        region: "United States",
        phone: "+1 614-263-7777",
        email: "",
        website: "http://www.lavashcafe.com/",
        instagram: "",
        facebook: "",
        linkedin: "",
        contact_form: "",
        maps_link: "https://www.google.com/maps/place/Lavash+Cafe/data=!4m7!3m6!1s0x88388c1896003343:0x78d4ebe00dea438c!19sChIJLavashTest?hl=en",
        rating: 4.7,
        reviews: 3911,
        category: "Cafe",
        categories: ["Cafe", "Mediterranean restaurant"],
        price_range: "",
        has_photos: true,
        has_popular_times: false,
        owner_responds_to_reviews: false,
        is_google_verified: true,
        multi_location: false,
        closed: false,
        ig_followers: null,
        ig_bio: "",
        ig_activity: "",
        ig_last_post_days: null,
        ig_legitimacy: 0,
        tech_stack: {},
        score: 0,
        quality: "",
        tier: "",
        action: "",
        fingerprints: ["place:chijlavashtest"],
        is_disqualified: false,
        ...overrides,
      };
    }

    it("rejects Lavash Cafe pre-enrichment at 0ms using secondary Google Maps category before upsert or HTTP crawl", async () => {
      let upsertCalled = false;
      let enrichCalled = false;

      const res = await processDiscoveredCandidate(
        {
          lead: makeLead(),
          planId: "plan-p2",
          effectiveScoutId: 1,
          requestedChannels: ["email", "phone", "instagram", "website"],
          userId: "user-1",
          region: "United States",
          scrapeJobId: "job-1",
        },
        {
          upsertBusinessFromEngineLead: async () => {
            upsertCalled = true;
            return "biz-1";
          },
          ensureEnriched: async () => {
            enrichCalled = true;
            return { status: "completed", enrichmentCompleted: true, ranInline: true, recoveryEnqueued: false };
          },
          publishDiscoveryLiveEvent: () => {},
        },
      );

      assert.equal(res.outcome, "rejected");
      if (res.outcome === "rejected") {
        assert.match(res.reason, /niche_mismatch:secondary_category_contradicts_coffee_shop/);
      }
      assert.equal(upsertCalled, false);
      assert.equal(enrichCalled, false);
    });

    it("rejects TownHall post-enrichment when website title declares Healthy Organic Restaurant", async () => {
      let deliveredCalled = false;
      const townhallLead = makeLead({
        name: "TownHall",
        category: "Cafe",
        categories: ["Cafe"],
        website: "https://www.townhallornowhere.com/",
        phone: "+1 614-639-8600",
        fingerprints: ["place:chijtownhalltest"],
      });

      const fakeDb = {
        from(table: string) {
          return {
            select() {
              return {
                eq() {
                  return {
                    eq() {
                      return { maybeSingle: async () => ({ data: null }) };
                    },
                    maybeSingle: async () => {
                      if (table === "businesses") {
                        return {
                          data: {
                            id: "biz-townhall",
                            name: "TownHall",
                            category: "Cafe",
                            address: "792 N High St, Columbus, OH 43215, United States",
                            email: "info@townhallohiocity.com",
                            phone: "+1 614-639-8600",
                            instagram: "https://www.instagram.com/townhallornowhere/",
                            website: "https://www.townhallornowhere.com/",
                            field_provenance: {},
                            signals: {
                              contact_audit: {
                                website_title: "TownHall | Healthy Organic Restaurant | Cleveland & Columbus",
                                website_description:
                                  "TownHall is a healthy, organic restaurant in Cleveland and Columbus serving 100% non-GMO, seed-oil-free food, lab-tested coffee and clean cocktails.",
                              },
                            },
                            raw_data: { categories: ["Cafe"] },
                          },
                        };
                      }
                      return { data: null };
                    },
                  };
                },
              };
            },
          };
        },
      };

      const res = await processDiscoveredCandidate(
        {
          lead: townhallLead,
          planId: "plan-p2-th",
          effectiveScoutId: 1,
          requestedChannels: ["email", "phone", "instagram", "website"],
          userId: "user-1",
          region: "United States",
          scrapeJobId: "job-1",
        },
        {
          db: fakeDb as any,
          upsertBusinessFromEngineLead: async () => "biz-townhall",
          ensureEnriched: async () => ({
            status: "completed",
            enrichmentCompleted: true,
            ranInline: true,
            recoveryEnqueued: false,
          }),
          deliverLead: async () => {
            deliveredCalled = true;
            return { businessId: "biz-townhall", wasNewForUser: true };
          },
          publishDiscoveryLiveEvent: () => {},
        },
      );

      assert.equal(res.outcome, "rejected");
      if (res.outcome === "rejected") {
        assert.match(res.reason, /post_enrichment_niche_mismatch:conflicting_vertical/);
      }
      assert.equal(deliveredCalled, false);
    });
  });
});
