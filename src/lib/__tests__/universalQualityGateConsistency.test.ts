/**
 * MAST — Phase 3: Universal Quality Gate Consistency Regression Suite
 *
 * Covers every required Phase 3 invariant and cross-route parity across:
 *   1. channelFilter.ts (website reachability & persisted `unverified` provenance)
 *   2. universalQualityGate.ts (shared final acceptance engine)
 *   3. candidatePipeline.ts (Desktop & Candidate Pipeline)
 *   4. poolLookup.ts (Instant Pool)
 *   5. ensureEnriched() & keepStrongerProvenanceEntry() (legacy/cached records)
 *   6. Cross-route parity matrix (same invalid fixtures rejected & same valid fixtures accepted)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { channelsSatisfied, evaluateCandidateChannelGate } from "../channelFilter.js";
import {
  createPersistedBusinessContextResolver,
  evaluateLegacyRouteQualityGate,
  evaluateUniversalQualityGate,
  extractPersistedBusinessGateContext,
} from "../universalQualityGate.js";
import {
  computePoolLookupLimit,
  lookupAndDeliverFromPool,
  MAX_POOL_LOOKUP_LIMIT,
  POOL_OVERFETCH_MULTIPLIER,
} from "../poolLookup.js";
import { supabaseAdmin } from "../supabaseAdmin.js";
import { FakeDb, installFakeSupabase } from "./helpers/fakeSupabaseAdmin.js";
import { processDiscoveredCandidate } from "../../discovery/candidatePipeline.js";
import {
  ensureEnriched,
  keepStrongerProvenanceEntry,
} from "../../jobs/businessProcessingJob.js";
import type { EngineLead } from "../../scraperBridge/pythonBridge.js";

function makeBaseLead(overrides: Partial<EngineLead> = {}): EngineLead {
  return {
    name: "Crude Craft Coffee Bar",
    address: "804 S Main St Ste 120, Fort Worth, TX 76104, United States",
    city: "Fort Worth",
    country: "United States",
    country_code: "US",
    query: "Coffee Shop in Fort Worth",
    niche: "Coffee Shop",
    region: "United States",
    phone: "+1 682-224-5541",
    email: "hello@crudecoffeebar.com",
    website: "https://www.crudecoffeebar.com/",
    instagram: "https://www.instagram.com/crudecraftcoffeebar/",
    facebook: "",
    linkedin: "",
    contact_form: "",
    maps_link: "https://www.google.com/maps/place/Crude+Craft/data=!4m7!3m6!1s0x864e7188952bd967:0xc78f9defb9e67b58!19sChIJCrudeTest?hl=en",
    rating: 4.8,
    reviews: 564,
    category: "Coffee shop",
    categories: ["Coffee shop"],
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
    fingerprints: ["place:chijcrudetest"],
    is_disqualified: false,
    ...overrides,
  };
}

describe("Phase 3 — Universal Quality Gate Consistency", () => {
  describe("1. Unreachable website & syntax-only website distinctions", () => {
    it("rejects unreachable website with persisted unverified/owned_domain_unreachable provenance", () => {
      const gate = evaluateCandidateChannelGate(
        {
          name: "Crude Craft Coffee Bar",
          website: "https://www.crudecoffeebar.com/",
          email: "hello@crudecoffeebar.com",
          phone: "+1 682-224-5541",
          instagram: "https://www.instagram.com/crudecraftcoffeebar/",
          country_code: "US",
          field_provenance: {
            website: {
              value: "https://www.crudecoffeebar.com/",
              status: "unverified",
              reason: "owned_domain_unreachable",
            },
          },
        },
        ["email", "phone", "instagram", "website"],
        "all",
        { countryCode: "US" },
      );

      assert.equal(gate.satisfied, false);
      assert.equal(gate.failures.length, 1);
      assert.equal(gate.failures[0].channel, "website");
      assert.equal(gate.failures[0].status, "unverified");
      assert.equal(gate.failures[0].reason, "owned_domain_unreachable");
    });

    it("rejects website when website_reachable === false even without persisted provenance", () => {
      const ok = channelsSatisfied(
        {
          name: "Crude Craft Coffee Bar",
          website: "https://www.crudecoffeebar.com/",
          website_reachable: false,
        },
        ["website"],
      );
      assert.equal(ok, false);
    });

    it("allows a syntactically valid custom website without brand-name overlap when reachable (owned_custom_domain -> partially_verified), but rejects when unreachable", () => {
      const reachable = evaluateCandidateChannelGate(
        {
          name: "Bright Smile Dental",
          website: "https://www.vkdds.com/",
          website_reachable: true,
        },
        ["website"],
      );
      assert.equal(reachable.satisfied, true);

      const unreachable = evaluateCandidateChannelGate(
        {
          name: "Bright Smile Dental",
          website: "https://www.vkdds.com/",
          website_reachable: false,
        },
        ["website"],
      );
      assert.equal(unreachable.satisfied, false);
      assert.equal(unreachable.failures[0].reason, "owned_domain_unreachable");
    });

    it("recovers cleanly when fresh website_reachable === true supersedes stale owned_domain_unreachable provenance", () => {
      const ok = channelsSatisfied(
        {
          name: "Crude Craft Coffee Bar",
          website: "https://www.crudecoffeebar.com/",
          website_reachable: true,
          field_provenance: {
            website: {
              value: "https://www.crudecoffeebar.com/",
              status: "unverified",
              reason: "owned_domain_unreachable",
            },
          },
        },
        ["website"],
      );
      assert.equal(ok, true);
    });
  });

  describe("2. Universal Gate — Address, Multi-Location, Niche, Secondary Categories & Ambiguous Rejection", () => {
    it("rejects single-location conflicting address while preserving valid multi-location branch with shared parent contacts", () => {
      const conflicting = evaluateUniversalQualityGate({
        requestedNiche: "Coffee Shop",
        name: "Solo Espresso",
        category: "Coffee shop",
        rating: 4.7,
        reviews: 120,
        mapsAddress: "100 Main St, Austin, TX 78701, United States",
        websiteAddresses: ["999 Broadway, New York, NY 10012, United States"],
        countryCode: "US",
        email: "hello@soloespresso.com",
        phone: "+1 512-444-1234",
        instagram: "https://www.instagram.com/soloespresso/",
        website: "https://www.soloespresso.com/",
        websiteReachable: true,
        requestedChannels: ["email", "phone", "instagram", "website"],
      });
      assert.equal(conflicting.accepted, false);
      if (!conflicting.accepted) assert.equal(conflicting.category, "address_conflict");

      // Multi-location branch (Avoca Coffee Roasters #2 sharing parent website/email/IG with distinct branch address & phone)
      const validBranch = evaluateUniversalQualityGate({
        requestedNiche: "Coffee Shop",
        name: "Avoca Coffee Roasters",
        category: "Coffee shop",
        rating: 4.7,
        reviews: 515,
        mapsAddress: "835 Foch St, Fort Worth, TX 76107, United States",
        websiteAddresses: [
          "1311 W Magnolia Ave, Fort Worth, TX 76104, United States",
          "835 Foch St, Fort Worth, TX 76107, United States",
          "128 E Exchange Ave Ste 560, Fort Worth, TX 76164, United States",
        ],
        isMultiLocationHint: true,
        countryCode: "US",
        email: "info@avocacoffee.com",
        phone: "+1 817-878-4249",
        instagram: "https://www.instagram.com/avocacoffeefw/",
        website: "http://www.avocacoffee.com/",
        websiteReachable: true,
        requestedChannels: ["email", "phone", "instagram", "website"],
      });
      assert.equal(validBranch.accepted, true);
    });

    it("rejects Cafe with contradictory website context, Cafe with contradictory secondary Maps category, and reviewRequired ambiguous niches", () => {
      // 1. Contradictory website context (Vickery Cafe)
      const vickery = evaluateUniversalQualityGate({
        requestedNiche: "Coffee Shop",
        name: "Vickery Cafe",
        category: "Cafe",
        websiteTitle: "Vickery Cafe American,Breakfast Restaurant",
        websiteDescription: "American,Breakfast Restaurant",
        rating: 4.6,
        reviews: 1621,
        mapsAddress: "2421 W 7th St Ste 109, Fort Worth, TX 76107, United States",
        countryCode: "US",
        email: "info@vickerycafe.com",
        phone: "+1 817-668-6556",
        instagram: "https://www.instagram.com/vickerycafe/",
        website: "https://vickerycafe.com/",
        websiteReachable: true,
        requestedChannels: ["email", "phone", "instagram", "website"],
      });
      assert.equal(vickery.accepted, false);
      if (!vickery.accepted) assert.equal(vickery.category, "niche_mismatch");

      // 2. Contradictory secondary Maps category (Lavash Cafe)
      const lavash = evaluateUniversalQualityGate({
        requestedNiche: "Coffee Shop",
        name: "Lavash Cafe",
        category: "Cafe",
        secondaryCategories: ["Cafe", "Mediterranean restaurant"],
        rating: 4.7,
        reviews: 3911,
        mapsAddress: "2985 N High St, Columbus, OH 43202, United States",
        countryCode: "US",
        email: "info@lavashcafe.com",
        phone: "+1 614-263-7777",
        instagram: "https://www.instagram.com/lavashcafe/",
        website: "http://www.lavashcafe.com/",
        websiteReachable: true,
        requestedChannels: ["email", "phone", "instagram", "website"],
      });
      assert.equal(lavash.accepted, false);
      if (!lavash.accepted) assert.equal(lavash.category, "niche_mismatch");

      // 3. Ambiguous reviewRequired niche (TownHall: restaurant title + weak coffee mention)
      const townhall = evaluateUniversalQualityGate({
        requestedNiche: "Coffee Shop",
        name: "TownHall",
        category: "Cafe",
        websiteTitle: "TownHall | Healthy Organic Restaurant | Cleveland & Columbus",
        websiteDescription: "Healthy organic restaurant serving non-GMO food, lab-tested coffee and clean cocktails.",
        rating: 4.4,
        reviews: 2334,
        mapsAddress: "792 N High St, Columbus, OH 43215, United States",
        countryCode: "US",
        email: "info@townhallohiocity.com",
        phone: "+1 614-639-8600",
        instagram: "https://www.instagram.com/townhallornowhere/",
        website: "https://www.townhallornowhere.com/",
        websiteReachable: true,
        requestedChannels: ["email", "phone", "instagram", "website"],
      });
      assert.equal(townhall.accepted, false);
      if (!townhall.accepted) assert.equal(townhall.category, "niche_review_required");

      // 4. Generic category with zero niche evidence ("Establishment" / "The Corner Spot")
      const genericUncertain = evaluateUniversalQualityGate({
        requestedNiche: "Coffee Shop",
        name: "The Corner Spot",
        category: "Establishment",
        rating: 4.5,
        reviews: 80,
        mapsAddress: "200 Oak St, Austin, TX 78701, United States",
        countryCode: "US",
        email: "hello@thecornerspot.com",
        phone: "+1 512-444-9999",
        instagram: "https://www.instagram.com/thecornerspot/",
        website: "https://www.thecornerspot.com/",
        websiteReachable: true,
        requestedChannels: ["email", "phone", "instagram", "website"],
      });
      assert.equal(genericUncertain.accepted, false);
      if (!genericUncertain.accepted) assert.equal(genericUncertain.category, "niche_review_required");
    });

    it("handles legacy rows with missing provenance honestly (accepts valid legacy brand, rejects invalid legacy directory/venue)", () => {
      const validLegacy = evaluateUniversalQualityGate({
        requestedNiche: "Coffee Shop",
        name: "Roots Coffeehouse",
        category: "Coffee shop",
        rating: 4.7,
        reviews: 319,
        storedAddress: "400 Bryan Ave, Fort Worth, TX 76104, United States",
        countryCode: "US",
        email: "info@rootscoffeehouse.com",
        phone: "+1 817-349-8059",
        instagram: "https://www.instagram.com/rootscoffeehouse/",
        website: "http://rootscoffeehouse.com/",
        fieldProvenance: {}, // empty legacy provenance
        requestedChannels: ["email", "phone", "instagram", "website"],
      });
      assert.equal(validLegacy.accepted, true);

      const badLegacyDir = evaluateUniversalQualityGate({
        requestedNiche: "Coffee Shop",
        name: "Montgomery Street Cafe",
        category: "Cafe",
        rating: 4.5,
        reviews: 662,
        storedAddress: "2000 Montgomery St, Fort Worth, TX 76107, United States",
        countryCode: "US",
        email: "drewhays@fortworth.com",
        phone: "+1 817-731-8033",
        instagram: "https://www.instagram.com/visitfortworth/",
        website: "https://www.fortworth.com/listings/montgomery-street-cafe/2377/",
        fieldProvenance: {}, // empty legacy provenance
        requestedChannels: ["email", "phone", "instagram", "website"],
      });
      assert.equal(badLegacyDir.accepted, false);
      if (!badLegacyDir.accepted) assert.equal(badLegacyDir.category, "channel_gate");
    });
  });

  describe("3. Legacy/Cached Enrichment & Provenance Merge Safety (ensureEnriched & keepStrongerProvenanceEntry)", () => {
    it("keepStrongerProvenanceEntry does NOT mask owned_domain_unreachable or policy/role downgrades with stale verified status", () => {
      const staleWeb = { value: "https://deadsite.com/", status: "verified", confidence: 95 };
      const freshUnreachable = { value: "https://deadsite.com/", status: "unverified", confidence: 45, reason: "owned_domain_unreachable" };
      const mergedWeb = keepStrongerProvenanceEntry("website", staleWeb, freshUnreachable) as Record<string, unknown>;
      assert.equal(mergedWeb.status, "unverified");
      assert.equal(mergedWeb.reason, "owned_domain_unreachable");

      const staleEmail = { value: "events@randomholdings.com", status: "verified", confidence: 95 };
      const freshRoleDowngrade = { value: "events@randomholdings.com", status: "unverified", confidence: 35, reason: "venue_operator_role_without_tenant_brand:events" };
      const mergedEmail = keepStrongerProvenanceEntry("email", staleEmail, freshRoleDowngrade) as Record<string, unknown>;
      assert.equal(mergedEmail.status, "unverified");
    });

    it("ensureEnriched fast-paths valid existing business without re-enrichment, but does NOT fast-path cached unreachable website", async () => {
      let enrichCalls = 0;

      const makeMockDb = (bizRow: Record<string, unknown>) => ({
        from(table: string) {
          return {
            select() {
              return {
                eq() {
                  return {
                    eq() {
                      return {
                        maybeSingle: async () => ({
                          data: table === "business_processing_tasks" ? { id: "t-1", status: "queued", attempts: 0, last_heartbeat_at: null } : null,
                          error: null,
                        }),
                      };
                    },
                    maybeSingle: async () => ({ data: bizRow, error: null }),
                  };
                },
              };
            },
            update() {
              return {
                eq() {
                  return {
                    in() {
                      return { select: () => ({ maybeSingle: async () => ({ data: { id: "t-1", attempts: 1 }, error: null }) }) };
                    },
                    maybeSingle: async () => ({ data: null, error: null }),
                  };
                },
              };
            },
          };
        },
      });

      // Case 1: Valid existing business -> takes already_satisfied fast path (0 redundant re-enrichment!)
      const validBiz = {
        id: "biz-valid",
        name: "Crude Craft Coffee Bar",
        email: "hello@crudecoffeebar.com",
        phone: "+1 682-224-5541",
        website: "https://www.crudecoffeebar.com/",
        instagram: "https://www.instagram.com/crudecraftcoffeebar/",
        country_code: "US",
        address: "804 S Main St Ste 120, Fort Worth, TX 76104, United States",
        field_provenance: {
          website: { value: "https://www.crudecoffeebar.com/", status: "verified", reason: "owned_domain_brand_matched" },
          address: { status: "verified" },
        },
        signals: { website_reachable: true },
      };
      const rValid = await ensureEnriched("biz-valid", {
        requiredChannels: ["email", "phone", "instagram", "website"],
        deps: {
          db: makeMockDb(validBiz) as any,
          enrichBusiness: async () => {
            enrichCalls += 1;
          },
        },
      });
      assert.equal(rValid.status, "already_satisfied");
      assert.equal(enrichCalls, 0);

      // Case 2: Cached business with unreachable website -> MUST NOT fast-path as already_satisfied!
      const staleUnreachableBiz = {
        ...validBiz,
        id: "biz-stale-unreachable",
        field_provenance: {
          website: { value: "https://www.crudecoffeebar.com/", status: "unverified", reason: "owned_domain_unreachable" },
        },
        signals: { website_reachable: false, contact_audit: { homepage_fetch_failed: true } },
      };
      const rStale = await ensureEnriched("biz-stale-unreachable", {
        requiredChannels: ["email", "phone", "instagram", "website"],
        deps: {
          db: makeMockDb(staleUnreachableBiz) as any,
          enrichBusiness: async () => {
            enrichCalls += 1;
          },
        },
      });
      assert.equal(rStale.status, "completed");
      assert.equal(enrichCalls, 1);
    });
  });

  describe("4. End-to-End candidatePipeline Parity (including unreachable website & persisted signals)", () => {
    it("rejects candidate in candidatePipeline when persisted business has owned_domain_unreachable", async () => {
      let delivered = false;
      const lead = makeBaseLead({ email: "", instagram: "" }); // forces inline enrichment branch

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
                            id: "biz-dead",
                            name: "Crude Craft Coffee Bar",
                            category: "Coffee shop",
                            address: lead.address,
                            email: "hello@crudecoffeebar.com",
                            phone: "+1 682-224-5541",
                            instagram: "https://www.instagram.com/crudecraftcoffeebar/",
                            website: "https://www.crudecoffeebar.com/",
                            field_provenance: {
                              website: {
                                value: "https://www.crudecoffeebar.com/",
                                status: "unverified",
                                reason: "owned_domain_unreachable",
                              },
                            },
                            signals: { website_reachable: false, contact_audit: { homepage_fetch_failed: true } },
                            raw_data: { categories: ["Coffee shop"] },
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
          lead,
          planId: "plan-p3",
          effectiveScoutId: 1,
          requestedChannels: ["email", "phone", "instagram", "website"],
          userId: "user-1",
          region: "United States",
          scrapeJobId: "job-1",
        },
        {
          db: fakeDb as any,
          upsertBusinessFromEngineLead: async () => "biz-dead",
          ensureEnriched: async () => ({
            status: "completed",
            enrichmentCompleted: true,
            ranInline: true,
            recoveryEnqueued: false,
          }),
          deliverLead: async () => {
            delivered = true;
            return { businessId: "biz-dead", wasNewForUser: true };
          },
          publishDiscoveryLiveEvent: () => {},
        },
      );

      assert.equal(res.outcome, "rejected");
      if (res.outcome === "rejected") {
        assert.match(res.reason, /post_enrichment_channel_gate/);
      }
      assert.equal(delivered, false);
    });

    it("extractPersistedBusinessGateContext extracts websiteTitle, websiteDescription, secondaryCategories, websiteReachable, and websiteAddresses consistently from DB row", () => {
      const ctx = extractPersistedBusinessGateContext({
        signals: {
          website_reachable: false,
          contact_audit: {
            website_title: "Vickery Cafe American,Breakfast Restaurant",
            website_description: "American,Breakfast Restaurant",
            website_addresses: ["2421 W 7th St, Fort Worth, TX 76107"],
            contact_page_hint: "locations",
          },
        },
        raw_data: {
          categories: ["Cafe", "Breakfast restaurant"],
        },
        field_provenance: {
          address: { status: "conflicting" },
        },
      });

      assert.equal(ctx.websiteTitle, "Vickery Cafe American,Breakfast Restaurant");
      assert.equal(ctx.websiteDescription, "American,Breakfast Restaurant");
      assert.deepEqual(ctx.secondaryCategories, ["Cafe", "Breakfast restaurant"]);
      assert.equal(ctx.websiteReachable, false);
      assert.equal(ctx.isMultiLocationHint, true);
      assert.equal(ctx.addressProvenanceStatus, "conflicting");
    });
  });

  describe("5. Cross-Route Wiring & Live-vs-Pool Fixture Parity", () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const repoSrc = path.resolve(__dirname, "..", "..");

    it("all 5 discovery routes enforce the universal quality gate with rejectReviewRequiredNiche: true and persisted context", () => {
      const directGateRoutes = [
        "discovery/candidatePipeline.ts",
        "jobs/discoveryPlanJob.ts",
        "lib/poolLookup.ts",
      ];
      for (const rel of directGateRoutes) {
        const src = readFileSync(path.join(repoSrc, rel), "utf8");
        assert.match(src, /evaluateUniversalQualityGate\(/, `${rel} must call evaluateUniversalQualityGate()`);
        assert.match(src, /rejectReviewRequiredNiche:\s*true/, `${rel} must enforce rejectReviewRequiredNiche: true`);
        assert.match(src, /extractPersistedBusinessGateContext\(/, `${rel} must use extractPersistedBusinessGateContext()`);
      }

      const legacyStreamingRoutes = [
        "jobs/discoverJob.ts",
        "jobs/poolExpandJob.ts",
      ];
      for (const rel of legacyStreamingRoutes) {
        const src = readFileSync(path.join(repoSrc, rel), "utf8");
        assert.match(src, /evaluateLegacyRouteQualityGate\(/, `${rel} must call evaluateLegacyRouteQualityGate()`);
        assert.match(src, /createPersistedBusinessContextResolver\(/, `${rel} must reuse persisted business context via createPersistedBusinessContextResolver()`);
        assert.match(src, /rejectReviewRequiredNiche:\s*true/, `${rel} must enforce rejectReviewRequiredNiche: true`);
      }
    });

    it("produces identical accept/reject verdicts for live EngineLead shape and persisted Instant Pool row shape across invalid and valid fixtures", () => {
      interface ParityFixture {
        label: string;
        expectedAccepted: boolean;
        niche: string;
        liveLead: Record<string, unknown>;
        persistedRow: Record<string, unknown>;
      }

      const fixtures: ParityFixture[] = [
        {
          label: "valid specialty coffee shop",
          expectedAccepted: true,
          niche: "Coffee Shop",
          liveLead: {
            name: "Crude Craft Coffee Bar",
            category: "Coffee shop",
            categories: ["Coffee shop", "Cafe"],
            rating: 4.7,
            reviews: 215,
            address: "804 S Main St Ste 120, Fort Worth, TX 76104, United States",
            email: "hello@crudecoffeebar.com",
            phone: "+1 682-224-5541",
            instagram: "https://www.instagram.com/crudecraftcoffeebar/",
            website: "https://www.crudecoffeebar.com/",
            field_provenance: { website: { value: "https://www.crudecoffeebar.com/", status: "verified" } },
            signals: { website_reachable: true },
          },
          persistedRow: {
            name: "Crude Craft Coffee Bar",
            category: "Coffee shop",
            reviews_rating: 4.7,
            reviews_count: 215,
            address: "804 S Main St Ste 120, Fort Worth, TX 76104, United States",
            email: "hello@crudecoffeebar.com",
            phone: "+1 682-224-5541",
            instagram: "https://www.instagram.com/crudecraftcoffeebar/",
            website: "https://www.crudecoffeebar.com/",
            field_provenance: { website: { value: "https://www.crudecoffeebar.com/", status: "verified" } },
            signals: { website_reachable: true },
            raw_data: { categories: ["Coffee shop", "Cafe"] },
          },
        },
        {
          label: "valid multi-location branch sharing parent brand email & IG",
          expectedAccepted: true,
          niche: "Coffee Shop",
          liveLead: {
            name: "Avoca Coffee Roasters",
            category: "Coffee shop",
            categories: ["Coffee shop", "Coffee roasters"],
            rating: 4.7,
            reviews: 612,
            address: "835 Foch St, Fort Worth, TX 76107, United States",
            email: "info@avocacoffee.com",
            phone: "+1 817-887-9166",
            instagram: "https://www.instagram.com/avocacoffeefw/",
            website: "https://www.avocacoffee.com/",
            signals: {
              website_reachable: true,
              contact_audit: {
                website_addresses: ["1311 W Magnolia Ave, Fort Worth, TX 76104", "835 Foch St, Fort Worth, TX 76107"],
              },
            },
          },
          persistedRow: {
            name: "Avoca Coffee Roasters",
            category: "Coffee shop",
            reviews_rating: 4.7,
            reviews_count: 612,
            address: "835 Foch St, Fort Worth, TX 76107, United States",
            email: "info@avocacoffee.com",
            phone: "+1 817-887-9166",
            instagram: "https://www.instagram.com/avocacoffeefw/",
            website: "https://www.avocacoffee.com/",
            signals: {
              website_reachable: true,
              contact_audit: {
                website_addresses: ["1311 W Magnolia Ave, Fort Worth, TX 76104", "835 Foch St, Fort Worth, TX 76107"],
              },
            },
            raw_data: { categories: ["Coffee shop", "Coffee roasters"] },
          },
        },
        {
          label: "unreachable website with persisted unverified provenance",
          expectedAccepted: false,
          niche: "Coffee Shop",
          liveLead: {
            name: "Crude Craft Coffee Bar",
            category: "Coffee shop",
            rating: 4.7,
            reviews: 215,
            address: "804 S Main St Ste 120, Fort Worth, TX 76104, United States",
            email: "hello@crudecoffeebar.com",
            phone: "+1 682-224-5541",
            instagram: "https://www.instagram.com/crudecraftcoffeebar/",
            website: "https://www.crudecoffeebar.com/",
            field_provenance: {
              website: { value: "https://www.crudecoffeebar.com/", status: "unverified", reason: "owned_domain_unreachable" },
            },
            signals: { website_reachable: false },
          },
          persistedRow: {
            name: "Crude Craft Coffee Bar",
            category: "Coffee shop",
            reviews_rating: 4.7,
            reviews_count: 215,
            address: "804 S Main St Ste 120, Fort Worth, TX 76104, United States",
            email: "hello@crudecoffeebar.com",
            phone: "+1 682-224-5541",
            instagram: "https://www.instagram.com/crudecraftcoffeebar/",
            website: "https://www.crudecoffeebar.com/",
            field_provenance: {
              website: { value: "https://www.crudecoffeebar.com/", status: "unverified", reason: "owned_domain_unreachable" },
            },
            signals: { website_reachable: false },
          },
        },
        {
          label: "conflicting cross-source address (different state/city)",
          expectedAccepted: false,
          niche: "Coffee Shop",
          liveLead: {
            name: "Fake Cross-State Cafe",
            category: "Coffee shop",
            rating: 4.6,
            reviews: 95,
            address: "500 Main St, Fort Worth, TX 76102, United States",
            email: "hello@fakecrossstatecafe.com",
            phone: "+1 817-555-0199",
            instagram: "https://www.instagram.com/fakecrossstatecafe/",
            website: "https://fakecrossstatecafe.com/",
            signals: {
              website_reachable: true,
              contact_audit: { website_addresses: ["999 Broadway, Seattle, WA 98101"] },
            },
          },
          persistedRow: {
            name: "Fake Cross-State Cafe",
            category: "Coffee shop",
            reviews_rating: 4.6,
            reviews_count: 95,
            address: "500 Main St, Fort Worth, TX 76102, United States",
            email: "hello@fakecrossstatecafe.com",
            phone: "+1 817-555-0199",
            instagram: "https://www.instagram.com/fakecrossstatecafe/",
            website: "https://fakecrossstatecafe.com/",
            signals: {
              website_reachable: true,
              contact_audit: { website_addresses: ["999 Broadway, Seattle, WA 98101"] },
            },
          },
        },
        {
          label: "Cafe with contradictory website context (diner)",
          expectedAccepted: false,
          niche: "Coffee Shop",
          liveLead: {
            name: "Montgomery Street Cafe",
            category: "Cafe",
            rating: 4.5,
            reviews: 662,
            address: "2000 Montgomery St, Fort Worth, TX 76107, United States",
            email: "info@montgomerystreetcafe.com",
            phone: "+1 817-731-8033",
            instagram: "https://www.instagram.com/montgomerystreetcafe/",
            website: "https://montgomerystreetcafe.com/",
            signals: {
              website_reachable: true,
              contact_audit: {
                website_title: "Montgomery Street Cafe | Down-Home Diner",
                website_description: "Country-style cooking, home-cooked breakfast and comfort food.",
              },
            },
          },
          persistedRow: {
            name: "Montgomery Street Cafe",
            category: "Cafe",
            reviews_rating: 4.5,
            reviews_count: 662,
            address: "2000 Montgomery St, Fort Worth, TX 76107, United States",
            email: "info@montgomerystreetcafe.com",
            phone: "+1 817-731-8033",
            instagram: "https://www.instagram.com/montgomerystreetcafe/",
            website: "https://montgomerystreetcafe.com/",
            signals: {
              website_reachable: true,
              contact_audit: {
                website_title: "Montgomery Street Cafe | Down-Home Diner",
                website_description: "Country-style cooking, home-cooked breakfast and comfort food.",
              },
            },
          },
        },
        {
          label: "Cafe with contradictory secondary Maps category (Mediterranean restaurant)",
          expectedAccepted: false,
          niche: "Coffee Shop",
          liveLead: {
            name: "Lavash Cafe",
            category: "Cafe",
            categories: ["Cafe", "Mediterranean restaurant"],
            rating: 4.6,
            reviews: 820,
            address: "2985 N High St, Columbus, OH 43202, United States",
            email: "info@lavashcafe.com",
            phone: "+1 614-263-7777",
            instagram: "https://www.instagram.com/lavashcafe/",
            website: "https://lavashcafe.com/",
            signals: { website_reachable: true },
          },
          persistedRow: {
            name: "Lavash Cafe",
            category: "Cafe",
            reviews_rating: 4.6,
            reviews_count: 820,
            address: "2985 N High St, Columbus, OH 43202, United States",
            email: "info@lavashcafe.com",
            phone: "+1 614-263-7777",
            instagram: "https://www.instagram.com/lavashcafe/",
            website: "https://lavashcafe.com/",
            signals: { website_reachable: true },
            raw_data: { categories: ["Cafe", "Mediterranean restaurant"] },
          },
        },
        {
          label: "ambiguous niche with reviewRequired === true",
          expectedAccepted: false,
          niche: "Coffee Shop",
          liveLead: {
            name: "TownHall",
            category: "Restaurant",
            rating: 4.5,
            reviews: 450,
            address: "792 N High St, Columbus, OH 43215, United States",
            email: "info@townhallohiocity.com",
            phone: "+1 614-484-9999",
            instagram: "https://www.instagram.com/townhallcolumbus/",
            website: "https://townhallohiocity.com/",
            signals: {
              website_reachable: true,
              contact_audit: {
                website_title: "TownHall | Non-GMO Kitchen & Craft Beer",
                website_description: "Full-service restaurant, bar, and organic menu.",
              },
            },
          },
          persistedRow: {
            name: "TownHall",
            category: "Restaurant",
            reviews_rating: 4.5,
            reviews_count: 450,
            address: "792 N High St, Columbus, OH 43215, United States",
            email: "info@townhallohiocity.com",
            phone: "+1 614-484-9999",
            instagram: "https://www.instagram.com/townhallcolumbus/",
            website: "https://townhallohiocity.com/",
            signals: {
              website_reachable: true,
              contact_audit: {
                website_title: "TownHall | Non-GMO Kitchen & Craft Beer",
                website_description: "Full-service restaurant, bar, and organic menu.",
              },
            },
          },
        },
      ];

      for (const fx of fixtures) {
        const liveCtx = extractPersistedBusinessGateContext(fx.liveLead as any, (fx.liveLead.categories as string[] | undefined) ?? null);
        const liveVerdict = evaluateUniversalQualityGate({
          requestedNiche: fx.niche,
          name: String(fx.liveLead.name),
          category: (fx.liveLead.category as string) ?? null,
          secondaryCategories: liveCtx.secondaryCategories,
          websiteTitle: liveCtx.websiteTitle,
          websiteDescription: liveCtx.websiteDescription,
          rating: Number(fx.liveLead.rating),
          reviews: Number(fx.liveLead.reviews),
          storedAddress: String(fx.liveLead.address),
          websiteAddresses: liveCtx.websiteAddresses,
          isMultiLocationHint: liveCtx.isMultiLocationHint,
          addressProvenanceStatus: liveCtx.addressProvenanceStatus,
          countryCode: "US",
          email: (fx.liveLead.email as string) ?? null,
          phone: (fx.liveLead.phone as string) ?? null,
          instagram: (fx.liveLead.instagram as string) ?? null,
          website: (fx.liveLead.website as string) ?? null,
          websiteReachable: liveCtx.websiteReachable,
          fieldProvenance: (fx.liveLead.field_provenance as Record<string, unknown>) ?? null,
          requestedChannels: ["email", "phone", "instagram", "website"],
          rejectReviewRequiredNiche: true,
        });

        const poolCtx = extractPersistedBusinessGateContext(fx.persistedRow as any);
        const poolVerdict = evaluateUniversalQualityGate({
          requestedNiche: fx.niche,
          name: String(fx.persistedRow.name),
          category: (fx.persistedRow.category as string) ?? null,
          secondaryCategories: poolCtx.secondaryCategories,
          websiteTitle: poolCtx.websiteTitle,
          websiteDescription: poolCtx.websiteDescription,
          rating: Number(fx.persistedRow.reviews_rating),
          reviews: Number(fx.persistedRow.reviews_count),
          storedAddress: String(fx.persistedRow.address),
          websiteAddresses: poolCtx.websiteAddresses,
          isMultiLocationHint: poolCtx.isMultiLocationHint,
          addressProvenanceStatus: poolCtx.addressProvenanceStatus,
          countryCode: "US",
          email: (fx.persistedRow.email as string) ?? null,
          phone: (fx.persistedRow.phone as string) ?? null,
          instagram: (fx.persistedRow.instagram as string) ?? null,
          website: (fx.persistedRow.website as string) ?? null,
          websiteReachable: poolCtx.websiteReachable,
          fieldProvenance: (fx.persistedRow.field_provenance as Record<string, unknown>) ?? null,
          requestedChannels: ["email", "phone", "instagram", "website"],
          rejectReviewRequiredNiche: true,
        });

        assert.equal(liveVerdict.accepted, fx.expectedAccepted, `live route mismatch on "${fx.label}"`);
        assert.equal(poolVerdict.accepted, fx.expectedAccepted, `pool route mismatch on "${fx.label}"`);
        if (!liveVerdict.accepted && !poolVerdict.accepted) {
          assert.equal(liveVerdict.category, poolVerdict.category, `rejection category mismatch on "${fx.label}"`);
        }
      }
    });
  });

  describe("6. Phase 3.1 — Legacy Route Persisted Evidence & Instant Pool Under-Fetch Recovery", () => {
    function makeMockPersistedDb(rowsByPlaceId: Record<string, Record<string, unknown>>) {
      let queryCount = 0;
      const db = {
        from(table: string) {
          assert.equal(table, "businesses");
          return {
            select() {
              return {
                in(_col: string, values: string[]) {
                  queryCount += 1;
                  return {
                    limit() {
                      for (const v of values) {
                        if (rowsByPlaceId[v]) {
                          return Promise.resolve({ data: [rowsByPlaceId[v]], error: null });
                        }
                      }
                      return Promise.resolve({ data: [], error: null });
                    },
                  };
                },
              };
            },
          };
        },
      };
      return { db, getQueryCount: () => queryCount };
    }

    it("legacy discovery (discoverJob path) rejects a Cafe with persisted diner website evidence and caches lookups by Place ID", async () => {
      const { db, getQueryCount } = makeMockPersistedDb({
        ChIJMontgomeryDiner: {
          id: "biz-montgomery",
          name: "Montgomery Street Cafe",
          category: "Cafe",
          address: "2000 Montgomery St, Fort Worth, TX 76107, United States",
          signals: {
            website_reachable: true,
            contact_audit: {
              website_title: "Montgomery Street Cafe | Down-Home Diner",
              website_description: "Country-style cooking, home-cooked breakfast and comfort food.",
            },
          },
          raw_data: { categories: ["Cafe", "Diner"] },
          field_provenance: {},
        },
      });
      const resolver = createPersistedBusinessContextResolver(db);

      const streamedLead = makeBaseLead({
        name: "Montgomery Street Cafe",
        category: "Cafe",
        categories: ["Cafe"],
        place_id: "ChIJMontgomeryDiner",
        address: "2000 Montgomery St, Fort Worth, TX 76107, United States",
        email: "info@montgomerystreetcafe.com",
        phone: "+1 817-731-8033",
        instagram: "https://www.instagram.com/montgomerystreetcafe/",
        website: "https://montgomerystreetcafe.com/",
      });

      const verdict1 = await evaluateLegacyRouteQualityGate({
        lead: streamedLead,
        requestedNiche: "Coffee Shop",
        countryCode: "US",
        requestedChannels: ["email", "phone", "instagram", "website"],
        rejectReviewRequiredNiche: true,
        persistedContextResolver: resolver,
      });
      assert.equal(verdict1.accepted, false);
      if (!verdict1.accepted) {
        assert.equal(verdict1.category, "niche_mismatch");
      }
      assert.equal(getQueryCount(), 1);

      // Re-evaluating the same Place ID within the same job uses the cache (0 additional queries).
      const verdict2 = await evaluateLegacyRouteQualityGate({
        lead: streamedLead,
        requestedNiche: "Coffee Shop",
        countryCode: "US",
        requestedChannels: ["email", "phone", "instagram", "website"],
        rejectReviewRequiredNiche: true,
        persistedContextResolver: resolver,
      });
      assert.equal(verdict2.accepted, false);
      assert.equal(getQueryCount(), 1);

      // Candidates already rejected in Stage 1 (e.g. obvious niche mismatch) trigger 0 DB queries.
      const obviousNonCoffee = makeBaseLead({
        name: "Sparkle Laundromat",
        category: "Laundromat",
        place_id: "ChIJLaundrySkipDb",
      });
      const verdictSkip = await evaluateLegacyRouteQualityGate({
        lead: obviousNonCoffee,
        requestedNiche: "Coffee Shop",
        countryCode: "US",
        requestedChannels: ["email", "phone", "instagram", "website"],
        rejectReviewRequiredNiche: true,
        persistedContextResolver: resolver,
      });
      assert.equal(verdictSkip.accepted, false);
      assert.equal(getQueryCount(), 1);
    });

    it("pool expansion (poolExpandJob path) rejects persisted contradictory website evidence, secondary categories, unreachable website, and address conflicts", async () => {
      const { db } = makeMockPersistedDb({
        ChIJVickery: {
          id: "biz-vickery",
          name: "Vickery Cafe",
          category: "Cafe",
          address: "2421 W 7th St, Fort Worth, TX 76107, United States",
          signals: {
            website_reachable: true,
            contact_audit: {
              website_title: "Vickery Cafe | American, Breakfast Restaurant",
              website_description: "Classic American breakfast restaurant serving omelets and pancakes.",
            },
          },
          raw_data: { categories: ["Cafe", "Breakfast restaurant"] },
          field_provenance: {},
        },
        ChIJDeadSite: {
          id: "biz-dead",
          name: "Crude Craft Coffee Bar",
          category: "Coffee shop",
          address: "804 S Main St Ste 120, Fort Worth, TX 76104, United States",
          signals: { website_reachable: false, contact_audit: { homepage_fetch_failed: true } },
          raw_data: { categories: ["Coffee shop"] },
          field_provenance: {
            website: { value: "https://www.crudecoffeebar.com/", status: "unverified", reason: "owned_domain_unreachable" },
          },
        },
        ChIJBadAddr: {
          id: "biz-badaddr",
          name: "Cross State Roasters",
          category: "Coffee shop",
          address: "500 Main St, Fort Worth, TX 76102, United States",
          signals: {
            website_reachable: true,
            contact_audit: { website_addresses: ["999 Broadway, Seattle, WA 98101"] },
          },
          raw_data: { categories: ["Coffee shop"] },
          field_provenance: { address: { status: "conflicting" } },
        },
      });
      const resolver = createPersistedBusinessContextResolver(db);

      // Bare pool-growth run (requestedChannels: []) still catches persisted contradictory website evidence
      const vickeryVerdict = await evaluateLegacyRouteQualityGate({
        lead: makeBaseLead({
          name: "Vickery Cafe",
          category: "Cafe",
          categories: ["Cafe"],
          place_id: "ChIJVickery",
          email: "hello@vickerycafe.com",
          website: "https://vickerycafe.com/",
          instagram: "https://www.instagram.com/vickerycafe/",
        }),
        requestedNiche: "Coffee Shop",
        countryCode: "US",
        requestedChannels: [],
        rejectReviewRequiredNiche: true,
        persistedContextResolver: resolver,
      });
      assert.equal(vickeryVerdict.accepted, false);
      if (!vickeryVerdict.accepted) assert.equal(vickeryVerdict.category, "niche_mismatch");

      // Follow-up pool expansion catches persisted unreachable website provenance
      const deadSiteVerdict = await evaluateLegacyRouteQualityGate({
        lead: makeBaseLead({ place_id: "ChIJDeadSite" }),
        requestedNiche: "Coffee Shop",
        countryCode: "US",
        requestedChannels: ["email", "phone", "instagram", "website"],
        rejectReviewRequiredNiche: true,
        persistedContextResolver: resolver,
      });
      assert.equal(deadSiteVerdict.accepted, false);
      if (!deadSiteVerdict.accepted) assert.equal(deadSiteVerdict.category, "channel_gate");

      // Persisted address conflict is caught even on bare pool-growth
      const badAddrVerdict = await evaluateLegacyRouteQualityGate({
        lead: makeBaseLead({
          name: "Cross State Roasters",
          place_id: "ChIJBadAddr",
          address: "500 Main St, Fort Worth, TX 76102, United States",
          email: "hello@crossstateroasters.com",
          website: "https://crossstateroasters.com/",
          instagram: "https://www.instagram.com/crossstateroasters/",
        }),
        requestedNiche: "Coffee Shop",
        countryCode: "US",
        requestedChannels: [],
        rejectReviewRequiredNiche: true,
        persistedContextResolver: resolver,
      });
      assert.equal(badAddrVerdict.accepted, false);
      if (!badAddrVerdict.accepted) assert.equal(badAddrVerdict.category, "address_conflict");
    });

    it("missing website evidence (no persisted row or persisted row without website_title/description) never invents a mismatch", async () => {
      const { db, getQueryCount } = makeMockPersistedDb({
        ChIJMinimalRow: {
          id: "biz-minimal",
          name: "Roots Coffeehouse",
          category: "Cafe",
          address: "400 Bryan Ave, Fort Worth, TX 76104, United States",
          signals: { website_reachable: true }, // no contact_audit website_title/description
          raw_data: {},
          field_provenance: {},
        },
      });
      const resolver = createPersistedBusinessContextResolver(db);

      // Brand-new business not yet in DB
      const brandNewVerdict = await evaluateLegacyRouteQualityGate({
        lead: makeBaseLead({
          name: "Sunbeam Coffee Co",
          category: "Coffee shop",
          place_id: "ChIJBrandNew999",
          email: "hello@sunbeamcoffeeco.com",
          website: "https://sunbeamcoffeeco.com/",
          instagram: "https://www.instagram.com/sunbeamcoffeeco/",
        }),
        requestedNiche: "Coffee Shop",
        countryCode: "US",
        requestedChannels: ["email", "phone", "instagram", "website"],
        rejectReviewRequiredNiche: true,
        persistedContextResolver: resolver,
      });
      assert.equal(brandNewVerdict.accepted, true);

      // Existing persisted Cafe with missing website_title/description
      const minimalPersistedVerdict = await evaluateLegacyRouteQualityGate({
        lead: makeBaseLead({
          name: "Roots Coffeehouse",
          category: "Cafe",
          place_id: "ChIJMinimalRow",
          address: "400 Bryan Ave, Fort Worth, TX 76104, United States",
          email: "info@rootscoffeehouse.com",
          website: "https://rootscoffeehouse.com/",
          instagram: "https://www.instagram.com/rootscoffeehouse/",
        }),
        requestedNiche: "Coffee Shop",
        countryCode: "US",
        requestedChannels: ["email", "phone", "instagram", "website"],
        rejectReviewRequiredNiche: true,
        persistedContextResolver: resolver,
      });
      assert.equal(minimalPersistedVerdict.accepted, true);
      assert.equal(getQueryCount(), 2);

      // Candidate without a Place ID skips DB completely (0 queries) and passes cleanly
      const noPlaceIdVerdict = await evaluateLegacyRouteQualityGate({
        lead: makeBaseLead({
          name: "No Place ID Roasters",
          category: "Coffee shop",
          place_id: undefined,
          fingerprints: [],
          email: "hello@noplaceidroasters.com",
          website: "https://noplaceidroasters.com/",
          instagram: "https://www.instagram.com/noplaceidroasters/",
        }),
        requestedNiche: "Coffee Shop",
        countryCode: "US",
        requestedChannels: ["email", "phone", "instagram", "website"],
        rejectReviewRequiredNiche: true,
        persistedContextResolver: resolver,
      });
      assert.equal(noPlaceIdVerdict.accepted, true);
      assert.equal(getQueryCount(), 2);
    });

    it("computePoolLookupLimit applies bounded 3x single-niche headroom and 5x multi-bucket headroom capped at 500", () => {
      assert.equal(computePoolLookupLimit(10, 1, 1), 10 * POOL_OVERFETCH_MULTIPLIER);
      assert.equal(computePoolLookupLimit(100, 1, 1), 300);
      assert.equal(computePoolLookupLimit(250, 1, 1), MAX_POOL_LOOKUP_LIMIT);
      assert.equal(computePoolLookupLimit(20, 2, 1), 100);
      assert.equal(computePoolLookupLimit(150, 2, 1), MAX_POOL_LOOKUP_LIMIT);
    });

    it("Instant Pool (lookupAndDeliverFromPool) rejects invalid pool rows and still delivers valid businesses beyond the initial filtered batch", async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "test";
      const fakeDb = new FakeDb();
      const restore = installFakeSupabase(supabaseAdmin, fakeDb);

      try {
        // Seed 5 businesses matching SQL pool_lookup criteria (newest first via order in array):
        //   #1: Stale unreachable website (`owned_domain_unreachable`) -> MUST BE REJECTED
        //   #2: Cafe with diner website evidence (`Montgomery Street Cafe`) -> MUST BE REJECTED
        //   #3: Directory website (`fortworth.com/listings/...`) -> MUST BE REJECTED
        //   #4: Valid specialty coffee shop #1 (position 4 — beyond quantity=2!) -> MUST BE DELIVERED
        //   #5: Valid specialty coffee shop #2 (position 5 — beyond quantity=2!) -> MUST BE DELIVERED
        fakeDb.businesses.push(
          {
            id: "biz-1-unreachable",
            name: "Dead Domain Coffee",
            niche: "Coffee Shop",
            category: "Coffee shop",
            region: "United States",
            country_code: "US",
            address: "100 Main St, Fort Worth, TX 76102, United States",
            email: "hello@deaddomaincoffee.com",
            phone: "+1 817-555-0101",
            instagram: "https://www.instagram.com/deaddomaincoffee/",
            website: "https://deaddomaincoffee.com/",
            reviews_rating: 4.7,
            reviews_count: 150,
            is_disqualified: false,
            archived_at: null,
            signals: { website_reachable: false, contact_audit: { homepage_fetch_failed: true } },
            field_provenance: {
              website: { value: "https://deaddomaincoffee.com/", status: "unverified", reason: "owned_domain_unreachable" },
            },
            raw_data: { categories: ["Coffee shop"] },
          },
          {
            id: "biz-2-diner",
            name: "Montgomery Street Cafe",
            niche: "Coffee Shop",
            category: "Cafe",
            region: "United States",
            country_code: "US",
            address: "2000 Montgomery St, Fort Worth, TX 76107, United States",
            email: "info@montgomerystreetcafe.com",
            phone: "+1 817-731-8033",
            instagram: "https://www.instagram.com/montgomerystreetcafe/",
            website: "https://montgomerystreetcafe.com/",
            reviews_rating: 4.5,
            reviews_count: 662,
            is_disqualified: false,
            archived_at: null,
            signals: {
              website_reachable: true,
              contact_audit: {
                website_title: "Montgomery Street Cafe | Down-Home Diner",
                website_description: "Country-style cooking, home-cooked breakfast and comfort food.",
              },
            },
            field_provenance: {},
            raw_data: { categories: ["Cafe", "Diner"] },
          },
          {
            id: "biz-3-directory",
            name: "Listing Page Coffee",
            niche: "Coffee Shop",
            category: "Coffee shop",
            region: "United States",
            country_code: "US",
            address: "300 Main St, Fort Worth, TX 76102, United States",
            email: "info@fortworth.com",
            phone: "+1 817-555-0103",
            instagram: "https://www.instagram.com/visitfortworth/",
            website: "https://www.fortworth.com/listings/listing-page-coffee/999/",
            reviews_rating: 4.6,
            reviews_count: 90,
            is_disqualified: false,
            archived_at: null,
            signals: { website_reachable: true },
            field_provenance: {},
            raw_data: { categories: ["Coffee shop"] },
          },
          {
            id: "biz-4-valid-1",
            name: "Crude Craft Coffee Bar",
            niche: "Coffee Shop",
            category: "Coffee shop",
            region: "United States",
            country_code: "US",
            address: "804 S Main St Ste 120, Fort Worth, TX 76104, United States",
            email: "hello@crudecoffeebar.com",
            phone: "+1 682-224-5541",
            instagram: "https://www.instagram.com/crudecraftcoffeebar/",
            website: "https://www.crudecoffeebar.com/",
            reviews_rating: 4.8,
            reviews_count: 564,
            is_disqualified: false,
            archived_at: null,
            signals: { website_reachable: true },
            field_provenance: { website: { value: "https://www.crudecoffeebar.com/", status: "verified" } },
            raw_data: { categories: ["Coffee shop"] },
          },
          {
            id: "biz-5-valid-2",
            name: "Roots Coffeehouse",
            niche: "Coffee Shop",
            category: "Coffee shop",
            region: "United States",
            country_code: "US",
            address: "400 Bryan Ave, Fort Worth, TX 76104, United States",
            email: "info@rootscoffeehouse.com",
            phone: "+1 817-349-8059",
            instagram: "https://www.instagram.com/rootscoffeehouse/",
            website: "https://rootscoffeehouse.com/",
            reviews_rating: 4.7,
            reviews_count: 319,
            is_disqualified: false,
            archived_at: null,
            signals: { website_reachable: true },
            field_provenance: { website: { value: "https://rootscoffeehouse.com/", status: "verified" } },
            raw_data: { categories: ["Coffee shop"] },
          },
        );

        const result = await lookupAndDeliverFromPool({
          userId: "user-pool-p31",
          region: "United States",
          niche: "Coffee Shop",
          professionSlug: null,
          rank: false,
          quantity: 2,
          scrapeJobId: "job-pool-p31",
          dailyLimit: 50,
          monthlyLimit: 500,
          channels: ["email", "phone", "instagram", "website"],
        });

        // Verify pool_lookup was requested with bounded 3x headroom (p_limit = 6, NOT 2)
        const rpcCall = fakeDb.rpcCalls.find((c) => c.fn === "pool_lookup");
        assert.ok(rpcCall, "expected pool_lookup RPC call");
        assert.equal(rpcCall!.args.p_limit, 6);

        // Invalid rows (#1, #2, #3) never reach delivery; valid rows (#4, #5) beyond the
        // initial 2-row slice ARE delivered for full 2/2 fulfillment (shortfall === 0)!
        assert.equal(result.delivered.length, 2);
        assert.equal(result.shortfall, 0);
        assert.deepEqual(
          result.delivered.map((d) => d.businessId),
          ["biz-4-valid-1", "biz-5-valid-2"],
        );
        assert.equal(fakeDb.leads.length, 2);
        assert.equal(fakeDb.usageUsed, 2);
        assert.equal(result.skipped.channelMismatch, 2); // #1 unreachable + #3 directory
        assert.equal(result.skipped.qualityMismatch, 1); // #2 diner
      } finally {
        restore();
        if (prevNodeEnv === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = prevNodeEnv;
        }
      }
    });
  });
});
