import { describe, it } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV ??= "test";
process.env.SUPABASE_URL ??= "https://example-project.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test-service-role-key";
process.env.SUPABASE_JWT_SECRET ??= "test-jwt-secret";
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/testdb";
process.env.ALLOWED_ORIGIN ??= "http://localhost:5173";

const { isValidInstagram, isValidEmail, isValidPhone, isValidPhoneForCountry } = await import("../../lib/leadValidation.js");
const { normalizeInstagram } = await import("../../lib/instagram.js");
const { evaluateNicheRelevance } = await import("../../lib/nicheRelevance.js");
const {
  getKnownPlaceIdsForTask,
  getRecentlyIneligiblePlaceIdsForTask,
  getOrCreatePlanBrandState,
  clearPlanBrandState,
  getCachedPlanSkipSnapshot,
  setCachedPlanSkipSnapshot,
} = await import("../../jobs/discoveryPlanJob.js");
const fs = await import("node:fs");
const path = await import("node:path");

describe("Rejection Reduction Hardening (Contact Recovery, Niche Exclusions & Pre-Click Skip)", () => {
  it("accepts legitimate regional/industry dotted Instagram handles while rejecting domains and files", () => {
    assert.equal(isValidInstagram("https://www.instagram.com/oootea.us/"), true);
    assert.equal(normalizeInstagram("https://instagram.com/oootea.us")?.profileUrl, "https://www.instagram.com/oootea.us/");
    assert.equal(isValidInstagram("https://www.instagram.com/bluebottle.nyc/"), true);
    assert.equal(isValidInstagram("https://www.instagram.com/maru.coffee/"), true);
    assert.equal(isValidInstagram("https://www.instagram.com/dayglow.la/"), true);
    assert.equal(isValidInstagram("https://www.instagram.com/pastry.cafe/"), true);

    // Still strictly rejected
    assert.equal(isValidInstagram("https://www.instagram.com/loopcoffeechicago.com/"), false);
    assert.equal(isValidInstagram("https://www.instagram.com/pages/"), false);
    assert.equal(isValidInstagram("https://www.instagram.com/embed.js/"), false);
    assert.equal(isValidInstagram("https://www.instagram.com/explore/"), false);
  });

  it("rejects Spanish/European CMS placeholder emails while accepting real business emails", () => {
    assert.equal(isValidEmail("usuario@dominio.com"), false);
    assert.equal(isValidEmail("hola@ejemplo.com"), false);
    assert.equal(isValidEmail("info@beispiel.de"), false);
    assert.equal(isValidEmail("contact@exemple.fr"), false);
    assert.equal(isValidEmail("support@partnerscoffee.com"), true);
    assert.equal(isValidEmail("marketing@beardpapas.com"), true);
  });

  it("excludes Bar, Tavern, Pub, Book store, and Sandwich shop from Coffee Shop while keeping coffee/espresso bars", () => {
    for (const [name, cat] of [
      ["Silver Light Tavern", "Bar"],
      ["Crown & Anchor", "Pub"],
      ["Quimby's Bookstore NYC", "Book store"],
      ["Boo's Philly Cheesesteaks", "Sandwich shop"],
      ["Night Owl", "Karaoke bar"],
    ]) {
      const res = evaluateNicheRelevance("Coffee Shop", cat, name);
      assert.equal(res.status, "mismatch", `Expected mismatch for ${name} (${cat})`);
    }

    for (const [name, cat] of [
      ["La Cabra", "Espresso bar"],
      ["Dayglow", "Coffee bar"],
      ["Devocion", "Coffee roasters"],
      ["Saint Coffee", "Coffee shop"],
      ["Paper Tiger", "Cafe"],
    ]) {
      const res = evaluateNicheRelevance("Coffee Shop", cat, name);
      assert.equal(res.status, "match", `Expected match for ${name} (${cat})`);
    }
    for (const [name, cat] of [
      ["Pressed", "Juice bar"],
      ["Bien Cuit", "Bakery"],
    ]) {
      const res = evaluateNicheRelevance("Coffee Shop", cat, name);
      assert.equal(res.status, "mismatch", `Expected mismatch for ${name} (${cat})`);
    }
  });

  it("recovers via two-step indexed fallback when getKnownPlaceIdsForTask hits Postgres 57014 timeout", async () => {
    let fallbackLeadsQueried = false;
    let fallbackBizQueried = false;

    const mockDb = {
      from: (table: string) => {
        if (table === "leads") {
          return {
            select: () => ({
              eq: (_col: string, val: string) => {
                assert.equal(val, "user-timeout");
                fallbackLeadsQueried = true;
                return {
                  range: async () => ({
                    data: [{ business_id: "biz-1" }, { business_id: "biz-2" }],
                    error: null,
                  }),
                };
              },
            }),
          };
        }
        return {
          select: (fields: string) => {
            if (fields.includes("leads!inner")) {
              const timeoutRes = async () => ({
                data: null,
                error: { code: "57014", message: "canceling statement due to statement timeout" },
              });
              return {
                eq: () => ({
                  order: () => ({
                    gt: () => ({ limit: timeoutRes }),
                    limit: timeoutRes,
                  }),
                }),
              };
            }
            // Two-step fallback businesses.in("id", ...)
            return {
              in: async (_col: string, ids: string[]) => {
                fallbackBizQueried = true;
                assert.deepEqual(ids, ["biz-1", "biz-2"]);
                return {
                  data: [
                    {
                      id: "biz-1",
                      place_id: "ChIJTimeoutRecovered1",
                      fingerprints: ["place:ChIJTimeoutRecovered1"],
                      website: "https://recovered1.example",
                      instagram: "https://www.instagram.com/recovered1/",
                    },
                    {
                      id: "biz-2",
                      place_id: "ChIJTimeoutRecovered2",
                      fingerprints: ["place:ChIJTimeoutRecovered2"],
                      website: "https://recovered2.example",
                      instagram: null,
                    },
                  ],
                  error: null,
                };
              },
            };
          },
        };
      },
    };

    const placeIds = await getKnownPlaceIdsForTask(mockDb, "user-timeout", "US", "Los Angeles");
    assert.equal(fallbackLeadsQueried, true);
    assert.equal(fallbackBizQueried, true);
    assert.ok(placeIds.includes("ChIJTimeoutRecovered1"));
    assert.ok(placeIds.includes("ChIJTimeoutRecovered2"));
    assert.ok((placeIds as any).knownDomains.has("recovered1.example"));
    assert.ok((placeIds as any).knownInstagrams.has("recovered1"));
  });

  it("loads recently full-verified incomplete Place IDs pre-click for strict ALL-channel runs only", async () => {
    let capturedOrClause = "";
    const mockDb = {
      from: (table: string) => {
        assert.equal(table, "businesses");
        return {
          select: () => ({
            eq: (_c1: string, country: string) => {
              assert.equal(country, "US");
              return {
                eq: (_c2: string, kind: string) => {
                  assert.equal(kind, "full");
                  return {
                    gte: () => ({
                      or: (clause: string) => {
                        capturedOrClause = clause;
                        return {
                          limit: async () => ({
                            data: [
                              { place_id: "ChIJIneligible1", fingerprints: ["place:ChIJIneligible1"] },
                              { place_id: "ChIJIneligible2", fingerprints: ["place:ChIJIneligible2"] },
                            ],
                            error: null,
                          }),
                        };
                      },
                    }),
                  };
                },
              };
            },
          }),
        };
      },
    };

    const skippedAll = await getRecentlyIneligiblePlaceIdsForTask(
      mockDb,
      "US",
      ["email", "phone", "instagram", "website"],
      "all",
    );
    assert.ok(skippedAll.includes("ChIJIneligible1"));
    assert.ok(skippedAll.includes("ChIJIneligible2"));
    assert.match(capturedOrClause, /email\.is\.null/);
    assert.match(capturedOrClause, /instagram\.is\.null/);
    assert.match(capturedOrClause, /phone\.is\.null/);

    // Must NOT skip under match_mode = "any"
    const skippedAny = await getRecentlyIneligiblePlaceIdsForTask(
      mockDb,
      "US",
      ["email", "phone", "instagram", "website"],
      "any",
    );
    assert.deepEqual(skippedAny, []);

    // Must NOT skip when disabled via freshnessDays = 0
    const skippedDisabled = await getRecentlyIneligiblePlaceIdsForTask(
      mockDb,
      "US",
      ["email", "phone"],
      "all",
      { freshnessDays: 0 },
    );
    assert.deepEqual(skippedDisabled, []);
  });

  it("rejects u003c escaped email prefixes, sequential 23456789 phones, and off-niche ice cream/thrift/rock/health stores", () => {
    assert.equal(isValidEmail("u003cfundraising@jenis.com"), false);
    assert.equal(isValidEmail("fundraising@jenis.com"), true);
    assert.equal(isValidPhone("+1 (234) 567-8925"), false);
    assert.equal(isValidPhoneForCountry("+1 (234) 567-8925", "US"), false);
    assert.equal(isValidPhoneForCountry("+1 (312) 783-8373", "US"), true);

    for (const [name, cat] of [
      ["Fluffy McCloud's", "Ice cream shop"],
      ["The Brown Elephant - Andersonville", "Thrift store"],
      ["On the Rocks Gems Jewelry & More", "Rock shop"],
      ["Lassens Natural Foods & Vitamins", "Health food store"],
      // Disjoint-domain businesses with "Cafe" in name must NEVER override their true Maps category
      ["Optometric Cafe", "Optometrist"],
      ["The Laundry Cafe - Evanston", "Laundromat"],
      ["Rosecrans Florist & Café", "Florist"],
      ["Cafe Wha?", "Live music venue"],
      ["Evanston Games & Cafe", "Game store"],
      ["Artem Pop Up Gallery", "Art gallery"],
      ["Gibbs - Morrison Cultural Center", "Cultural center"],
      ["Sketchbook Brewing Co", "Brewery"],
      ["Sarpino's Pizzeria", "Pizza delivery"],
      ["The Cheese Store", "Cheese shop"],
      ["Evanston Farmers' Market", "Farmers' market"],
      ["Conservatory", "Food court"],
    ]) {
      const res = evaluateNicheRelevance("Coffee Shop", cat, name);
      assert.equal(res.status, "mismatch", `Expected mismatch for ${name} (${cat}), got ${res.status} (${res.reason})`);
    }

    // Non-English coffee/cafe labels pass; Italian restaurant named "Cafe Roma" is strictly rejected
    assert.equal(evaluateNicheRelevance("Coffee Shop", "كافيه", "Everybody's Coffee").status, "match");
    assert.equal(evaluateNicheRelevance("Coffee Shop", "مقهى", "Spoken Cafe").status, "match");
    assert.equal(evaluateNicheRelevance("Coffee Shop", "Italian restaurant", "Cafe Roma").status, "mismatch");

    // Plan-scoped skip snapshot cache works in 0ms and clears cleanly
    setCachedPlanSkipSnapshot("plan-skip-test", {
      ownedPlaceIds: new Set(["ChIJOwned1"]),
      ownedComplete: true,
      mergedPlaceIds: new Set(["ChIJOwned1", "ChIJInelig1"]),
      domains: new Set(["example.coffee"]),
      instagrams: new Set(["examplecoffee"]),
      fetchedAt: Date.now(),
    });
    const snap = getCachedPlanSkipSnapshot("plan-skip-test");
    assert.equal(snap?.ownedComplete, true);
    assert.equal(snap?.ownedPlaceIds.has("ChIJOwned1"), true);
    clearPlanBrandState("plan-skip-test");
    assert.equal(getCachedPlanSkipSnapshot("plan-skip-test"), undefined);
  });

  it("shares brand dedup across concurrent cities of the same plan and caps discoveryTaskConcurrency to browser slots", () => {
    const planA1 = getOrCreatePlanBrandState("plan-v1058-A");
    const planA2 = getOrCreatePlanBrandState("plan-v1058-A");
    const planB = getOrCreatePlanBrandState("plan-v1058-B");
    planA1.instagrams.add("jenisicecreams");
    assert.equal(planA2.instagrams.has("jenisicecreams"), true, "Concurrent city in same plan must see brand");
    assert.equal(planB.instagrams.has("jenisicecreams"), false, "Separate plan must stay isolated");
    clearPlanBrandState("plan-v1058-A");
    clearPlanBrandState("plan-v1058-B");

    const workersSrc = fs.readFileSync(path.resolve("src/workers/index.ts"), "utf8");
    assert.match(
      workersSrc,
      /Math\.min\(browserCapacity\.effectiveConcurrency,\s*resourceWorkerSlotPool\.capacity\)/,
      "discoveryTask pg-boss workers must be capped to resourceWorkerSlotPool.capacity to prevent CITY_DEFERRED_NO_SLOT spin storms",
    );

    const authSrc = fs.readFileSync(path.resolve("src/middleware/auth.ts"), "utf8");
    assert.match(authSrc, /auth_verifier_unavailable/, "JWKS timeout must return 503 instead of 401");

    const leadsUiSrc = fs.readFileSync(path.resolve("src/routes/dashboard.leads.tsx"), "utf8");
    assert.match(leadsUiSrc, /toast\.error\(msg\)/, "Failed cancel must show error toast and not silently close live screen");
  });
});
