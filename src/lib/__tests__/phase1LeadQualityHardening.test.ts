import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isValidEmail,
  isValidPhone,
  isValidPhoneForCountry,
  isValidInstagram,
  normalizePhone,
  sanitizeLeadContacts,
} from "../leadValidation.js";
import { normalizeInstagram, resolveInstagramToPersist } from "../instagram.js";
import {
  evaluateLeadQuality,
  resolveReviewCountProvenance,
} from "../leadQualityPolicy.js";
import { buildContactUpdate } from "../../scraperBridge/contactMerge.js";
import { toLeadRow } from "../../scraperBridge/deliverLead.js";
import { channelsSatisfied } from "../channelFilter.js";

const here = path.dirname(fileURLToPath(import.meta.url));

test("rejects production garbage/invalid emails while preserving legitimate business & provider emails", () => {
  // Production failures from job cdbbe8cb
  assert.equal(isValidEmail("for@clone.removeattribute"), false);
  assert.equal(isValidEmail("start@kaffe.come"), false);
  assert.equal(isValidEmail("johnconner@sky.net"), false);
  assert.equal(isValidEmail("hi@mystore.com"), false);
  assert.equal(isValidEmail("vendors@template.gift"), false);
  assert.equal(isValidEmail("support@allsetnow.com"), false);

  // Legitimate generic business & common provider emails must pass
  assert.equal(isValidEmail("info@cavocoffee.com"), true);
  assert.equal(isValidEmail("hello@loopcoffeechicago.com"), true);
  assert.equal(isValidEmail("contact@roastery.co.uk"), true);
  assert.equal(isValidEmail("owner@gmail.com"), true);
  assert.equal(isValidEmail("cafe.owner@yahoo.com"), true);
  assert.equal(isValidEmail("bonjour@cafe-paris.fr"), true);
});

test("rejects production placeholder/malformed phones while preserving valid international & US numbers", () => {
  // Production failures from job cdbbe8cb
  assert.equal(isValidPhoneForCountry("+1 (212) 555-1234", "US"), false);
  assert.equal(isValidPhone("202610180"), false);
  assert.equal(isValidPhone("202610140"), false);
  assert.equal(isValidPhoneForCountry("202610180", "US"), false);
  assert.equal(isValidPhoneForCountry("2718594", "US"), false);
  assert.equal(isValidPhone("+902913104000463"), false);

  // Valid US & international numbers must pass
  assert.equal(isValidPhoneForCountry("+1 (312) 783-8373", "US"), true);
  assert.equal(isValidPhone("+44 20 7946 0958"), true);
  assert.equal(isValidPhone("+20 100 123 4567"), true);
  assert.equal(isValidPhone("+90 212 244 8800"), true);
  assert.equal(isValidPhone("+33 1 42 68 55 00"), true);

  assert.equal(normalizePhone("3127838373", "US"), "+1 (312) 783-8373");
  assert.equal(normalizePhone("+44 20 7946 0958"), "+442079460958");
});

test("rejects invalid Instagram non-profile paths and domain-as-handle URLs while normalizing valid profiles", () => {
  // Production failures from job cdbbe8cb
  assert.equal(isValidInstagram("https://www.instagram.com/pages/"), false);
  assert.equal(isValidInstagram("https://www.instagram.com/loopcoffeechicago.com/"), false);
  assert.equal(isValidInstagram("https://www.instagram.com/explore/"), false);
  assert.equal(isValidInstagram("https://www.instagram.com/accounts/login/"), false);

  // Valid profile normalization
  const norm = normalizeInstagram("https://instagram.com/recessgrove");
  assert.equal(norm?.profileUrl, "https://www.instagram.com/recessgrove/");
  assert.equal(isValidInstagram("@recessgrove"), true);
});

test("review-count provenance and strict fail-closed gating handle known, zero, and unknown counts", () => {
  assert.deepEqual(resolveReviewCountProvenance({ reviews: 25 }), { status: "known", count: 25 });
  assert.deepEqual(resolveReviewCountProvenance({ reviews: 0, reviewCountStatus: "confirmed_zero" }), {
    status: "confirmed_zero",
    count: 0,
  });
  assert.deepEqual(resolveReviewCountProvenance({ reviews: 0 }), { status: "unknown", count: null });
  assert.deepEqual(resolveReviewCountProvenance({ reviews: null }), { status: "unknown", count: null });

  // Strict discovery mode
  assert.equal(evaluateLeadQuality({ rating: 4.5, reviews: 20 }, undefined, { strictReviews: true }).reject, false);
  assert.equal(evaluateLeadQuality({ rating: 4.5, reviews: 19 }, undefined, { strictReviews: true }).reject, true);
  assert.equal(
    evaluateLeadQuality({ rating: 4.5, reviews: 0, reviewCountStatus: "confirmed_zero" }, undefined, {
      strictReviews: true,
    }).reject,
    true,
  );
  // Legacy 0 or missing/unknown reviews fail closed under strictReviews
  assert.equal(evaluateLeadQuality({ rating: 4.5, reviews: 0 }, undefined, { strictReviews: true }).reject, true);
  assert.equal(evaluateLeadQuality({ rating: 4.5, reviews: null }, undefined, { strictReviews: true }).reject, true);
});

