import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { evaluateNicheRelevance } from "../nicheRelevance.js";
import { isValidEmail } from "../leadValidation.js";
import {
  evaluateLeadContactVerification,
  isChannelEvidenceAcceptable,
  verifyEmailForBusiness,
  verifyInstagramForBusiness,
  verifyPhoneForBusiness,
  verifyWebsiteForBusiness,
} from "../contactVerification.js";
import { cleanRawAddress, normalizeAddress, verifyAddressConsistency } from "../addressValidation.js";
import { channelsSatisfied, evaluateCandidateChannelGate, mergeEnrichedChannels } from "../channelFilter.js";
import { processDiscoveredCandidate } from "../../discovery/candidatePipeline.js";
import type { EngineLead } from "../../scraperBridge/pythonBridge.js";

const FOUR_CHANNELS = ["email", "phone", "instagram", "website"];

describe("Lead Quality Investigation & Validation Overhaul", () => {
  describe("1. Niche relevance failures from iteration2_v1_0_59_leads.csv", () => {
    it("rejects laundry service, discount retailer, wine shop, and adult entertainment from Coffee Shop search", () => {
      const laundry = evaluateNicheRelevance("Coffee Shop", "Laundry service", "Laundry Bar");
      assert.equal(laundry.status, "mismatch");

      const daiso = evaluateNicheRelevance("Coffee Shop", "Asian household goods store", "Daiso - Japanese Household Goods");
      assert.equal(daiso.status, "mismatch");

      const discount = evaluateNicheRelevance("Coffee Shop", "Discount store", "Budget Bargains");
      assert.equal(discount.status, "mismatch");

      const wine = evaluateNicheRelevance("Coffee Shop", "Wine store", "Highland Park Wine");
      assert.equal(wine.status, "mismatch");

      const adultClub = evaluateNicheRelevance("Coffee Shop", "Adult entertainment club", "Plan B Gentlemen's Club");
      assert.equal(adultClub.status, "mismatch");

      const bistroWine = evaluateNicheRelevance("Coffee Shop", "French restaurant", "Amélie Upper West Side Bistro & Wine Bar");
      assert.equal(bistroWine.status, "mismatch");

      const diner = evaluateNicheRelevance("Coffee Shop", "Diner", "The Viand");
      assert.equal(diner.status, "mismatch");
    });

    it("accepts legitimate multi-category coffee shops and uses website content when category is ambiguous", () => {
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Coffee shop", "Saint Coffee Shop").status, "match");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Bakery", "Loba Pastry + Coffee").status, "match");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Cafe", "Gnarwhal Coffee Co.").status, "match");
      assert.equal(evaluateNicheRelevance("Coffee Shop", "Coffee roasters", "Irving Farm Coffee Roasters").status, "match");

      // Multi-category venue with generic Maps category confirmed via website content
      const multiCat = evaluateNicheRelevance("Coffee Shop", "Establishment", "Corner Market Goods", {
        websiteTitle: "Corner Market — Specialty Coffee & Espresso Bar",
        websiteDescription: "Serving artisan coffee, pour over, and pastries daily.",
      });
      assert.equal(multiCat.status, "match");

      // Generic category with website proving unrelated vertical is rejected
      const offNicheSite = evaluateNicheRelevance("Coffee Shop", "Establishment", "Suds & Spin", {
        websiteTitle: "Suds & Spin — Wash and Fold Laundry Service",
        websiteDescription: "Same-day dry cleaning and laundromat pickup.",
      });
      assert.equal(offNicheSite.status, "mismatch");

      // Genuinely uncertain category without evidence is flagged reviewRequired
      const uncertain = evaluateNicheRelevance("Coffee Shop", "Establishment", "The Corner Spot");
      assert.equal(uncertain.status, "ambiguous");
      assert.equal(uncertain.reviewRequired, true);
    });
  });

  describe("2. Email ownership, role classification, and syntactic hardening", () => {
    it("rejects CSV syntactic/SaaS-vendor leaks: feels@home.bold, 000@wakefern.com, support@powerfulform.com", () => {
      assert.equal(isValidEmail("feels@home.bold"), false);
      assert.equal(isValidEmail("000@wakefern.com"), false);
      assert.equal(isValidEmail("support@powerfulform.com"), false);
    });

    it("flags press/media/accessibility emails as unverified rather than verified general business contacts", () => {
      const press = verifyEmailForBusiness({
        email: "press@breakfast-company.com",
        businessName: "West Hollywood Breakfast Company",
        website: "https://breakfast-company.com",
        source: "mailto",
      });
      assert.equal(press.status, "unverified");
      assert.equal(isChannelEvidenceAcceptable(press), false);

      const accessibility = verifyEmailForBusiness({
        email: "accessibility@oootea.world",
        businessName: "Odd One Out Tea Sawtelle",
        website: "https://www.oootea.world/us",
        source: "mailto",
      });
      assert.equal(accessibility.status, "unverified");
      assert.equal(isChannelEvidenceAcceptable(accessibility), false);

      const pressCtx = verifyEmailForBusiness({
        email: "jane@breakfast-company.com",
        businessName: "West Hollywood Breakfast Company",
        website: "https://breakfast-company.com",
        source: "mailto",
        contextRole: "press_or_media",
      });
      assert.equal(pressCtx.status, "unverified");
      assert.equal(isChannelEvidenceAcceptable(pressCtx), false);
    });

    it("rejects unrelated third-party PR/marketing/agency email domains from CSV", () => {
      // West Hollywood Breakfast Company -> PR agency Alt Strategies
      const prAgency = verifyEmailForBusiness({
        email: "mark@altstrategies.com",
        businessName: "West Hollywood Breakfast Company",
        website: "https://breakfast-company.com",
        source: "mailto",
      });
      assert.equal(prAgency.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(prAgency), false);

      // MANOLY'S BAKERY & CAFE -> web agency Marketing Diferente
      const webAgency = verifyEmailForBusiness({
        email: "info@marketingdiferente.com",
        businessName: "MANOLY'S BAKERY & CAFE",
        website: "https://www.manolysbakeryandcafe.com",
        source: "mailto",
      });
      assert.equal(webAgency.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(webAgency), false);

      // Unison Coffee -> unrelated bandwithchicago.net
      const unrelatedThirdParty = verifyEmailForBusiness({
        email: "info@bandwithchicago.net",
        businessName: "Unison Coffee",
        website: "http://unison.coffee",
        source: "homepage",
      });
      assert.equal(unrelatedThirdParty.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(unrelatedThirdParty), false);
    });

    it("accepts own-domain emails and legitimate Gmail/iCloud business emails", () => {
      const ownDomain = verifyEmailForBusiness({
        email: "info@saintcoffeeshop.com",
        businessName: "Saint Coffee Shop",
        website: "https://www.saintcoffeeshop.com",
        source: "mailto",
      });
      assert.equal(ownDomain.status, "verified");
      assert.equal(isChannelEvidenceAcceptable(ownDomain), true);

      const brandGmail = verifyEmailForBusiness({
        email: "ourmutualcity@gmail.com",
        businessName: "Our Mutual City Coffee Company",
        website: "http://ourmutualcity.com",
        source: "mailto",
      });
      assert.equal(brandGmail.status, "verified");
      assert.equal(isChannelEvidenceAcceptable(brandGmail), true);

      const ownerPersonalGmail = verifyEmailForBusiness({
        email: "maria.garcia@gmail.com",
        businessName: "Sunbeam Coffee House",
        website: "https://sunbeamcoffee.com",
        source: "mailto",
      });
      assert.equal(ownerPersonalGmail.status, "partially_verified");
      assert.equal(isChannelEvidenceAcceptable(ownerPersonalGmail), true);
    });
  });

  describe("3. Instagram ownership verification", () => {
    it("rejects unrelated Instagram handles from CSV (@oceanosofficial, @jordbans, @cafearomanyc)", () => {
      const manoly = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/oceanosofficial/",
        businessName: "MANOLY'S BAKERY & CAFE",
        website: "https://www.manolysbakeryandcafe.com",
        source: "anchor_href",
      });
      assert.equal(manoly.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(manoly), false);

      const charlotte = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/jordbans/",
        businessName: "Charlotte Cafe",
        website: "http://www.charlottecafe.com",
        source: "existing_record",
      });
      assert.equal(charlotte.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(charlotte), false);

      const adora = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/cafearomanyc/",
        businessName: "Cafe Adora",
        website: "https://cafeadora.com",
        source: "anchor_href",
      });
      assert.equal(adora.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(adora), false);
    });

    it("accepts verified business Instagram handles including acronyms, dotted handles, and domain stems", () => {
      const exact = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/saintcoffeeshop/",
        businessName: "Saint Coffee Shop",
        website: "https://www.saintcoffeeshop.com",
        source: "anchor_href",
      });
      assert.equal(exact.status, "verified");

      const acronym = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/omccoffeeco/",
        businessName: "Our Mutual City Coffee Company",
        website: "http://ourmutualcity.com",
        source: "anchor_href",
      });
      assert.equal(isChannelEvidenceAcceptable(acronym), true);

      const dotted = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/oootea.us/",
        businessName: "Odd One Out Tea Sawtelle",
        website: "https://www.oootea.world/us",
        source: "anchor_href",
      });
      assert.equal(dotted.status, "verified");

      const backlink = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/totallycreativebrand/",
        businessName: "Corner Espresso",
        website: "https://cornerespresso.com",
        instagramExternalWebsite: "https://www.cornerespresso.com/menu",
      });
      assert.equal(backlink.status, "verified");
    });
  });

  describe("4. Phone cross-source verification and Maps branch preservation", () => {
    it("detects single-location Maps vs website phone conflict and preserves Maps phone", () => {
      const conflict = verifyPhoneForBusiness({
        mapsPhone: "+1 (310) 473-0622",
        websitePhone: "+1 (310) 340-1988",
        websitePhones: ["+1 (310) 340-1988"],
        countryCode: "US",
      });
      assert.equal(conflict.status, "conflicting");
      assert.equal(conflict.normalizedValue, "+1 (310) 473-0622");

      // mergeEnrichedChannels must NEVER overwrite a valid Maps phone with a conflicting enriched phone
      const merged = mergeEnrichedChannels(
        { name: "MANOLY'S", phone: "+1 (310) 473-0622", country_code: "US" },
        { phone: "+1 (310) 340-1988", email: "hello@manolysbakeryandcafe.com" },
        { countryCode: "US" },
      );
      assert.equal(merged.phone, "+1 (310) 473-0622");
    });

    it("handles multi-location businesses cleanly without overwriting branch phone", () => {
      const multi = verifyPhoneForBusiness({
        mapsPhone: "+1 (310) 774-0210",
        websitePhone: "+1 (619) 937-3074",
        websitePhones: ["+1 (619) 937-3074", "+1 (619) 819-2092"],
        countryCode: "US",
        isMultiLocationHint: true,
      });
      assert.equal(multi.status, "partially_verified");
      assert.equal(multi.normalizedValue, "+1 (310) 774-0210");

      const corroborated = verifyPhoneForBusiness({
        mapsPhone: "+1 (646) 422-7167",
        websitePhone: "+1 (202) 621-7169",
        websitePhones: ["+1 (202) 621-7169", "+1 (212) 533-2962", "+1 (646) 422-7167"],
        countryCode: "US",
      });
      assert.equal(corroborated.status, "verified");
      assert.equal(corroborated.normalizedValue, "+1 (646) 422-7167");
    });
  });

  describe("5. Website ownership classification", () => {
    it("distinguishes owned sites and hosted storefronts from directories, social profiles, and aggregators", () => {
      assert.equal(
        verifyWebsiteForBusiness({ website: "https://www.saintcoffeeshop.com", businessName: "Saint Coffee Shop", websiteReachable: true }).status,
        "verified",
      );
      assert.equal(
        verifyWebsiteForBusiness({ website: "https://roastery.square.site", businessName: "Roastery", websiteReachable: true }).status,
        "partially_verified",
      );
      assert.equal(
        verifyWebsiteForBusiness({ website: "https://www.yelp.com/biz/some-cafe", businessName: "Some Cafe" }).status,
        "invalid",
      );
      assert.equal(
        verifyWebsiteForBusiness({ website: "https://www.facebook.com/somecafe", businessName: "Some Cafe" }).status,
        "invalid",
      );
      assert.equal(
        verifyWebsiteForBusiness({ website: "https://www.doordash.com/store/some-cafe", businessName: "Some Cafe" }).status,
        "unverified",
      );
    });
  });

  describe("6. Address normalization and ZIP/multi-location consistency", () => {
    it("strips localized trailing country text and detects single-location ZIP conflict", () => {
      const cleaned = cleanRawAddress("4360 Tujunga Ave Unit 5, Studio City, CA 91604، الولايات المتحدة");
      assert.equal(cleaned, "4360 Tujunga Ave Unit 5, Studio City, CA 91604");
      assert.equal(normalizeAddress(cleaned, "US")?.postalCode, "91604");

      const zipConflict = verifyAddressConsistency({
        mapsAddress: "11400 Ventura Blvd, Studio City, CA 91604",
        websiteAddresses: ["8900 Melrose Ave, West Hollywood, CA 90069"],
        countryCode: "US",
      });
      assert.equal(zipConflict.status, "conflicting");
      assert.match(zipConflict.reason, /address_zip_conflict:91604_vs_90069/);
    });

    it("detects legacy stored-vs-Maps branch mismatch (Charlotte Cafe) while allowing multi-location websites", () => {
      const branchConflict = verifyAddressConsistency({
        mapsAddress: "2541 Broadway, New York, NY 10025",
        storedAddress: "605 2nd Ave, New York, NY 10016",
        countryCode: "US",
      });
      assert.equal(branchConflict.status, "conflicting");
      assert.equal(branchConflict.reason, "stored_vs_maps_branch_address_conflict");

      const multiMatched = verifyAddressConsistency({
        mapsAddress: "71 Irving Place, New York, NY 10003",
        websiteAddresses: [
          "71 Irving Place, New York, NY 10003",
          "224 West 79th St, New York, NY 10024",
        ],
        countryCode: "US",
      });
      assert.equal(multiMatched.status, "verified");
      assert.equal(multiMatched.details.isMultiLocationWebsite, true);

      const multiUnlisted = verifyAddressConsistency({
        mapsAddress: "7141 Santa Monica Blvd Ste 500, West Hollywood, CA 90046",
        websiteAddresses: [
          "635 G St, San Diego, CA 92101",
          "3025 Adams Ave, San Diego, CA 92116",
        ],
        countryCode: "US",
      });
      assert.equal(multiUnlisted.status, "partially_verified");
      assert.equal(multiUnlisted.details.isMultiLocationWebsite, true);
    });
  });

  describe("7. Full qualification gate & end-to-end candidate pipeline", () => {
    it("channel gate rejects unrelated IG, press/agency email, and conflicting phone with structured reasons", () => {
      const manolyEval = evaluateCandidateChannelGate(
        {
          name: "MANOLY'S BAKERY & CAFE",
          email: "info@marketingdiferente.com",
          phone: "+1 (310) 473-0622",
          instagram: "https://www.instagram.com/oceanosofficial/",
          website: "https://www.manolysbakeryandcafe.com",
          country_code: "US",
        },
        FOUR_CHANNELS,
        "all",
        { countryCode: "US" },
      );
      assert.equal(manolyEval.satisfied, false);
      assert.ok(manolyEval.failures.some((f) => f.channel === "email" && f.status === "conflicting"));
      assert.ok(manolyEval.failures.some((f) => f.channel === "instagram" && f.status === "conflicting"));

      const bundle = evaluateLeadContactVerification({
        name: "Saint Coffee Shop",
        email: "info@saintcoffeeshop.com",
        emailSource: "mailto",
        mapsPhone: "+1 (818) 358-2378",
        websitePhone: "+1 (818) 358-2378",
        instagram: "https://www.instagram.com/saintcoffeeshop/",
        instagramSource: "anchor_href",
        website: "https://www.saintcoffeeshop.com",
        websiteReachable: true,
        mapsAddress: "11706 Moorpark St, Studio City, CA 91604",
        websiteAddresses: ["11706 Moorpark St, Studio City, CA 91604"],
        countryCode: "US",
      });
      assert.equal(bundle.email.status, "verified");
      assert.equal(bundle.phone.status, "verified");
      assert.equal(bundle.instagram.status, "verified");
      assert.equal(bundle.website.status, "verified");
      assert.equal(bundle.address.status, "verified");
      assert.equal(
        channelsSatisfied(
          {
            name: "Saint Coffee Shop",
            email: "info@saintcoffeeshop.com",
            phone: "+1 (818) 358-2378",
            instagram: "https://www.instagram.com/saintcoffeeshop/",
            website: "https://www.saintcoffeeshop.com",
            country_code: "US",
          },
          FOUR_CHANNELS,
        ),
        true,
      );
    });

    it("end-to-end processDiscoveredCandidate rejects off-niche, ZIP conflict, and unrelated IG before delivery", async () => {
      let deliveries = 0;
      const makeLead = (overrides: Partial<EngineLead>): EngineLead => ({
        name: "Saint Coffee Shop",
        category: "Coffee shop",
        niche: "Coffee Shop",
        address: "11706 Moorpark St, Studio City, CA 91604",
        phone: "+1 (818) 358-2378",
        website: "https://www.saintcoffeeshop.com",
        maps_link: "https://www.google.com/maps/place/Saint",
        place_id: "place_saint_1",
        rating: 4.7,
        reviews: 178,
        fingerprints: ["place:place_saint_1"],
        country_code: "US",
        ...overrides,
      } as EngineLead);

      const makeDeps = (enrichedRow: Record<string, unknown>) => ({
        db: {
          from(table: string) {
            return {
              select() { return this; },
              eq() { return this; },
              async maybeSingle() {
                if (table === "leads") return { data: null, error: null };
                if (table === "businesses") return { data: enrichedRow, error: null };
                return { data: null, error: null };
              },
            };
          },
        },
        upsertBusinessFromEngineLead: async () => "biz-1",
        ensureEnriched: async () => ({
          status: "completed" as const,
          enrichmentCompleted: true,
          ranInline: true,
          recoveryEnqueued: false,
        }),
        enqueueBusinessProcessing: async () => "enqueued" as const,
        deliverLead: async () => {
          deliveries += 1;
          return { businessId: "biz-1", wasNewForUser: true };
        },
        recordTimeToFirstLead: () => {},
        publishDiscoveryLiveEvent: () => {},
      });

      // 1. Laundry Bar rejected before upsert/enrichment
      const rLaundry = await processDiscoveredCandidate(
        {
          lead: makeLead({ name: "Laundry Bar", category: "Laundry service" }),
          planId: "plan-1",
          effectiveScoutId: 1,
          requestedChannels: FOUR_CHANNELS,
          userId: "user-1",
          region: "United States",
          scrapeJobId: "job-1",
          dailyLimit: 100,
          monthlyLimit: 1000,
        },
        makeDeps({}),
      );
      assert.equal(rLaundry.outcome, "rejected");
      assert.match((rLaundry as any).reason, /niche_mismatch/);
      assert.equal(deliveries, 0);

      // 2. Single-location ZIP conflict rejected post-enrichment before delivery
      const rZipConflict = await processDiscoveredCandidate(
        {
          lead: makeLead({}),
          planId: "plan-1",
          effectiveScoutId: 1,
          requestedChannels: FOUR_CHANNELS,
          userId: "user-1",
          region: "United States",
          scrapeJobId: "job-1",
          dailyLimit: 100,
          monthlyLimit: 1000,
        },
        makeDeps({
          id: "biz-1",
          name: "Saint Coffee Shop",
          category: "Coffee shop",
          address: "11706 Moorpark St, Studio City, CA 91604",
          email: "info@saintcoffeeshop.com",
          phone: "+1 (818) 358-2378",
          instagram: "https://www.instagram.com/saintcoffeeshop/",
          website: "https://www.saintcoffeeshop.com",
          signals: {
            contact_audit: {
              website_addresses: ["1200 Market St, San Francisco, CA 94102"],
            },
          },
        }),
      );
      assert.equal(rZipConflict.outcome, "rejected");
      assert.match((rZipConflict as any).reason, /address_conflict:address_zip_conflict/);
      assert.equal(deliveries, 0);

      // 3. Unrelated Instagram (@jordbans) rejected by strict 4-channel gate
      const rBadIg = await processDiscoveredCandidate(
        {
          lead: makeLead({
            name: "Charlotte Cafe",
            website: "https://www.charlottecafe.com",
            address: "605 2nd Ave, New York, NY 10016",
          }),
          planId: "plan-1",
          effectiveScoutId: 1,
          requestedChannels: FOUR_CHANNELS,
          userId: "user-1",
          region: "United States",
          scrapeJobId: "job-1",
          dailyLimit: 100,
          monthlyLimit: 1000,
        },
        makeDeps({
          id: "biz-1",
          name: "Charlotte Cafe",
          category: "Coffee shop",
          address: "605 2nd Ave, New York, NY 10016",
          email: "info@charlottecafe.com",
          phone: "+1 (347) 318-7107",
          instagram: "https://www.instagram.com/jordbans/",
          website: "https://www.charlottecafe.com",
          signals: {},
        }),
      );
      assert.equal(rBadIg.outcome, "rejected");
      assert.match((rBadIg as any).reason, /post_enrichment_channel_gate/);
      assert.equal(deliveries, 0);

      // 4. Legitimate Gmail coffee shop passes end-to-end and delivers cleanly
      const rGood = await processDiscoveredCandidate(
        {
          lead: makeLead({
            name: "Our Mutual City Coffee Company",
            website: "https://ourmutualcity.com",
            address: "11706 Moorpark St, Studio City, CA 91604",
          }),
          planId: "plan-1",
          effectiveScoutId: 1,
          requestedChannels: FOUR_CHANNELS,
          userId: "user-1",
          region: "United States",
          scrapeJobId: "job-1",
          dailyLimit: 100,
          monthlyLimit: 1000,
        },
        makeDeps({
          id: "biz-1",
          name: "Our Mutual City Coffee Company",
          category: "Coffee shop",
          address: "11706 Moorpark St, Studio City, CA 91604",
          email: "ourmutualcity@gmail.com",
          phone: "+1 (818) 358-2378",
          instagram: "https://www.instagram.com/omccoffeeco/",
          website: "https://ourmutualcity.com",
          signals: {
            contact_audit: {
              website_addresses: ["11706 Moorpark St, Studio City, CA 91604"],
            },
          },
        }),
      );
      assert.equal(rGood.outcome, "accepted");
      assert.equal(deliveries, 1);
    });

    it("pre-release regression: conflicting phone/website provenance is rejected and Migration 064 contract holds", async () => {
      const fs = await import("node:fs");
      const sql064 = fs.readFileSync("migrations/064_lead_quality_ownership_and_provenance.sql", "utf8");
      assert.ok(sql064.includes("CREATE OR REPLACE FUNCTION public._is_valid_contact_email"));
      assert.ok(sql064.includes("CREATE OR REPLACE FUNCTION public._is_valid_contact_instagram"));
      assert.ok(sql064.includes("CREATE OR REPLACE FUNCTION public.sync_business_enrichment_fingerprints"));
      assert.ok(sql064.includes("coalesce(b.field_provenance, '{}'::jsonb) || p_field_provenance"));
      assert.ok(sql064.includes("WHEN public._is_valid_contact_phone(v_current_phone, v_country_code) THEN v_current_phone"));
      assert.ok(!sql064.includes("ALTER TABLE"), "Migration 064 must not mutate table DDL");

      // Conflicting website or phone in field_provenance fails strict 4-channel gate
      const phoneConflict = evaluateCandidateChannelGate(
        {
          name: "Saint Coffee Shop",
          email: "info@saintcoffeeshop.com",
          phone: "+1 (818) 358-2378",
          instagram: "https://www.instagram.com/saintcoffeeshop/",
          website: "https://www.saintcoffeeshop.com",
          country_code: "US",
          field_provenance: {
            phone: { value: "+1 (818) 358-2378", status: "conflicting", reason: "maps_vs_website_phone_conflict" },
          },
        },
        FOUR_CHANNELS,
        "all",
        { countryCode: "US" },
      );
      assert.equal(phoneConflict.satisfied, false);
      assert.equal(phoneConflict.failures[0]?.channel, "phone");
      assert.equal(phoneConflict.failures[0]?.status, "conflicting");

      const webConflict = evaluateCandidateChannelGate(
        {
          name: "Saint Coffee Shop",
          email: "info@saintcoffeeshop.com",
          phone: "+1 (818) 358-2378",
          instagram: "https://www.instagram.com/saintcoffeeshop/",
          website: "https://www.saintcoffeeshop.com",
          country_code: "US",
          field_provenance: {
            website: { value: "https://www.saintcoffeeshop.com", status: "conflicting", reason: "parked_domain" },
          },
        },
        FOUR_CHANNELS,
        "all",
        { countryCode: "US" },
      );
      assert.equal(webConflict.satisfied, false);
      assert.equal(webConflict.failures[0]?.channel, "website");
      assert.equal(webConflict.failures[0]?.status, "conflicting");
    });
  });
});
