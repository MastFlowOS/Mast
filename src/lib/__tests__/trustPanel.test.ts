import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  resolveTrustPanelState,
  getFieldTrustEntry,
  formatVerificationLine,
  resolveDisqualificationDisplay,
  resolveArchiveDisplay,
  resolveScoreDisplay,
  normalizeVerificationConfidence,
  resolveContactVerificationBadge,
  formatCountryBadge,
  formatBusinessRatingSummary,
  resolveWebsiteReachabilityDisplay,
  resolveAddressStatusDisplay,
  formatLeadLocationLine,
} from "../trustPanel.js";
import type { LeadTrust, FieldTrustEntry } from "../api.js";

describe("Trust panel — resolveTrustPanelState", () => {
  it("shows loading while the query is in flight, regardless of stale data/error", () => {
    assert.equal(resolveTrustPanelState({ isLoading: true, isError: false, data: undefined }), "loading");
    assert.equal(resolveTrustPanelState({ isLoading: true, isError: true, data: undefined }), "loading");
  });

  it("shows a non-destructive error state on request failure", () => {
    assert.equal(resolveTrustPanelState({ isLoading: false, isError: true, data: undefined }), "error");
  });

  it("shows an honest empty state when there's no trust data, never a fabricated score", () => {
    assert.equal(resolveTrustPanelState({ isLoading: false, isError: false, data: undefined }), "empty");
    assert.equal(resolveTrustPanelState({ isLoading: false, isError: false, data: null }), "empty");
  });

  it("renders the panel once real data has arrived", () => {
    const data = { overallConfidence: 80, lastVerifiedAt: null, lastVerificationKind: null, fieldTrust: {}, contacts: { emails: [], phones: [], linkedin: null }, businessHealth: null, isDisqualified: false, disqualifyReason: null } satisfies LeadTrust;
    assert.equal(resolveTrustPanelState({ isLoading: false, isError: false, data }), "data");
  });
});

describe("Trust panel — getFieldTrustEntry", () => {
  const entry: FieldTrustEntry = { value: "hello@example.com", source: "Google Business", method: "google_business", confidence: 95, verifiedAt: "2026-01-01T00:00:00.000Z" };

  it("returns the entry for a field that has provenance", () => {
    assert.deepEqual(getFieldTrustEntry({ email: entry }, "email"), entry);
  });

  it("returns undefined (not a fabricated value) for a field with no provenance", () => {
    assert.equal(getFieldTrustEntry({ email: entry }, "instagram"), undefined);
  });

  it("handles missing/null fieldTrust maps without throwing", () => {
    assert.equal(getFieldTrustEntry(undefined, "email"), undefined);
    assert.equal(getFieldTrustEntry(null, "email"), undefined);
  });
});

describe("Trust panel — formatVerificationLine", () => {
  it("returns null when there's nothing to show, rather than guessing", () => {
    assert.equal(formatVerificationLine(null, null), null);
    assert.equal(formatVerificationLine(undefined, undefined), null);
  });

  it("formats date + kind when both are present", () => {
    const line = formatVerificationLine("2026-03-15T00:00:00.000Z", "website_crawl");
    assert.match(line!, /2026/);
    assert.match(line!, /website_crawl/);
  });

  it("falls back to 'Unknown date' when only the kind is present", () => {
    const line = formatVerificationLine(null, "website_crawl");
    assert.equal(line, "Unknown date · website_crawl");
  });

  it("shows just the date when only the date is present", () => {
    const line = formatVerificationLine("2026-03-15T00:00:00.000Z", null);
    assert.doesNotMatch(line!, /·/);
  });
});

describe("Trust panel — resolveDisqualificationDisplay", () => {
  it("renders the exact stored reason for a disqualified business", () => {
    const display = resolveDisqualificationDisplay({ isDisqualified: true, disqualifyReason: "Chain business" });
    assert.deepEqual(display, { label: "Disqualified", reason: "Chain business" });
  });

  it("falls back to an honest 'Reason unavailable' label when no reason is stored, never fabricating one", () => {
    assert.deepEqual(resolveDisqualificationDisplay({ isDisqualified: true, disqualifyReason: null }), { label: "Disqualified", reason: "Reason unavailable" });
    assert.deepEqual(resolveDisqualificationDisplay({ isDisqualified: true, disqualifyReason: "" }), { label: "Disqualified", reason: "Reason unavailable" });
    assert.deepEqual(resolveDisqualificationDisplay({ isDisqualified: true, disqualifyReason: "   " }), { label: "Disqualified", reason: "Reason unavailable" });
  });

  it("shows nothing for a non-disqualified business — no scary warning in the normal case", () => {
    assert.equal(resolveDisqualificationDisplay({ isDisqualified: false, disqualifyReason: null }), null);
    assert.equal(resolveDisqualificationDisplay({ isDisqualified: false, disqualifyReason: "Chain business" }), null);
  });

  it("handles missing/null trust data without throwing", () => {
    assert.equal(resolveDisqualificationDisplay(undefined), null);
    assert.equal(resolveDisqualificationDisplay(null), null);
  });
});

