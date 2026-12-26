import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { verifyAddressConsistency } from "../../lib/addressValidation.js";
import {
  evaluateLeadContactVerification,
  isChannelEvidenceAcceptable,
  verifyEmailForBusiness,
  verifyInstagramForBusiness,
  verifyWebsiteForBusiness,
} from "../../lib/contactVerification.js";
import { extractWebsiteSignalsFromHtml } from "../../lib/leadInvestigate.js";
import { buildEvidenceBundle } from "../evidenceCollector.js";
import { classifyBusinessModel } from "../businessModel.js";
import { runCouncilAudit } from "../runner.js";
import { buildFreelancerServiceProfile } from "../serviceCatalog.js";

const devProfile = buildFreelancerServiceProfile({
  professionSlug: "programming_tech",
  services: [
    "Website Development",
    "Mobile Applications",
    "Web Applications",
    "AI Integrations",
    "Business Automation",
  ],
});

describe("Dentist Batch Quality Calibration & Council Accuracy Audit", () => {
  describe("1. Branch & address conflict detection (Healthy Chelsea-style & prefix-bleed)", () => {
    it("detects single-location same-ZIP street-number conflict (200 W 15th St vs 77 W 15th St) while preserving Maps branch address", () => {
      const res = verifyAddressConsistency({
        mapsAddress: "200 W 15th St, New York, NY 10011",
        websiteAddresses: ["77 W 15th Street, New York, NY 10011"],
        countryCode: "US",
      });
      assert.equal(res.status, "conflicting");
      assert.equal(res.value, "200 W 15th St, New York, NY 10011");
      assert.match(res.reason, /address_street_conflict:200_vs_77/);
      assert.equal(res.details.zipMatch, true);
      assert.equal(res.details.streetNumberMatch, false);
    });

    it("verifies matching single-location address (Healthy Chelsea 77 W 15th St) and ignores phone-tail prefixed duplicate addresses", () => {
      const healthyChelsea = verifyAddressConsistency({
        mapsAddress: "77 W 15th St, New York, NY 10011",
        websiteAddresses: ["77 W 15th Street, New York, NY 10011"],
        countryCode: "US",
      });
      assert.equal(healthyChelsea.status, "verified");
      assert.equal(healthyChelsea.details.isMultiLocationWebsite, false);

      // Phone-tail prefix bleed from Bright Smile Dental ("7048 2791 W 5th St")
      // must NOT falsely flag the site as multi-location
      const brightSmile = verifyAddressConsistency({
        mapsAddress: "2791 W 5th St, Brooklyn, NY 11224",
        websiteAddresses: [
          "2791 W 5th St, Brooklyn, NY 11224",
          "7048 2791 W 5th St, Brooklyn, NY 11224",
        ],
        countryCode: "US",
      });
      assert.equal(brightSmile.status, "verified");
      assert.equal(brightSmile.details.isMultiLocationWebsite, false);
      assert.equal(brightSmile.details.websiteAddresses.length, 1);
    });
  });

  describe("2. Legitimate brand/domain aliases and official website corroboration", () => {
    it("upgrades custom doctor/creative domains to verified when corroborated by Maps phone/address (Bright Smile Dental, Park West Dental)", () => {
      const brightSmile = evaluateLeadContactVerification({
        name: "Bright Smile Dental",
        website: "https://www.vkdds.com",
        websiteReachable: true,
        email: "info@vkdds.com",
        emailSource: "mailto",
        mapsPhone: "+1 (646) 859-7048",
        websitePhone: "+1 (646) 859-7048",
        websitePhones: ["+1 (646) 859-7048"],
        instagram: "https://www.instagram.com/vkdds/",
        instagramSource: "anchor_href",
        mapsAddress: "2791 W 5th St, Brooklyn, NY 11224",
        websiteAddresses: ["2791 W 5th St, Brooklyn, NY 11224"],
        countryCode: "US",
      });
      assert.equal(brightSmile.website.status, "verified");
      assert.match(brightSmile.website.reason, /owned_domain_cross_source_corroborated/);
      assert.equal(brightSmile.email.status, "verified");
      assert.equal(brightSmile.phone.status, "verified");
      assert.equal(brightSmile.address.status, "verified");

      const parkWest = evaluateLeadContactVerification({
        name: "Park West Dental",
        website: "http://www.34teeth.com",
        websiteReachable: true,
        email: "ledja@34teeth.com",
        emailSource: "mailto",
        mapsPhone: "+1 (773) 348-3384",
        websitePhone: "+1 (773) 348-3384",
        websitePhones: ["+1 (773) 348-3384"],
        instagram: "https://www.instagram.com/parkwestdental34teeth/",
        instagramSource: "anchor_href",
        mapsAddress: "2424 N Ashland Ave, Chicago, IL 60614",
        websiteAddresses: [],
        countryCode: "US",
      });
      assert.equal(parkWest.website.status, "verified");
      assert.equal(parkWest.website.confidence, 90);

      // Uncorroborated custom domain without brand overlap stays partially_verified
      const uncorroborated = verifyWebsiteForBusiness({
        website: "https://www.xyzdental99.com",
        businessName: "Park West Dental",
        websiteReachable: true,
        phoneCorroborated: false,
        addressCorroborated: false,
      });
      assert.equal(uncorroborated.status, "partially_verified");
    });

    it("handles trademark symbols before NFKD (SmileSpace™ -> smilespace.com)", () => {
      const res = verifyWebsiteForBusiness({
        website: "https://www.smilespace.com",
        businessName: "SmileSpace™",
        websiteReachable: true,
      });
      assert.equal(res.status, "verified");
      assert.match(res.reason, /owned_domain_brand_matched/);
    });

    it("upgrades authoritative official-site sister/brand domain emails to verified (WellSmiles DYNTL, Westend Dental, Cera Dentistry) while keeping DSO/acronym/unattributed emails honest", () => {
      const wellSmiles = verifyEmailForBusiness({
        email: "greenwaydentist@dyntl.com",
        businessName: "WellSmiles DYNTL at Greenway",
        website: "https://www.wellsmilesgreenway.com",
        source: "mailto",
      });
      assert.equal(wellSmiles.status, "verified");

      const westend = verifyEmailForBusiness({
        email: "info@westenddental.com",
        businessName: "Westend Dental of Lincoln Park Chicago",
        website: "https://dentistlincolnparkchicago.com",
        source: "mailto",
      });
      assert.equal(westend.status, "verified");

      const cera = verifyEmailForBusiness({
        email: "info@ceradentistry.com",
        businessName: "Cera Dentistry",
        website: "https://ceradentistryhouston.com",
        source: "cloudflare",
      });
      assert.equal(cera.status, "verified");

      // Parent DSO domain (mb2dental.com) does NOT falsely match on generic "dental";
      // matches via local-part "briq" and stays honestly partially_verified.
      const briq = verifyEmailForBusiness({
        email: "briq@mb2dental.com",
        businessName: "Briq Dental & Orthodontics",
        website: "http://www.briqdental.com",
        source: "mailto",
      });
      assert.equal(briq.status, "partially_verified");
      assert.match(briq.reason, /parent_domain_local_brand_matched/);

      // Unrelated third-party dental agency email with zero distinctive overlap is still rejected!
      const unrelatedDentalVendor = verifyEmailForBusiness({
        email: "hello@randomdentalagency.com",
        businessName: "Cera Dentistry",
        website: "https://ceradentistryhouston.com",
        source: "mailto",
      });
      assert.equal(unrelatedDentalVendor.status, "conflicting");
    });
  });

  describe("3. Instagram handles with weak name similarity vs unrelated accounts", () => {
    it("marks legitimate doctor/acronym handles linked from official site as partially_verified and rejects unrelated dental handles", () => {
      // Cera Dentistry -> @dr.abe.dentistry linked from official site via anchor_href
      // Must NOT over-claim "verified" purely on generic "dentistry", nor falsely reject it.
      const drAbe = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/dr.abe.dentistry/",
        businessName: "Cera Dentistry",
        website: "https://ceradentistryhouston.com",
        source: "anchor_href",
      });
      assert.equal(drAbe.status, "partially_verified");
      assert.equal(isChannelEvidenceAcceptable(drAbe), true);
      assert.match(drAbe.reason, /instagram_practitioner_handle_on_official_site/);

      // Midtown Dental Care Associates -> @mdca_dentists (exact 4-letter acronym)
      const mdca = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/mdca_dentists/",
        businessName: "Midtown Dental Care Associates",
        website: "https://www.midtowndentalcareassociates.com",
        source: "anchor_href",
      });
      assert.equal(mdca.status, "partially_verified");
      assert.equal(isChannelEvidenceAcceptable(mdca), true);

      // Unrelated generic dental account (NOT dr<name>, NOT brand match) must be REJECTED
      const unrelated = verifyInstagramForBusiness({
        instagram: "https://www.instagram.com/randomdentistrytips/",
        businessName: "Cera Dentistry",
        website: "https://ceradentistryhouston.com",
        source: "anchor_href",
      });
      assert.equal(unrelated.status, "conflicting");
      assert.equal(isChannelEvidenceAcceptable(unrelated), false);
    });
  });

  describe("4. Third-party dental booking platforms, CSS-in-JS CTAs, and embedded forms", () => {
    it("detects dental scheduling platforms (Modento, Jarvis, Weave, Oryx, FlexBook, Zocdoc, NexHealth, RecallMax, Subscribili, Curve)", () => {
      const html = `
        <html><head><meta name="viewport" content="width=device-width"></head>
        <body>
          <h1>Boerum Hill Dental Studio</h1>
          <a href="https://book.modento.io/c/12345/-booknow">Book Online</a>
          <a href="https://schedule.jarvisanalytics.com/frame?eoid=6007">Book an Appointment</a>
          <a href="https://book2.getweave.com/abc/request-appointment">Schedule</a>
          <a href="https://mychart.myoryx.com/online-schedule/index.html?realm=test">Patient Portal</a>
          <a href="https://flexbook.me/mydeardent/MDDnet">FlexBook</a>
          <a href="https://app.nexhealth.com/appt/demo">NexHealth</a>
          <a href="https://www.zocdoc.com/practice/demo-123">Zocdoc</a>
          <a href="https://usa2.recallmax.com/rsm/request/public/bookOnline">RecallMax</a>
          <a href="https://urbndental.subscribili.com/appointments?locid=1">Subscribili</a>
          <a href="https://broadway.curveconnex.com/login/">Patient Portal</a>
        </body></html>
      `;
      const snap = extractWebsiteSignalsFromHtml(html, "https://exampledental.com", 200);
      for (const expected of [
        "Modento",
        "Jarvis Analytics",
        "Weave",
        "Oryx Dental",
        "FlexBook",
        "NexHealth",
        "Zocdoc",
        "RecallMax",
        "Subscribili",
        "Curve Dental",
      ]) {
        assert.ok(snap.bookingTools.includes(expected), `Expected ${expected} in ${snap.bookingTools}`);
      }
    });

    it("strips inline <style> inside <a> so CSS-in-JS CTAs (Impress Chicago) are preserved and not flagged missing_primary_cta", async () => {
      const html = `
        <html><head><meta name="viewport" content="width=device-width"></head>
        <body>
          <img src="/hero.jpg"><img src="/smile.jpg">
          <a href="/us/universal-form">
            <style>.css-3ys151{display:inline;line-height:1.2;color:#fff;padding:12px}</style>
            Book your free appointment
          </a>
        </body></html>
      `;
      const snap = extractWebsiteSignalsFromHtml(html, "https://smile2impress.com/us", 200);
      assert.ok(
        snap.ctaLabels?.some((c) => /Book your free appointment/i.test(c)),
        `Expected CTA preserved, got ${JSON.stringify(snap.ctaLabels)}`,
      );

      const ev = buildEvidenceBundle(
        {
          id: "impress-chi",
          name: "Impress Chicago Wicker Park",
          category: "Orthodontist",
          niche: "Dentist",
          website: "https://smile2impress.com/us",
          email: "hello@smile2impress.com",
          phone: "+1 (628) 262-2473",
          reviews_count: 180,
          reviews_rating: 4.8,
        },
        { httpSnapshot: snap },
      );
      assert.equal(ev.facts.techBooking, true);
      const audit = await runCouncilAudit(ev, devProfile);
      assert.equal(audit.auditStatus, "no_opportunity");
    });

    it("detects embedded form iframes (JotForm/Typeform/HighLevel) and rejects mailto: links disguised as online booking", () => {
      const iframeHtml = `
        <html><head><meta name="viewport" content="width=device-width"></head>
        <body>
          <h1>Test Dental</h1>
          <iframe src="https://link.theideafarm.net/widget/form/abc123"></iframe>
        </body></html>
      `;
      const iframeSnap = extractWebsiteSignalsFromHtml(iframeHtml, "https://testdental.com", 200);
      assert.equal(iframeSnap.hasContactForm, true);

      const mailtoBookingHtml = `
        <html><head><meta name="viewport" content="width=device-width"></head>
        <body>
          <h1>Empire Dental NY PC</h1>
          <a href="mailto:info@empiredentalny.com">Book An Appointment</a>
          <a href="/contact/">Contact</a>
        </body></html>
      `;
      const mailtoSnap = extractWebsiteSignalsFromHtml(mailtoBookingHtml, "https://empiredentalny.com", 200);
      assert.ok(
        !mailtoSnap.ctaLabels?.some((c) => /book an appointment/i.test(c)),
        `mailto: booking button must not count as online booking CTA: ${JSON.stringify(mailtoSnap.ctaLabels)}`,
      );
    });
  });

  describe("5. Empty JS shells, missing contact forms on booked sites, and genuine opportunity recall", () => {
    it("classifies zero-DOM JS/Wix/Squarespace shells (0 imgs, 0 hero, 0 CTAs, 0 forms even with large htmlTextLength) as insufficient_evidence, never a 71-point scored opportunity", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "wix-shell-dentist",
          name: "Houston Skyline Dental",
          category: "Dentist",
          niche: "Dentist",
          website: "https://www.houstonskylinedental.net",
          email: "info@houstonskylinedental.net",
          phone: "+1 (713) 555-0199",
          reviews_count: 140,
          reviews_rating: 4.9,
          signals: { tech_stack: { cms: "Wix" } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 0,
            heroHeadline: null,
            subHeadlines: [],
            ctaLabels: [],
            hasContactForm: false,
            hasContactLink: false,
            bookingTools: [],
            cmsOrTech: ["Wix"],
            htmlTextLength: 347920,
            isJsShell: false,
          },
        },
      );
      assert.equal(ev.websiteAccess, "unverifiable");
      const audit = await runCouncilAudit(ev, devProfile);
      assert.equal(audit.auditStatus, "insufficient_evidence");
      assert.equal(audit.opportunityScore, null);
    });

    it("does NOT emit manual_lead_intake when the practice already has online booking (Tend Dental, Soul Dental, Beam Dental)", async () => {
      const ev = buildEvidenceBundle(
        {
          id: "tend-chelsea",
          name: "Tend Dental Chelsea",
          category: "Dentist",
          niche: "Dentist",
          website: "https://www.hellotend.com/site/studios/chelsea",
          email: "hello@hellotend.com",
          phone: "+1 (646) 503-6066",
          reviews_count: 420,
          reviews_rating: 4.8,
          signals: { tech_stack: { analytics: true } },
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 49,
            heroHeadline: "Tend Dental Chelsea",
            ctaLabels: ["Book Now", "Book Online"],
            hasContactForm: false,
            hasContactLink: false,
            bookingTools: [],
            htmlTextLength: 8500,
          },
        },
      );
      assert.equal(ev.facts.techBooking, true);
      const audit = await runCouncilAudit(ev, devProfile);
      assert.equal(audit.auditStatus, "no_opportunity");
      assert.ok(!audit.findings.some((f) => f.problemKey === "manual_lead_intake"));
    });

    it("does NOT falsely discard genuine opportunities due to neighborhood words like Museum District (Sparkle House Dental 5.0s load) and preserves real technical defects (Lauren Becker DDS)", async () => {
      const bm = classifyBusinessModel({
        name: "Sparkle House Dental",
        category: "Dentist",
        niche: "Dentist",
        heroHeadline: "Your Houston Dentist in the Museum District |",
      });
      assert.equal(bm.model, "appointment_service");

      const sparkleEv = buildEvidenceBundle(
        {
          id: "sparkle-house",
          name: "Sparkle House Dental",
          category: "Dentist",
          niche: "Dentist",
          website: "https://sparklehousedental.com",
          email: "info@sparklehousedental.com",
          phone: "+1 (713) 555-0188",
          load_time_ms: 4988,
          ssl_valid: true,
          reviews_count: 95,
          reviews_rating: 4.9,
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 18,
            heroHeadline: "Your Houston Dentist in the Museum District |",
            ctaLabels: ["Contact", "Request an Appointment"],
            hasContactForm: true,
            hasContactLink: true,
            bookingTools: ["Modento"],
            htmlTextLength: 6200,
          },
        },
      );
      const sparkleAudit = await runCouncilAudit(sparkleEv, devProfile);
      assert.equal(sparkleAudit.auditStatus, "scored");
      assert.deepEqual(
        sparkleAudit.findings.map((f) => f.problemKey),
        ["slow_website_load"],
      );

      // Lauren Becker DDS: genuine slow_website_load + missing_mobile_viewport + outdated_site_copyright
      // preserved, while false manual_booking_workflow is suppressed by Jarvis Analytics / Book an Appointment!
      const laurenEv = buildEvidenceBundle(
        {
          id: "lauren-becker",
          name: "Lauren Becker DDS",
          category: "Dentist",
          niche: "Dentist",
          website: "https://doctorlaurenbecker.com/Index.asp",
          email: "info@doctorlaurenbecker.com",
          phone: "+1 (929) 284-3944",
          load_time_ms: 5021,
          ssl_valid: true,
          reviews_count: 112,
          reviews_rating: 4.9,
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: false,
            copyrightYear: 2018,
            imageCount: 17,
            heroHeadline: "Dr. Lauren Becker",
            ctaLabels: ["Book an Appointment", "Contact"],
            hasContactForm: false,
            hasContactLink: true,
            bookingTools: ["Jarvis Analytics"],
            htmlTextLength: 3876,
          },
        },
      );
      const laurenAudit = await runCouncilAudit(laurenEv, devProfile);
      assert.equal(laurenAudit.auditStatus, "scored");
      const laurenKeys = laurenAudit.findings.map((f) => f.problemKey);
      assert.ok(laurenKeys.includes("slow_website_load"));
      assert.ok(laurenKeys.includes("missing_mobile_viewport"));
      assert.ok(laurenKeys.includes("outdated_site_copyright"));
      assert.ok(!laurenKeys.includes("manual_booking_workflow"));
      assert.ok(!laurenKeys.includes("missing_online_booking"));
    });

    it("keeps genuine phone-only practices (Park West Dental) as modest inferred opportunities (~36-42) rather than inflated 69-point observed scores", async () => {
      const parkWestEv = buildEvidenceBundle(
        {
          id: "park-west",
          name: "Park West Dental",
          category: "Dental clinic",
          niche: "Dentist",
          website: "http://www.34teeth.com",
          email: "ledja@34teeth.com",
          phone: "+1 (773) 348-3384",
          load_time_ms: 243,
          ssl_valid: true,
          reviews_count: 185,
          reviews_rating: 4.9,
        },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            hasMobileViewport: true,
            imageCount: 7,
            heroHeadline: "Park West Dental",
            ctaLabels: ["Contact Us", "Give us a Call 773 348 3384"],
            hasContactForm: false,
            hasContactLink: true,
            bookingTools: [],
            cmsOrTech: ["WordPress"],
            htmlTextLength: 4200,
          },
        },
      );
      const audit = await runCouncilAudit(parkWestEv, devProfile);
      assert.equal(audit.auditStatus, "scored");
      assert.ok(audit.opportunityScore != null && audit.opportunityScore >= 30 && audit.opportunityScore <= 45, `Expected modest inferred score 30-45, got ${audit.opportunityScore}`);
      assert.equal(audit.findings.every((f) => f.status === "inferred"), true);
    });
  });
});
