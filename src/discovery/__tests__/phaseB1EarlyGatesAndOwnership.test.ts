import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateNicheRelevance } from "../../lib/nicheRelevance.js";
import { evaluateLeadQuality } from "../../lib/leadQualityPolicy.js";
import { isValidEmail, isValidPhone, isValidPhoneForCountry, sanitizeLeadContacts } from "../../lib/leadValidation.js";
import { evaluateEarlyChannelPrune } from "../earlyPrune.js";
import { checkUserAlreadyOwnsCandidate, processDiscoveredCandidate, validateDiscoveryCandidate } from "../candidatePipeline.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..", "..");

describe("Phase B1 — Early Candidate Filtering & Ownership Gates", () => {
  describe("1. Niche / Category Relevance (Coffee Shop)", () => {
    it("accepts pure coffee shops, cafes, roasters, and rejects bakeries/bagel shops under Coffee Shop", () => {
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Coffee shop", "Cavo Coffee").status, "match");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Cafe", "Overflow Coffee").status, "match");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Coffee roasters", "Tabeeb Roasters").status, "match");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Bakery", "Loba Pastry + Coffee").status, "mismatch");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Bagel shop", "New York Bagel Cafe").status, "mismatch");
    });

    it("rejects supermarkets, shopping malls, antique stores, and unrelated restaurants/taverns", () => {
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Supermarket", "South Loop Market").status, "mismatch");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Grocery store", "Whole Foods").status, "mismatch");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Shopping mall", "Westfield Fashion Square").status, "mismatch");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Antique furniture store", "Litt Concept House").status, "mismatch");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Gastropub", "Commonwealth Tavern").status, "mismatch");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Italian restaurant", "Osteria La Buca").status, "mismatch");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Japanese restaurant", "Taisho").status, "mismatch");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Syrian restaurant", "Sincerely Syria").status, "mismatch");
    });

    it("preserves explicit Cafe categories while rejecting sit-down restaurants named Cafe", () => {
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Italian restaurant", "Cafe Roma").status, "mismatch");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Cafe & Restaurant", "Bistro Brew").status, "match");
    });
  });

  describe("2. Rating & Review Thresholds", () => {
    it("rejects observed rating < 4.0 and observed reviews < 20", () => {
      const lowRating = evaluateLeadQuality({ rating: 3.8, reviews: 120 });
      assert.equal(lowRating.reject, true);
      const lowReviews = evaluateLeadQuality({ rating: 4.7, reviews: 12 });
      assert.equal(lowReviews.reject, true);
    });

    it("preserves unknown review counts (0 or null) without fabricating poor quality", () => {
      assert.equal(evaluateLeadQuality({ rating: 4.6, reviews: 0 }).reject, false);
      assert.equal(evaluateLeadQuality({ rating: 4.6, reviews: null }).reject, false);
      assert.equal(evaluateLeadQuality({ rating: 4.6, reviews: 20 }).reject, false);
    });
  });

  describe("3. US Phone & Vendor Email Validation", () => {
    it("accepts valid US phone numbers and rejects foreign/placeholder numbers", () => {
      assert.equal(isValidPhoneForCountry("+1 (312) 783-8373", "US"), true);
      assert.equal(isValidPhoneForCountry("312-783-8373", "US"), true);
      assert.equal(isValidPhoneForCountry("+44760526520520", "US"), false);
      assert.equal(isValidPhoneForCountry("+95123456789", "US"), false);
      assert.equal(isValidPhone("+95123456789"), false);
    });

    it("sanitizes invalid US phone before early channel prune when phone is required", () => {
      const lead: any = {
        name: "Cafe Tabeeb",
        address: "712 S Wells St, Chicago, IL 60607",
        place_id: "place_tabeeb",
        phone: "+44760526520520",
        website: "https://www.tabeebroasters.com",
        country_code: "US",
      };
      const v = validateDiscoveryCandidate(lead, { countryCode: "US" });
      assert.equal(v.valid, true);
      assert.equal(lead.phone, "");
      const prune = evaluateEarlyChannelPrune(lead, ["email", "phone", "instagram", "website"]);
      // Phone is missing on Maps, but website is valid so enrichment can still attempt to recover it
      assert.equal(prune.prune, false);
    });

    it("rejects known theme/SaaS vendor placeholder emails", () => {
      assert.equal(isValidEmail("barista@qodeinteractive.com"), false);
      assert.equal(isValidEmail("support@schedulista.com"), false);
      assert.equal(isValidEmail("hello@cavocoffee.com"), true);
    });
  });

  describe("4. Contact Channel Strictness & Maps Instagram Preservation", () => {
    it("keeps channelMatch='all' strict for all 4 channels and preserves Maps IG URLs", () => {
      const noWebsite = evaluateEarlyChannelPrune(
        { name: "No Web Cafe", phone: "+1 312 555 0100", website: "" },
        ["email", "phone", "instagram", "website"],
      );
      assert.equal(noWebsite.prune, true);

      const leadWithIg: any = {
        name: "IG Cafe",
        address: "123 Main St, Chicago, IL",
        place_id: "place_ig",
        phone: "+1 312 555 0199",
        website: "https://igcafe.com",
        instagram: "https://www.instagram.com/igcafe/",
      };
      const v = validateDiscoveryCandidate(leadWithIg, { countryCode: "US" });
      assert.equal(v.valid, true);
      assert.ok(leadWithIg.instagram.includes("instagram.com/igcafe"));
    });
  });

  describe("5. Pre-Upsert User Ownership & Cross-User Sharing", () => {
    it("detects user-owned lead before upsert while allowing another user to discover the same business", async () => {
      const bizId = "11111111-1111-1111-1111-111111111111";
      const userA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const userB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

      const makeDb = (ownedBy: string) => ({
        from(table: string) {
          return {
            select() { return this; },
            eq(col: string, val: string) {
              (this as any)[col] = val;
              return this;
            },
            async maybeSingle() {
              if (table === "businesses" && (this as any).place_id === "place_123") {
                return { data: { id: bizId }, error: null };
              }
              if (table === "leads" && (this as any).user_id === ownedBy && (this as any).business_id === bizId) {
                return { data: { id: 99 }, error: null };
              }
              return { data: null, error: null };
            },
          };
        },
      });

      const db = makeDb(userA);
      const resA = await checkUserAlreadyOwnsCandidate({ db, userId: userA, placeId: "place_123" });
      assert.equal(resA.owned, true);
      assert.equal(resA.businessId, bizId);

      const resB = await checkUserAlreadyOwnsCandidate({ db, userId: userB, placeId: "place_123" });
      assert.equal(resB.owned, false);

      // Missing business ID returns { owned: false } safely
      const missingBizDb = {
        from() {
          return {
            select() { return this; },
            eq() { return this; },
            async maybeSingle() { return { data: { id: null }, error: null }; },
          };
        },
      };
      const resMissing = await checkUserAlreadyOwnsCandidate({ db: missingBizDb, userId: userA, placeId: "place_123" });
      assert.equal(resMissing.owned, false);
    });

    it("processDiscoveredCandidate returns duplicate with businessId and propagates effectiveScoutId without calling upsert", async () => {
      const bizId = "22222222-2222-2222-2222-222222222222";
      const userId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const events: any[] = [];
      let upsertCalled = false;

      const db: any = {
        from(table: string) {
          return {
            select() { return this; },
            eq(col: string, val: string) { (this as any)[col] = val; return this; },
            async maybeSingle() {
              if (table === "businesses") return { data: { id: bizId }, error: null };
              if (table === "leads") return { data: { id: 101 }, error: null };
              return { data: null, error: null };
            },
          };
        },
      };

      const res = await processDiscoveredCandidate(
        {
          lead: {
            name: "Owned Coffee",
            address: "100 Main St, Chicago, IL",
            place_id: "place_owned_1",
            phone: "+1 (312) 555-0199",
            website: "https://ownedcoffee.io",
            niche: "Coffee Shop",
            category: "Coffee shop",
            rating: 4.6,
            reviews: 45,
          } as any,
          planId: "plan-1",
          effectiveScoutId: 7,
          areaLabel: "Loop",
          requestedChannels: ["email", "phone", "instagram", "website"],
          userId,
          region: "United States",
          scrapeJobId: "job-1",
        },
        {
          db,
          publishDiscoveryLiveEvent: (evt: any) => events.push(evt),
          upsertBusinessFromEngineLead: async () => {
            upsertCalled = true;
            return bizId;
          },
        } as any,
      );

      assert.equal(upsertCalled, false);
      assert.deepEqual(res, { outcome: "duplicate", businessId: bizId });
      const rejEvt = events.find((e) => e.type === "candidate_rejected");
      assert.ok(rejEvt);
      assert.equal(rejEvt.scoutId, 7);
      assert.equal(rejEvt.reason, "duplicate_already_owned_by_user");
    });

    it("discoveryPlanJob.ts wires niche relevance and pre-upsert ownership check before upsertBusinessFromEngineLead", () => {
      const src = readFileSync(path.join(repoRoot, "src", "jobs", "discoveryPlanJob.ts"), "utf8");
      const valIdx = src.indexOf("const validation = validateDiscoveryCandidate(");
      const nicheIdx = src.indexOf("evaluateNicheRelevance(candidateNiche");
      const qualIdx = src.indexOf("evaluateLeadQuality({");
      const pruneIdx = src.indexOf("evaluateEarlyChannelPrune(lead, requestedChannels)");
      const preOwnIdx = src.indexOf("checkUserAlreadyOwnsCandidate(");
      const upsertIdx = src.indexOf("await upsertBusinessFromEngineLead(");

      assert.ok(valIdx > 0 && nicheIdx > valIdx && qualIdx > nicheIdx && pruneIdx > qualIdx, "early gates ordered before pool");
      assert.ok(preOwnIdx > pruneIdx && upsertIdx > preOwnIdx, "pre-upsert ownership check runs before upsertBusinessFromEngineLead");
    });
  });
});