describe("Trust panel — resolveScoreDisplay", () => {
  it("uses the genuine stored score and derives honest levels", () => {
    const high = resolveScoreDisplay(92);
    assert.equal(high.isScored, true);
    assert.equal(high.score, 92);
    assert.equal(high.level, "High Opportunity");
    assert.equal(high.label, "92");

    const medium = resolveScoreDisplay(65.4);
    assert.equal(medium.isScored, true);
    assert.equal(medium.score, 65);
    assert.equal(medium.level, "Medium Opportunity");
    assert.equal(medium.label, "65");

    const low = resolveScoreDisplay(40);
    assert.equal(low.isScored, true);
    assert.equal(low.score, 40);
    assert.equal(low.level, "Opportunity");
    assert.equal(low.label, "40");
  });

  it("displays an honest unscored state when no real score exists, never inventing numbers from priority", () => {
    const nullScore = resolveScoreDisplay(null);
    assert.equal(nullScore.isScored, false);
    assert.equal(nullScore.score, null);
    assert.equal(nullScore.level, "Unscored");
    assert.equal(nullScore.label, "—");

    const undefinedScore = resolveScoreDisplay(undefined);
    assert.equal(undefinedScore.isScored, false);
    assert.equal(undefinedScore.score, null);
    assert.equal(undefinedScore.level, "Unscored");
    assert.equal(undefinedScore.label, "—");
  });
});

describe("Trust panel — resolveContactVerificationBadge (Phase 4.2 dual-scale & explicit status)", () => {
  it("normalizes both backend 0–100 and legacy 0–1 confidence scales explicitly", () => {
    assert.equal(normalizeVerificationConfidence(35), 35);
    assert.equal(normalizeVerificationConfidence(95), 95);
    assert.equal(normalizeVerificationConfidence(0.95), 95);
    assert.equal(normalizeVerificationConfidence(0.3), 30);
    assert.equal(normalizeVerificationConfidence(0.7), 70);
    assert.equal(normalizeVerificationConfidence(null), null);
    assert.equal(normalizeVerificationConfidence(undefined), null);
  });

  it("treats explicit persisted backend statuses as authoritative across all backend confidence values", () => {
    const ts = "2026-12-26T00:00:00.000Z";

    // confidence 35, status unverified -> Unverified (NEVER Verified!)
    const unv35 = resolveContactVerificationBadge("events@venue.com", {
      status: "unverified",
      confidence: 35,
      reason: "venue_operator_role_without_tenant_brand:events",
      verifiedAt: ts,
    });
    assert.equal(unv35.status, "unverified");
    assert.equal(unv35.label, "Unverified");

    // confidence 45, status unverified (owned_domain_unreachable) -> Unverified
    const unv45 = resolveContactVerificationBadge("https://deadsite.com", {
      status: "unverified",
      confidence: 45,
      reason: "owned_domain_unreachable",
      verifiedAt: ts,
    });
    assert.equal(unv45.status, "unverified");
    assert.equal(unv45.label, "Unverified");

    // confidence 50, status conflicting -> Conflicting (NEVER Verified!)
    const conf50 = resolveContactVerificationBadge("+1 555-0100", {
      status: "conflicting",
      confidence: 50,
      reason: "maps_vs_website_phone_conflict",
      verifiedAt: ts,
    });
    assert.equal(conf50.status, "conflicting");
    assert.equal(conf50.label, "Conflicting");

    // confidence 75, status partially_verified -> Partially Verified (NEVER Verified!)
    const partial75 = resolveContactVerificationBadge("hello@brand.com", {
      status: "partially_verified",
      confidence: 75,
      reason: "owned_custom_domain",
      verifiedAt: ts,
    });
    assert.equal(partial75.status, "partially_verified");
    assert.equal(partial75.label, "Partially Verified");

    // confidence 95, status verified -> Verified
    const ver95 = resolveContactVerificationBadge("hello@brand.com", {
      status: "verified",
      confidence: 95,
      reason: "email_domain_matches_owned_website",
      verifiedAt: ts,
    });
    assert.equal(ver95.status, "verified");
    assert.equal(ver95.label, "Verified");

    // High confidence MUST NEVER override an explicit negative status (invalid / unverified / conflicting)
    assert.equal(
      resolveContactVerificationBadge("bad@example.com", { status: "invalid", confidence: 99, verifiedAt: ts }).status,
      "invalid",
    );
    assert.equal(
      resolveContactVerificationBadge("bad@example.com", { status: "unverified", confidence: 95, verifiedAt: ts }).status,
      "unverified",
    );
    assert.equal(
      resolveContactVerificationBadge("https://dead.com", { status: "verified", confidence: 95, verifiedAt: ts }, { websiteReachable: false }).status,
      "unverified",
    );
  });

  it("handles missing status safely for both legacy 0–1 floats and 0–100 integers", () => {
    const ts = "2026-03-01T00:00:00.000Z";
    assert.equal(
      resolveContactVerificationBadge("hello@example.com", null).status,
      "available",
    );
    // Legacy 0–1 floats without status
    assert.equal(
      resolveContactVerificationBadge("hello@example.com", { confidence: 0.95, verifiedAt: ts }).status,
      "verified",
    );
    assert.equal(
      resolveContactVerificationBadge("hello@example.com", { confidence: 0.3, verifiedAt: ts }).status,
      "available",
    );
    // Backend 0–100 without status: 50 is NOT >= 70 -> Available; 90 + verifiedAt -> Verified
    assert.equal(
      resolveContactVerificationBadge("hello@example.com", { confidence: 50, verifiedAt: ts }).status,
      "available",
    );
    assert.equal(
      resolveContactVerificationBadge("hello@example.com", { confidence: 90, verifiedAt: ts }).status,
      "verified",
    );
    // Missing verifiedAt never promotes to Verified
    assert.equal(
      resolveContactVerificationBadge("hello@example.com", { confidence: 95, verifiedAt: null }).status,
      "available",
    );
  });

  it("marks empty or absent contacts as Missing", () => {
    assert.deepEqual(resolveContactVerificationBadge(null), { label: "Missing", status: "missing" });
    assert.deepEqual(resolveContactVerificationBadge(undefined), { label: "Missing", status: "missing" });
    assert.deepEqual(resolveContactVerificationBadge(""), { label: "Missing", status: "missing" });
    assert.deepEqual(resolveContactVerificationBadge("   "), { label: "Missing", status: "missing" });
  });
});

