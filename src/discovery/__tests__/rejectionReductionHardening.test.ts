import { describe, it } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV ??= "test";
process.env.SUPABASE_URL ??= "https://example-project.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test-service-role-key";
process.env.SUPABASE_JWT_SECRET ??= "test-jwt-secret";
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/testdb";
process.env.ALLOWED_ORIGIN ??= "http://localhost:5173";

const { isValidInstagram, isValidEmail } = await import("../../lib/leadValidation.js");
const { normalizeInstagram } = await import("../../lib/instagram.js");
const { evaluateNicheRelevance } = await import("../../lib/nicheRelevance.js");
const {
  getKnownPlaceIdsForTask,
  getRecentlyIneligiblePlaceIdsForTask,
} = await import("../../jobs/discoveryPlanJob.js");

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
      ["Pressed", "Juice bar"],
      ["Devocion", "Coffee roasters"],
      ["Bien Cuit", "Bakery"],
    ]) {
      const res = evaluateNicheRelevance("Coffee Shop", cat, name);
      assert.equal(res.status, "match", `Expected match for ${name} (${cat})`);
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
});