test("existing lead protection: invalid new data cannot overwrite valid stored data, and valid data repairs invalid stored data", () => {
  // Valid stored contacts protected from invalid incoming values
  const protectedUpdate = buildContactUpdate(
    {
      email: "hello@realcafe.com",
      phone: "+1 (312) 783-8373",
      instagram: "https://www.instagram.com/realcafe/",
      website: "https://realcafe.com",
    },
    {
      email: "for@clone.removeattribute",
      phone: "+1 (212) 555-1234",
      instagram: "https://www.instagram.com/pages/",
      website: "not-a-url",
    },
    { countryCode: "US" },
  );
  assert.deepEqual(protectedUpdate, {});

  // Invalid stored contacts repaired by valid incoming extraction
  const repairedUpdate = buildContactUpdate(
    {
      email: "start@kaffe.come",
      phone: "202610180",
      instagram: "https://www.instagram.com/loopcoffeechicago.com/",
      website: "https://kaffe.com",
    },
    {
      email: "hello@kaffe.com",
      phone: "+1 (312) 783-8373",
      instagram: "https://www.instagram.com/kaffechicago/",
      website: "https://kaffe.com",
    },
    { countryCode: "US" },
  );
  assert.equal(repairedUpdate.email, "hello@kaffe.com");
  assert.equal(repairedUpdate.phone, "+1 (312) 783-8373");
  assert.equal(repairedUpdate.instagram, "https://www.instagram.com/kaffechicago/");

  assert.equal(
    resolveInstagramToPersist("https://www.instagram.com/realcafe/", "https://www.instagram.com/pages/"),
    null,
  );
});

test("sanitizeLeadContacts strips invalid channels so channelsSatisfied fails closed", () => {
  const candidate = {
    email: "for@clone.removeattribute",
    phone: "202610180",
    instagram: "https://www.instagram.com/pages/",
    website: "https://validcafe.com",
  };
  const dropped = sanitizeLeadContacts(candidate, "US");
  assert.deepEqual(dropped.sort(), ["email", "instagram", "phone"]);
  assert.equal(channelsSatisfied(candidate, ["email", "phone", "instagram", "website"]), false);
  assert.equal(channelsSatisfied(candidate, ["website"]), true);
});

test("toLeadRow strips invalid legacy contacts (including US 555-1234) while preserving valid & credit fields", () => {
  const dirtyRow = toLeadRow(
    {
      id: "biz-1",
      name: "Legacy Cafe",
      niche: "Coffee Shop",
      address: "123 Main St, NY",
      website: "https://legacycafe.com",
      email: "for@clone.removeattribute",
      phone: "+1 (212) 555-1234",
      instagram: "https://www.instagram.com/pages/",
      country_code: "US",
    },
    {
      userId: "user-1",
      professionSlug: "programming_tech",
      discoveryMode: "instant_pool",
      scrapeJobId: "job-1",
      dailyLimit: 100,
      monthlyLimit: 300,
    },
  );
  assert.equal(dirtyRow.email, null);
  assert.equal(dirtyRow.phone, null);
  assert.equal(dirtyRow.instagram_handle, null);
  assert.equal(dirtyRow.website, "https://legacycafe.com");
  assert.equal(dirtyRow.credit_charged, true);
  assert.equal(dirtyRow.business_id, "biz-1");

  const validUkRow = toLeadRow(
    {
      id: "biz-2",
      name: "London Roasters",
      niche: "Coffee Shop",
      address: "10 Downing St, London",
      website: "https://londonroasters.co.uk",
      email: "hello@londonroasters.co.uk",
      phone: "+44 20 7946 0958",
      instagram: "https://instagram.com/londonroasters",
      country_code: "GB",
    },
    {
      userId: "user-1",
      professionSlug: "programming_tech",
      discoveryMode: "live",
      scrapeJobId: "job-2",
      dailyLimit: 100,
      monthlyLimit: 300,
    },
  );
  assert.equal(validUkRow.email, "hello@londonroasters.co.uk");
  assert.equal(validUkRow.phone, "+44 20 7946 0958");
  assert.equal(validUkRow.instagram_handle, "https://www.instagram.com/londonroasters/");
});

test("channelsSatisfied enforces countryCode for US phones in Instant Pool and discovery", () => {
  assert.equal(
    channelsSatisfied(
      {
        email: "hello@cafe.com",
        phone: "+1 (212) 555-1234",
        instagram: "https://www.instagram.com/validcafe/",
        website: "https://validcafe.com",
        country_code: "US",
      },
      ["email", "phone", "instagram", "website"],
    ),
    false,
  );
  assert.equal(
    channelsSatisfied(
      {
        email: "hello@cafe.com",
        phone: "+1 (312) 783-8373",
        instagram: "https://www.instagram.com/validcafe/",
        website: "https://validcafe.com",
        country_code: "US",
      },
      ["email", "phone", "instagram", "website"],
    ),
    true,
  );
});

test("discoverJob, poolExpandJob, and poolLookup wire countryCode and strictReviews quality gates", () => {
  const discoverSrc = readFileSync(path.join(here, "../../jobs/discoverJob.ts"), "utf8");
  const poolExpandSrc = readFileSync(path.join(here, "../../jobs/poolExpandJob.ts"), "utf8");
  const poolLookupSrc = readFileSync(path.join(here, "../poolLookup.ts"), "utf8");

  assert.match(discoverSrc, /sanitizeLeadContacts\(lead,\s*effectiveCountry\)/);
  assert.match(discoverSrc, /evaluateLeadQuality\([^)]*strictReviews:\s*true/);
  assert.match(poolExpandSrc, /sanitizeLeadContacts\(lead,\s*effectiveCountry\)/);
  assert.match(poolExpandSrc, /evaluateLeadQuality\([^)]*strictReviews:\s*true/);
  assert.match(poolLookupSrc, /country_code/);
  assert.match(poolLookupSrc, /strictReviews:\s*true/);
});