describe("Trust panel — truthful country, rating, reachability, address, and archive helpers", () => {
  it("maps valid ISO country codes to accurate flags and omits flags when unknown (never defaults to US)", () => {
    assert.equal(formatCountryBadge("US")?.flag, "🇺🇸");
    assert.equal(formatCountryBadge("GB")?.flag, "🇬🇧");
    assert.equal(formatCountryBadge("CA")?.flag, "🇨🇦");
    assert.equal(formatCountryBadge(null), null);
    assert.equal(formatCountryBadge(""), null);
    assert.equal(formatCountryBadge("ZZ"), null);

    const unknownLoc = formatLeadLocationLine({ city: null, countryCode: null, address: "123 High St", location: "123 High St" });
    assert.equal(unknownLoc.country, null);
    assert.equal(unknownLoc.text, "123 High St");
  });

  it("formats only valid positive ratings and review counts (returns null when missing/0)", () => {
    assert.deepEqual(formatBusinessRatingSummary(4.8, 564), { ratingText: "4.8", reviewsText: "564 reviews" });
    assert.equal(formatBusinessRatingSummary(null, null), null);
    assert.equal(formatBusinessRatingSummary(0, 0), null);
    assert.equal(formatBusinessRatingSummary(6, -1), null);
  });

  it("surfaces unreachable websites, conflicting addresses, and archive/disqualification state honestly", () => {
    assert.equal(resolveWebsiteReachabilityDisplay("https://dead.com", false).status, "unreachable");
    assert.equal(resolveWebsiteReachabilityDisplay("https://ok.com", true).status, "reachable");
    assert.equal(resolveWebsiteReachabilityDisplay("https://unknown.com", null).status, "unknown");
    assert.equal(resolveAddressStatusDisplay("conflicting")?.isWarning, true);
    assert.equal(resolveAddressStatusDisplay("verified")?.isWarning, false);
    assert.equal(
      resolveDisqualificationDisplay(null, { isDisqualified: true, disqualifyReason: "permanently_closed" })?.reason,
      "permanently_closed",
    );
    assert.equal(
      resolveArchiveDisplay({ archivedAt: "2026-12-26T00:00:00Z", archivedReason: "low_confidence" })?.label,
      "Archived",
    );
  });
});
