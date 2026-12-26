/**
 * Contact Ownership Hardening (Implementation Phase 1) — Regression Test Suite.
 *
 * Covers:
 *   A. Montgomery Street Cafe (city tourism / directory listing cascade)
 *   B. The Trailhead at Clearfork (venue/district vs tenant entity confusion)
 *   C. Legitimate multi-location brands (Avoca, Summer Moon, Pax & Beneficia, Fox in the Snow)
 *   D. General regressions (legitimate /locations/ paths, "at"/"in" brand names,
 *      role-based mailboxes, tourism/CVB websites & handles, and channelFilter parity)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateLeadContactVerification,
  isChannelEvidenceAcceptable,
  verifyEmailForBusiness,
  verifyInstagramForBusiness,
  verifyPhoneForBusiness,
  verifyWebsiteForBusiness,
} from "../contactVerification.js";
import { channelsSatisfied, evaluateCandidateChannelGate } from "../channelFilter.js";

describe("Contact Ownership Hardening (Phase 1)", () => {
  describe("A. Montgomery Street Cafe — Directory & Tourism Cascade Prevention", () => {
    const businessName = "Montgomery Street Cafe";
    const directoryUrl = "https://www.fortworth.com/listings/montgomery-street-cafe/2377/";
    const tourismEmail = "drewhays@fortworth.com";
    const tourismIg = "https://www.instagram.com/visitfortworth/";
    const branchPhone = "+1 817-731-8033";
    const branchAddress = "2000 Montgomery St, Fort Worth, TX 76107, United States";

    it("rejects fortworth.com/listings/... as a business-owned website even when phone & address corroborate", () => {
      const web = verifyWebsiteForBusiness({
        website: directoryUrl,
        businessName,
        source: "google_maps",
        websiteReachable: true,
        phoneCorroborated: true,
        addressCorroborated: true,
      });

      assert.equal(web.status, "invalid");
      assert.equal(isChannelEvidenceAcceptable(web), false);
      assert.match(web.reason, /third_party_directory_listing_path/);
    });

    it("refuses to verify tourism staff email drewhays@fortworth.com as business-owned", () => {
      const email = verifyEmailForBusiness({
        email: tourismEmail,
        businessName,
        website: directoryUrl,
        source: "mailto",
      });

      assert.equal(email.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(email), false);
    });

    it("refuses to verify city tourism Instagram @visitfortworth even with a bio backlink to fortworth.com", () => {
      const ig = verifyInstagramForBusiness({
        instagram: tourismIg,
        businessName,
        website: directoryUrl,
        source: "anchor_href",
        instagramExternalWebsite: "https://www.fortworth.com/",
      });

      assert.equal(ig.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(ig), false);
      assert.match(ig.reason, /tourism_or_destination_instagram_handle/);
    });

    it("fails the full bundle & 4-channel gate for Montgomery Street Cafe without breaking valid Maps phone", () => {
      const bundle = evaluateLeadContactVerification({
        name: businessName,
        website: directoryUrl,
        websiteReachable: true,
        email: tourismEmail,
        emailSource: "mailto",
        instagram: tourismIg,
        instagramSource: "anchor_href",
        mapsPhone: branchPhone,
        websitePhone: branchPhone,
        mapsAddress: branchAddress,
        websiteAddresses: [
          "111 W. 4th Street, Suite 200, Fort Worth, Texas 76102",
          "2000 Montgomery Street, Fort Worth, TX 76107-4013",
        ],
        countryCode: "US",
      });

      assert.equal(isChannelEvidenceAcceptable(bundle.website), false);
      assert.equal(isChannelEvidenceAcceptable(bundle.email), false);
      assert.equal(isChannelEvidenceAcceptable(bundle.instagram), false);
      assert.equal(bundle.phone.status, "verified");

      const gate = evaluateCandidateChannelGate(
        {
          name: businessName,
          website: directoryUrl,
          email: tourismEmail,
          instagram: tourismIg,
          phone: branchPhone,
          country_code: "US",
        },
        ["email", "phone", "instagram", "website"],
        "all",
        { countryCode: "US" },
      );

      assert.equal(gate.satisfied, false);
      const failedChannels = gate.failures.map((f) => f.channel).sort();
      assert.deepEqual(failedChannels, ["email", "instagram", "website"]);
    });
  });

  describe("B. The Trailhead at Clearfork — Venue vs Tenant Entity Resolution", () => {
    const businessName = "The Trailhead at Clearfork";
    const venueWebsite = "https://www.clearfork1848.com/";
    const venueEmail = "events@clearfork1848.com";
    const venueIg = "https://www.instagram.com/discoverclearfork/";
    const venuePhone = "+1 (817) 731-7396";

    it("rejects Clearfork district website as tenant-owned even with corroboration", () => {
      const web = verifyWebsiteForBusiness({
        website: venueWebsite,
        businessName,
        websiteReachable: true,
        phoneCorroborated: true,
        addressCorroborated: true,
      });

      assert.equal(web.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(web), false);
      assert.match(web.reason, /venue_or_host_domain_not_tenant:clearfork/);
    });

    it("prevents events@clearfork1848.com from establishing tenant ownership", () => {
      const email = verifyEmailForBusiness({
        email: venueEmail,
        businessName,
        website: venueWebsite,
        source: "mailto",
      });

      assert.equal(email.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(email), false);
    });

    it("prevents @discoverclearfork and @clearfork1848 from establishing tenant ownership", () => {
      const igDiscover = verifyInstagramForBusiness({
        instagram: venueIg,
        businessName,
        website: venueWebsite,
        source: "anchor_href",
        instagramExternalWebsite: venueWebsite,
      });
      assert.equal(igDiscover.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(igDiscover), false);

      const igHost = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/clearfork1848/",
        businessName,
        website: venueWebsite,
        source: "anchor_href",
      });
      assert.equal(igHost.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(igHost), false);
    });

    it("handles generic tenant + host qualifier patterns ('inside', '@', 'in')", () => {
      const insideWeb = verifyWebsiteForBusiness({
        website: "https://www.shoppingdistrict.com/",
        businessName: "Coffee Shop inside Shopping District",
        websiteReachable: true,
      });
      assert.equal(isChannelEvidenceAcceptable(insideWeb), false);

      const atHotelWeb = verifyWebsiteForBusiness({
        website: "https://www.grandplazahotel.com/",
        businessName: "Restaurant @ Grand Plaza Hotel",
        websiteReachable: true,
      });
      assert.equal(isChannelEvidenceAcceptable(atHotelWeb), false);

      const atHotelEmail = verifyEmailForBusiness({
        email: "concierge@grandplazahotel.com",
        businessName: "Restaurant @ Grand Plaza Hotel",
        website: "https://www.grandplazahotel.com/",
        source: "mailto",
      });
      assert.equal(isChannelEvidenceAcceptable(atHotelEmail), false);
    });

    it("fails the 4-channel gate for The Trailhead at Clearfork", () => {
      const ok = channelsSatisfied(
        {
          name: businessName,
          website: venueWebsite,
          email: venueEmail,
          instagram: venueIg,
          phone: venuePhone,
          country_code: "US",
        },
        ["email", "phone", "instagram", "website"],
        "all",
        { countryCode: "US" },
      );
      assert.equal(ok, false);
    });
  });

  describe("C. Legitimate Multi-Location Brands & Branch Identity Preservation", () => {
    const legitimateCases = [
      {
        name: "Avoca Coffee Roasters",
        website: "http://avocacoffee.com/",
        email: "info@avocacoffee.com",
        instagram: "https://www.instagram.com/avocacoffeefw/",
        mapsPhone: "+1 682-233-0957",
        branchAddress: "1311 W Magnolia Ave, Fort Worth, TX 76104, United States",
      },
      {
        name: "Summer Moon Coffee",
        website: "https://locations.summermooncoffee.com/locations/main-st-forth-worth/",
        email: "southmain@summermoondfw.com",
        instagram: "https://www.instagram.com/summermoonfortworth/",
        mapsPhone: "+1 817-439-9007",
        branchAddress: "625 S Main St, Fort Worth, TX 76104, United States",
      },
      {
        name: "Pax & Beneficia Coffee - Fort Worth",
        website: "https://paxandbeneficia.com/pages/downtown-fort-worth",
        email: "hello@paxandbeneficia.com",
        instagram: "https://www.instagram.com/paxandbeneficia/",
        mapsPhone: "+1 972-740-7764",
        branchAddress: "101 W 5th St Ste 105, Fort Worth, TX 76102, United States",
      },
      {
        name: "Fox in the Snow Cafe",
        website: "https://www.foxinthesnow.com/",
        email: "info@foxinthesnow.com",
        instagram: "https://www.instagram.com/foxinthesnowcafe/",
        mapsPhone: "+1 614-826-0007",
        branchAddress: "1031 N 4th St, Columbus, OH 43201, United States",
      },
    ];

    for (const biz of legitimateCases) {
      it(`preserves verified ownership for ${biz.name}`, () => {
        const bundle = evaluateLeadContactVerification({
          name: biz.name,
          website: biz.website,
          websiteReachable: true,
          email: biz.email,
          emailSource: "mailto",
          instagram: biz.instagram,
          instagramSource: "anchor_href",
          mapsPhone: biz.mapsPhone,
          websitePhone: biz.mapsPhone,
          mapsAddress: biz.branchAddress,
          countryCode: "US",
        });

        assert.equal(bundle.website.status, "verified", `${biz.name} website should stay verified`);
        assert.equal(bundle.email.status, "verified", `${biz.name} email should stay verified`);
        assert.equal(bundle.instagram.status, "verified", `${biz.name} instagram should stay verified`);
        assert.equal(bundle.phone.status, "verified", `${biz.name} phone should stay verified`);

        assert.equal(
          channelsSatisfied(
            {
              name: biz.name,
              website: biz.website,
              email: biz.email,
              instagram: biz.instagram,
              phone: biz.mapsPhone,
              country_code: "US",
            },
            ["email", "phone", "instagram", "website"],
            "all",
            { countryCode: "US" },
          ),
          true,
        );
      });
    }

    it("preserves distinct branch-specific Maps phones across multi-location Avoca branches", () => {
      const branch1Phone = verifyPhoneForBusiness({
        mapsPhone: "+1 682-233-0957",
        websitePhones: ["+1 817-878-4249", "+1 817-200-3049"],
        countryCode: "US",
        isMultiLocationHint: true,
      });
      const branch2Phone = verifyPhoneForBusiness({
        mapsPhone: "+1 817-878-4249",
        websitePhones: ["+1 817-878-4249", "+1 817-200-3049"],
        countryCode: "US",
        isMultiLocationHint: true,
      });

      assert.equal(branch1Phone.normalizedValue, "+1 (682) 233-0957");
      assert.equal(branch1Phone.status, "partially_verified");
      assert.equal(branch2Phone.normalizedValue, "+1 (817) 878-4249");
      assert.equal(branch2Phone.status, "verified");
    });
  });

  describe("D. General Regressions — Paths, Brand Names, Role Mailboxes, Tourism Sites", () => {
    it("allows legitimate business websites containing /locations/, /location/, and /pages/", () => {
      for (const item of [
        { name: "Summer Moon Coffee", url: "https://locations.summermooncoffee.com/locations/main-st-forth-worth/" },
        { name: "Crimson Cup Coffee Shop", url: "https://www.crimsoncup.com/about/location/clintonville" },
        { name: "Kahwa Coffee", url: "https://kahwacoffee.com/pages/cafe-fort-worth-magnolia" },
        { name: "The Kava Bar Fort Worth", url: "https://lovethekavabar.com/locations/fort-worth" },
      ]) {
        const res = verifyWebsiteForBusiness({
          website: item.url,
          businessName: item.name,
          websiteReachable: true,
        });
        assert.equal(res.status, "verified", `${item.url} must remain verified`);
      }
    });

    it("rejects diverse third-party directory paths and CVB/tourism websites without hurting brand-matched businesses", () => {
      const dirUrls = [
        "https://cityguide.org/listing/local-cafe-12",
        "https://chamberlocal.org/directory/joes-coffee",
        "https://downtownbiz.org/businesses/joes-coffee",
        "https://mycitychamber.org/member/joes-coffee",
        "https://localplaces.org/places/joes-coffee",
        "https://metroevents.org/venue/joes-coffee",
        "https://www.visitfortworth.com/",
        "https://www.experiencecolumbus.com/eat-and-drink/",
        "https://www.discoverlosangeles.com/",
      ];
      for (const url of dirUrls) {
        const res = verifyWebsiteForBusiness({
          website: url,
          businessName: "Joe's Artisan Coffee",
          websiteReachable: true,
          phoneCorroborated: true,
          addressCorroborated: true,
        });
        assert.equal(res.status, "invalid", `${url} should be rejected as non-owned directory/tourism site`);
      }

      // A business whose OWN brand matches the domain with /listings/ or "explore" must NOT be rejected
      const ownBrandDirPath = verifyWebsiteForBusiness({
        website: "https://www.apexrealty.com/listings/downtown",
        businessName: "Apex Realty",
        websiteReachable: true,
      });
      assert.equal(ownBrandDirPath.status, "verified");

      const ownBrandExplore = verifyWebsiteForBusiness({
        website: "https://www.explorecoffee.com/",
        businessName: "Explore Coffee Roasters",
        websiteReachable: true,
      });
      assert.equal(ownBrandExplore.status, "verified");

      const ownBrandExploreIg = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/explorecoffee/",
        businessName: "Explore Coffee Roasters",
        website: "https://www.explorecoffee.com/",
        source: "anchor_href",
      });
      assert.equal(ownBrandExploreIg.status, "verified");
    });

    it("preserves legitimate business names containing 'at' or 'in' when they own their domain", () => {
      const cases = [
        { name: "Breakfast at Tiffany's", website: "https://www.breakfastattiffanys.com/", ig: "https://www.instagram.com/breakfastattiffanys/" },
        { name: "Hole In The Wall Cafe - Lower East Side", website: "https://holeinthewallnyc.com/les", ig: "https://www.instagram.com/holeinthewallnyc/" },
        { name: "One Line Coffee at Capitol Square", website: "https://www.onelinecoffee.com/", ig: "https://www.instagram.com/onelinecoffee/" },
        { name: "Northstar Cafe in the Short North", website: "https://www.thenorthstarcafe.com/", ig: "https://www.instagram.com/northstarcafe/" },
        { name: "WellSmiles DYNTL at Greenway", website: "https://www.dyntl.com/", ig: "https://www.instagram.com/wellsmilesdyntl/" },
        { name: "The Trailhead at Clearfork", website: "https://www.thetrailheadatclearfork.com/", ig: "https://www.instagram.com/thetrailheadatclearfork/" },
      ];

      for (const c of cases) {
        const w = verifyWebsiteForBusiness({ website: c.website, businessName: c.name, websiteReachable: true });
        const ig = verifyInstagramForBusiness({ instagram: c.ig, businessName: c.name, website: c.website, source: "anchor_href" });
        assert.equal(w.status, "verified", `${c.name} -> ${c.website} should be verified`);
        assert.equal(ig.status, "verified", `${c.name} -> ${c.ig} should be verified`);
      }
    });

    it("handles role-based mailboxes (events@, leasing@, tourism@, visitor@, visitors@) proportionally", () => {
      // Without tenant brand ownership on an unrelated or venue domain -> must NOT pass as tenant-owned
      for (const mailbox of [
        "events@clearfork1848.com",
        "leasing@clearfork1848.com",
        "tourism@fortworth.com",
        "visitor@visitcolumbus.com",
        "visitors@downtownaustin.org",
      ]) {
        const res = verifyEmailForBusiness({
          email: mailbox,
          businessName: "The Trailhead at Clearfork",
          website: "https://www.clearfork1848.com/",
          source: "mailto",
        });
        assert.equal(isChannelEvidenceAcceptable(res), false, `${mailbox} must not establish tenant ownership`);
      }

      // Role mailbox on a genuinely tenant-owned brand domain -> NOT blindly invalid,
      // downgraded to partially_verified rather than over-claiming verified general inbox
      const tenantEvents = verifyEmailForBusiness({
        email: "events@crudecoffeebar.com",
        businessName: "Crude Craft Coffee Bar",
        website: "https://www.crudecoffeebar.com/",
        source: "mailto",
      });
      assert.equal(tenantEvents.status, "partially_verified");
      assert.notEqual(tenantEvents.status, "invalid");

      // Role mailbox on a custom domain with NO brand match to business name -> unverified
      const unbrandedLeasing = verifyEmailForBusiness({
        email: "leasing@randomholdings.com",
        businessName: "Crude Craft Coffee Bar",
        website: "https://www.randomholdings.com/",
        source: "mailto",
      });
      assert.equal(unbrandedLeasing.status, "unverified");
      assert.equal(isChannelEvidenceAcceptable(unbrandedLeasing), false);
    });
  });
});
