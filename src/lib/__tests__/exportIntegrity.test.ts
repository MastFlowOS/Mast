/**
 * MAST — Phase 4.3: Export Integrity & Data Safety Behavioral Test Suite
 *
 * Covers all 16 core requirements:
 *  1. Full CSV schema and authoritative field values.
 *  2. Persisted provenance statuses are never upgraded syntactically.
 *  3. Missing provenance stays unknown/blank.
 *  4. Multi-location branches preserve Place ID, address, and branch contacts.
 *  5. Null rating/review values remain blank.
 *  6. Archived/disqualified/dead exclusion by default.
 *  7. Explicit historical inclusion exports state flags & reasons.
 *  8. RFC 4180 escaping and spreadsheet formula-injection protection.
 *  9. E.164 international phone numbers remain completely unchanged.
 * 10. Real XLSX ZIP-based OOXML structural validity, CRC-32, cell types, text preservation, and no formulas.
 * 11. Empty filters cannot leak all records.
 * 12. Pipeline stages map correctly (FLOW_STAGES / normalizeLeadStatus, discovered/called, no proposal->closed).
 * 13. Region filters use structured city/region/country fields, never raw street addresses.
 * 14. Pagination exports > 1,000 records (e.g. 2,350 across 5 cursor pages) with no gaps or duplicates + safety cap reporting.
 * 15. Selected CRM export includes only selected IDs (never all CRM rows when empty).
 * 16. Failed pagination throws cleanly without producing partial data disguised as complete.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Lead, LeadsResponse } from "../api";
import {
  EXPORT_COLUMNS,
  collectAllLeadsForExport,
  extractStructuredRegionOptions,
  filterLeadsForExport,
  formatIsoTimestamp,
  isLegitimatePhoneNumber,
  leadsToCSV,
  leadsToXLSX,
  parseRfc4180Csv,
  resolveSelectedLeadsForExport,
  sanitizeSpreadsheetText,
  validateExportFilter,
} from "../leadExport";
import { computeCrc32 } from "../xlsxWriter";

function makeLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: 1,
    businessId: "biz-1",
    placeId: "ChIJAustinCoffeeBranch1",
    businessName: "Houndstooth Coffee",
    category: "Coffee shop",
    secondaryCategories: ["Coffee shop", "Cafe", "Espresso bar"],
    niche: "Coffee Shop",
    address: "4200 N Lamar Blvd #120, Austin, TX 78756",
    location: "4200 N Lamar Blvd #120, Austin, TX 78756",
    city: "Austin",
    region: "Texas",
    countryCode: "US",
    rating: 4.7,
    reviewsCount: 642,
    isDisqualified: false,
    disqualifyReason: null,
    archivedAt: null,
    archivedReason: null,
    website: "https://houndstoothcoffee.com",
    email: "hello@houndstoothcoffee.com",
    phone: "+15125319417",
    instagramHandle: "https://www.instagram.com/houndstoothcoffee/",
    instagram: "https://www.instagram.com/houndstoothcoffee/",
    websiteReachable: true,
    addressStatus: "verified",
    contactProvenance: {
      website: { status: "verified", confidence: 96, reason: "owned_domain_reachable", verifiedAt: "2026-12-20T12:00:00Z" },
      email: { status: "verified", confidence: 94, reason: "owned_domain_match", verifiedAt: "2026-12-20T12:00:00Z" },
      phone: { status: "partially_verified", confidence: 75, reason: "maps_only_branch_phone", verifiedAt: "2026-12-20T12:00:00Z" },
      instagram: { status: "verified", confidence: 91, reason: "website_backlink", verifiedAt: "2026-12-20T12:00:00Z" },
      address: { status: "verified", confidence: 95, reason: "maps_website_match", verifiedAt: "2026-12-20T12:00:00Z" },
    },
    status: "replied",
    opportunityScore: 82,
    opportunityAuditStatus: "scored",
    opportunityScoreSource: "council_v1",
    opportunityReason: "No online wholesale order form.",
    recommendedServices: ["Website Development", "SEO"],
    followUpAt: "2026-12-28T15:30:00Z",
    lastContactedAt: "2026-12-25T10:15:00Z",
    assignedTo: "user-uuid-1",
    estimatedValue: 2500,
    priority: "high",
    tags: "specialty, multi-location",
    notes: "Spoke with GM",
    createdAt: "2026-12-20T08:00:00Z",
    updatedAt: "2026-12-25T10:15:00Z",
    ...overrides,
  };
}

/** Minimal independent PKZIP reader (method 0) for verifying generated .xlsx binaries. */
function readZipEntries(bytes: Uint8Array): Map<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder("utf-8");

  // Locate EOCD signature 0x06054b50 from end
  let eocdPos = -1;
  for (let i = bytes.length - 22; i >= 0; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  assert.ok(eocdPos >= 0, "EOCD record signature 0x06054b50 must exist in ZIP archive");

  const totalEntries = view.getUint16(eocdPos + 10, true);
  const centralOffset = view.getUint32(eocdPos + 16, true);
  assert.ok(totalEntries >= 6, `Expected >= 6 OOXML ZIP entries, got ${totalEntries}`);

  const entries = new Map<string, string>();
  let cdCursor = centralOffset;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    assert.equal(view.getUint32(cdCursor, true), 0x02014b50, "Central directory signature mismatch");
    const method = view.getUint16(cdCursor + 10, true);
    assert.equal(method, 0, "Expected STORED (0) compression method");
    const expectedCrc = view.getUint32(cdCursor + 16, true);
    const size = view.getUint32(cdCursor + 24, true);
    const nameLen = view.getUint16(cdCursor + 28, true);
    const extraLen = view.getUint16(cdCursor + 30, true);
    const commentLen = view.getUint16(cdCursor + 32, true);
    const localHeaderOffset = view.getUint32(cdCursor + 42, true);

    const name = decoder.decode(bytes.subarray(cdCursor + 46, cdCursor + 46 + nameLen));
    cdCursor += 46 + nameLen + extraLen + commentLen;

    // Verify local file header + CRC32
    assert.equal(view.getUint32(localHeaderOffset, true), 0x04034b50, "Local header signature mismatch");
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const payload = bytes.subarray(dataStart, dataStart + size);
    assert.equal(computeCrc32(payload), expectedCrc, `CRC-32 mismatch for ${name}`);

    entries.set(name, decoder.decode(payload));
  }

  return entries;
}

describe("Phase 4.3 — Export Integrity & Data Safety", () => {
  it("1. exports full authoritative CSV schema with deterministic ISO dates and hydrated business + CRM values", () => {
    const lead = makeLead();
    const csv = leadsToCSV([lead]);
    const parsed = parseRfc4180Csv(csv);
    assert.equal(parsed.length, 2);

    const headers = parsed[0];
    const row = parsed[1];
    assert.deepEqual(headers, [...EXPORT_COLUMNS]);

    const get = (name: string) => row[headers.indexOf(name)];

    // Business identity
    assert.equal(get("Business Name"), "Houndstooth Coffee");
    assert.equal(get("Primary Category"), "Coffee shop");
    assert.equal(get("Secondary Categories"), "Cafe; Espresso bar");
    assert.equal(get("Niche"), "Coffee Shop");
    assert.equal(get("Google Maps Place ID"), "ChIJAustinCoffeeBranch1");

    // Location
    assert.equal(get("Full Address"), "4200 N Lamar Blvd #120, Austin, TX 78756");
    assert.equal(get("City"), "Austin");
    assert.equal(get("Region"), "Texas");
    assert.equal(get("Country Code"), "US");

    // Business quality
    assert.equal(get("Rating"), "4.7");
    assert.equal(get("Review Count"), "642");
    assert.equal(get("Disqualified"), "false");
    assert.equal(get("Disqualification Reason"), "");
    assert.equal(get("Archived"), "false");
    assert.equal(get("Archived At"), "");
    assert.equal(get("Archive Reason"), "");

    // Contacts & persisted provenance
    assert.equal(get("Website"), "https://houndstoothcoffee.com");
    assert.equal(get("Email"), "hello@houndstoothcoffee.com");
    assert.equal(get("Phone"), "+15125319417");
    assert.equal(get("Instagram"), "https://www.instagram.com/houndstoothcoffee/");
    assert.equal(get("Website Status"), "verified");
    assert.equal(get("Website Confidence"), "96");
    assert.equal(get("Website Reason"), "owned_domain_reachable");
    assert.equal(get("Website Verified At"), "2026-12-20T12:00:00.000Z");
    assert.equal(get("Website Reachable"), "true");
    assert.equal(get("Phone Status"), "partially_verified");
    assert.equal(get("Phone Confidence"), "75");
    assert.equal(get("Address Status"), "verified");

    // CRM & deterministic ISO timestamps
    assert.equal(get("Lead Status"), "replied");
    assert.equal(get("Pipeline Stage"), "Replied");
    assert.equal(get("Opportunity Score"), "82");
    assert.equal(get("Opportunity Audit Status"), "scored");
    assert.equal(get("Opportunity Reason"), "No online wholesale order form.");
    assert.equal(get("Follow-up Date"), "2026-12-28T15:30:00.000Z");
    assert.equal(get("Last Contacted"), "2026-12-25T10:15:00.000Z");
    assert.equal(get("Assigned To"), "user-uuid-1");
    assert.equal(get("Estimated Value"), "2500");
    assert.equal(get("Created At"), "2026-12-20T08:00:00.000Z");
    assert.equal(get("Updated At"), "2026-12-25T10:15:00.000Z");
    assert.equal(get("Notes"), "Spoke with GM");
    assert.equal(get("Tags"), "specialty, multi-location");
  });

  it("2 & 3. preserves persisted provenance statuses verbatim, never upgrades via syntax, preserves contact values even when invalid, and leaves missing provenance blank", () => {
    const lead = makeLead({
      website: "https://perfectdomain.com",
      email: "info@perfectdomain.com", // matches domain syntactically, MUST NOT upgrade persisted unverified!
      phone: "+14155550199", // valid syntax, MUST NOT upgrade persisted conflicting!
      instagramHandle: "https://www.instagram.com/perfectdomain/",
      instagram: "https://www.instagram.com/perfectdomain/",
      websiteReachable: false,
      addressStatus: "conflicting",
      contactProvenance: {
        website: { status: "verified", confidence: 90, reason: "stale_verified", verifiedAt: "2026-12-01T00:00:00Z" },
        email: { status: "unverified", confidence: 35, reason: "no_mx_match", verifiedAt: "2026-12-01T00:00:00Z" },
        phone: { status: "conflicting", confidence: 50, reason: "maps_vs_website_mismatch", verifiedAt: "2026-12-01T00:00:00Z" },
        instagram: { status: "invalid", confidence: 0, reason: "third_party_directory_ig", verifiedAt: "2026-12-01T00:00:00Z" },
        address: { status: "conflicting", confidence: 40, reason: "zip_mismatch", verifiedAt: "2026-12-01T00:00:00Z" },
      },
    });

    const missingProvLead = makeLead({
      id: 2,
      website: "https://noprov.com",
      email: "hello@noprov.com",
      phone: "+14155550100",
      instagramHandle: "@noprov",
      instagram: "@noprov",
      websiteReachable: null,
      addressStatus: null,
      contactProvenance: null,
    });

    const parsed = parseRfc4180Csv(leadsToCSV([lead, missingProvLead]));
    const headers = parsed[0];
    const r1 = parsed[1];
    const r2 = parsed[2];
    const get = (row: string[], name: string) => row[headers.indexOf(name)];

    // Unreachable website downgraded from stale verified -> unverified (never upgraded)
    assert.equal(get(r1, "Website"), "https://perfectdomain.com");
    assert.equal(get(r1, "Website Status"), "unverified");
    assert.equal(get(r1, "Website Reachable"), "false");

    // Persisted negative/partial statuses preserved verbatim AND contact values NOT discarded
    assert.equal(get(r1, "Email"), "info@perfectdomain.com");
    assert.equal(get(r1, "Email Status"), "unverified");
    assert.equal(get(r1, "Phone"), "+14155550199");
    assert.equal(get(r1, "Phone Status"), "conflicting");
    assert.equal(get(r1, "Instagram"), "https://www.instagram.com/perfectdomain/");
    assert.equal(get(r1, "Instagram Status"), "invalid");
    assert.equal(get(r1, "Address Status"), "conflicting");

    // Missing provenance stays strictly blank/unknown (never syntactically promoted to verified/matched)
    assert.equal(get(r2, "Website Status"), "");
    assert.equal(get(r2, "Email Status"), "");
    assert.equal(get(r2, "Phone Status"), "");
    assert.equal(get(r2, "Instagram Status"), "");
    assert.equal(get(r2, "Address Status"), "");
  });

  it("4 & 5. multi-location branches preserve distinct Place ID, address, and branch phone, while null rating/reviews remain blank", () => {
    const branchA = makeLead({
      id: 10,
      businessId: "biz-branch-a",
      placeId: "ChIJBranchNorth111",
      businessName: "Fox in the Snow Cafe",
      address: "1031 N 4th St, Columbus, OH 43201",
      city: "Columbus",
      phone: "+16143725677",
      email: "hello@foxinthesnow.com",
      rating: null,
      reviewsCount: null,
    });
    const branchB = makeLead({
      id: 11,
      businessId: "biz-branch-b",
      placeId: "ChIJBranchSouth222",
      businessName: "Fox in the Snow Cafe",
      address: "210 Thurman Ave, Columbus, OH 43206",
      city: "Columbus",
      phone: "+16143729999",
      email: "hello@foxinthesnow.com",
      rating: 4.8,
      reviewsCount: 1520,
    });

    const parsed = parseRfc4180Csv(leadsToCSV([branchA, branchB]));
    const headers = parsed[0];
    const get = (row: string[], name: string) => row[headers.indexOf(name)];

    assert.equal(get(parsed[1], "Google Maps Place ID"), "ChIJBranchNorth111");
    assert.equal(get(parsed[1], "Full Address"), "1031 N 4th St, Columbus, OH 43201");
    assert.equal(get(parsed[1], "Phone"), "+16143725677");
    assert.equal(get(parsed[1], "Rating"), "");
    assert.equal(get(parsed[1], "Review Count"), "");

    assert.equal(get(parsed[2], "Google Maps Place ID"), "ChIJBranchSouth222");
    assert.equal(get(parsed[2], "Full Address"), "210 Thurman Ave, Columbus, OH 43206");
    assert.equal(get(parsed[2], "Phone"), "+16143729999");
    assert.equal(get(parsed[2], "Rating"), "4.8");
    assert.equal(get(parsed[2], "Review Count"), "1520");
  });

  it("6 & 7. excludes archived, disqualified, and dead leads by default, and exports explicit state flags when historical inclusion is enabled", () => {
    const activeLead = makeLead({ id: 1, status: "new", isDisqualified: false, archivedAt: null });
    const archivedLead = makeLead({
      id: 2,
      businessName: "Old Bean Co",
      archivedAt: "2026-12-10T00:00:00Z",
      archivedReason: "superseded_branch",
    });
    const disqualifiedLead = makeLead({
      id: 3,
      businessName: "Closed Roasters",
      isDisqualified: true,
      disqualifyReason: "permanently_closed",
    });
    const deadLead = makeLead({ id: 4, businessName: "Lost Prospect", status: "dead" });

    const all = [activeLead, archivedLead, disqualifiedLead, deadLead];

    const defaultRes = filterLeadsForExport(all, { scope: "all" });
    assert.equal(defaultRes.validation.isValid, true);
    assert.deepEqual(
      defaultRes.leads.map((l) => l.id),
      [1],
    );
    assert.equal(defaultRes.excludedCounts.archived, 1);
    assert.equal(defaultRes.excludedCounts.disqualified, 1);
    assert.equal(defaultRes.excludedCounts.dead, 1);
    assert.equal(defaultRes.excludedCounts.totalExcluded, 3);

    const historicalRes = filterLeadsForExport(all, {
      scope: "all",
      includeArchived: true,
      includeDisqualified: true,
      includeDead: true,
    });
    assert.deepEqual(
      historicalRes.leads.map((l) => l.id),
      [1, 2, 3, 4],
    );

    const parsed = parseRfc4180Csv(leadsToCSV(historicalRes.leads));
    const headers = parsed[0];
    const get = (row: string[], name: string) => row[headers.indexOf(name)];
    assert.equal(get(parsed[2], "Archived"), "true");
    assert.equal(get(parsed[2], "Archived At"), "2026-12-10T00:00:00.000Z");
    assert.equal(get(parsed[2], "Archive Reason"), "superseded_branch");
    assert.equal(get(parsed[3], "Disqualified"), "true");
    assert.equal(get(parsed[3], "Disqualification Reason"), "permanently_closed");
    assert.equal(get(parsed[4], "Lead Status"), "dead");
    assert.equal(get(parsed[4], "Pipeline Stage"), "");
  });

  it("8 & 9. RFC 4180 round-trips commas, quotes, CRLF/LF newlines, Unicode, empty fields, formula-injection payloads, while preserving E.164 phone numbers intact", () => {
    const complexLead = makeLead({
      businessName: '=HYPERLINK("http://evil.test","Café, "L’Étoile" — North")',
      notes: "Line 1, with comma\r\nLine 2 \"quoted\"\nLine 3 ☕ 日本語",
      tags: "@SUM(A1:A5)",
      opportunityReason: "\t=cmd|' /C calc'!A0",
      disqualifyReason: "\r=2+2",
      city: "+cmd|' /C calc'!A0",
      region: "-2+3+cmd|' /C calc'!A0",
      phone: "+44 20 7946 0958",
    });
    const e164Lead = makeLead({
      id: 2,
      businessName: "Ordinary Roasters",
      phone: "+14155550199",
    });

    // Verify phone preservation helper directly
    assert.equal(isLegitimatePhoneNumber("+14155550199"), true);
    assert.equal(isLegitimatePhoneNumber("+44 20 7946 0958"), true);
    assert.equal(isLegitimatePhoneNumber("+cmd|' /C calc'!A0"), false);
    assert.equal(sanitizeSpreadsheetText("+14155550199", { preservePhone: true }), "+14155550199");
    assert.equal(sanitizeSpreadsheetText("=1+1"), "'=1+1");
    assert.equal(sanitizeSpreadsheetText("@SUM(1,2)"), "'@SUM(1,2)");
    assert.equal(sanitizeSpreadsheetText("\t=1+1"), "'\t=1+1");
    assert.equal(sanitizeSpreadsheetText("\r=1+1"), "'\r=1+1");

    const csv = leadsToCSV([complexLead, e164Lead]);
    const parsed = parseRfc4180Csv(csv);
    assert.equal(parsed.length, 3);
    const headers = parsed[0];
    const r1 = parsed[1];
    const r2 = parsed[2];
    const get = (row: string[], name: string) => row[headers.indexOf(name)];

    // Formula-injection vectors neutralized with leading single quote
    assert.ok(get(r1, "Business Name").startsWith("'="));
    assert.ok(get(r1, "Business Name").includes('Café, "L’Étoile" — North'));
    assert.equal(get(r1, "Tags"), "'@SUM(A1:A5)");
    assert.ok(get(r1, "Opportunity Reason").startsWith("'\t="));
    assert.ok(get(r1, "Disqualification Reason").startsWith("'\r="));
    assert.ok(get(r1, "City").startsWith("'+cmd"));
    assert.ok(get(r1, "Region").startsWith("'-2+3"));

    // Embedded CRLF, LF, quotes, commas, and Unicode preserved cleanly through RFC 4180 round-trip
    assert.equal(get(r1, "Notes"), 'Line 1, with comma\r\nLine 2 "quoted"\nLine 3 ☕ 日本語');

    // E.164 / international phone numbers remain completely untouched (NOT prefixed with `'`)
    assert.equal(get(r1, "Phone"), "+44 20 7946 0958");
    assert.equal(get(r2, "Phone"), "+14155550199");
    assert.equal(get(r2, "Business Name"), "Ordinary Roasters");

    // Deterministic ISO date formatting
    assert.equal(formatIsoTimestamp("2026-12-20T08:00:00Z"), "2026-12-20T08:00:00.000Z");
    assert.equal(formatIsoTimestamp("not-a-date"), "");
  });

  it("10. generates a genuine ZIP-based OOXML .xlsx workbook with valid entries, typed cells, text phones/Place IDs, and zero formula tags", () => {
    const lead = makeLead({
      businessName: '=SUM(1,2) & "Cafe"',
      phone: "+14155550199",
      placeId: "ChIJXlsxPlace001",
      rating: 4.9,
      reviewsCount: 315,
      isDisqualified: false,
      websiteReachable: true,
    });

    const bytes = leadsToXLSX([lead], "Exported Leads");
    assert.ok(bytes instanceof Uint8Array);
    // PKZIP local file header magic bytes: PK\x03\x04
    assert.equal(bytes[0], 0x50);
    assert.equal(bytes[1], 0x4b);
    assert.equal(bytes[2], 0x03);
    assert.equal(bytes[3], 0x04);

    const entries = readZipEntries(bytes);
    for (const required of [
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/worksheets/sheet1.xml",
    ]) {
      assert.ok(entries.has(required), `Missing required OOXML entry: ${required}`);
    }

    const workbookXml = entries.get("xl/workbook.xml")!;
    assert.ok(workbookXml.includes('name="Exported Leads"'));

    const sheetXml = entries.get("xl/worksheets/sheet1.xml")!;
    // Must NEVER emit formula <f> elements from untrusted data
    assert.equal(sheetXml.includes("<f>"), false);
    assert.equal(sheetXml.includes("<f "), false);
    // Untrusted formula string safely prefixed and XML-escaped inside inlineStr
    assert.ok(sheetXml.includes("&apos;=SUM(1,2) &amp; &quot;Cafe&quot;"));
    // International E.164 phone and Google Maps Place ID preserved as explicit text (`t="inlineStr" s="2"`)
    assert.ok(sheetXml.includes('t="inlineStr" s="2"><is><t xml:space="preserve">+14155550199</t></is>'));
    assert.ok(sheetXml.includes('t="inlineStr" s="2"><is><t xml:space="preserve">ChIJXlsxPlace001</t></is>'));
    // Typed numeric and boolean cells
    assert.ok(sheetXml.includes('t="n" s="4"><v>4.9</v>'));
    assert.ok(sheetXml.includes('t="n" s="3"><v>315</v>'));
    assert.ok(sheetXml.includes('t="b"><v>1</v>'));
    assert.ok(sheetXml.includes('t="b"><v>0</v>'));
  });

  it("11, 12 & 13. empty scoped filters never leak all leads, pipeline stages match FLOW_STAGES/normalizeLeadStatus, and region uses structured fields only", () => {
    const leads: Lead[] = [
      makeLead({ id: 1, status: "discovered", city: "Austin", region: "Texas", countryCode: "US", address: "100 Dallas Pkwy, Austin, TX" }),
      makeLead({ id: 2, status: "called", city: "Dallas", region: "Texas", countryCode: "US", address: "200 Austin St, Dallas, TX" }),
      makeLead({ id: 3, status: "replied", city: "London", region: "England", countryCode: "GB", address: "10 Fleet St, London" }),
      makeLead({ id: 4, status: "meeting_booked", city: "Austin", region: "Texas", countryCode: "US" }),
      makeLead({ id: 5, status: "closed", city: "Austin", region: "Texas", countryCode: "US" }),
      makeLead({ id: 6, status: "dead", city: "Austin", region: "Texas", countryCode: "US" }),
    ];

    // 11. Empty filter values MUST fail validation and return [] (never fall back to all leads)
    for (const scope of ["status", "niche", "region", "pipeline"] as const) {
      assert.equal(validateExportFilter({ scope, value: "" }).isValid, false);
      const res = filterLeadsForExport(leads, { scope, value: "" });
      assert.equal(res.validation.isValid, false);
      assert.equal(res.leads.length, 0);
    }

    // 12. Pipeline stages: discovered -> new, called -> contacted, proposal invalid (NEVER maps to closed), dead excluded
    assert.deepEqual(
      filterLeadsForExport(leads, { scope: "pipeline", value: "new" }).leads.map((l) => l.id),
      [1],
    );
    assert.deepEqual(
      filterLeadsForExport(leads, { scope: "pipeline", value: "contacted" }).leads.map((l) => l.id),
      [2],
    );
    assert.deepEqual(
      filterLeadsForExport(leads, { scope: "pipeline", value: "replied" }).leads.map((l) => l.id),
      [3],
    );
    assert.deepEqual(
      filterLeadsForExport(leads, { scope: "pipeline", value: "meeting" }).leads.map((l) => l.id),
      [4],
    );
    assert.deepEqual(
      filterLeadsForExport(leads, { scope: "pipeline", value: "won" }).leads.map((l) => l.id),
      [5],
    );
    // Old broken "proposal" stage must be rejected, NEVER returning closed leads
    const proposalRes = filterLeadsForExport(leads, { scope: "pipeline", value: "proposal" });
    assert.equal(proposalRes.validation.isValid, false);
    assert.equal(proposalRes.leads.length, 0);

    // Status scope handles discovered -> new and called properly
    assert.deepEqual(
      filterLeadsForExport(leads, { scope: "status", value: "new" }).leads.map((l) => l.id),
      [1],
    );
    assert.deepEqual(
      filterLeadsForExport(leads, { scope: "status", value: "called" }).leads.map((l) => l.id),
      [2],
    );

    // 13. Region filter uses structured city/region/countryCode ONLY — "200 Austin St, Dallas, TX" must NOT match "Austin"
    const structuredRegions = extractStructuredRegionOptions(leads);
    assert.equal(structuredRegions.some((r) => r.includes("Pkwy") || r.includes("Fleet")), false);
    assert.ok(structuredRegions.includes("Austin"));
    assert.ok(structuredRegions.includes("Texas"));
    assert.ok(structuredRegions.includes("GB"));

    assert.deepEqual(
      filterLeadsForExport(leads, { scope: "region", value: "Austin" }).leads.map((l) => l.id),
      [1, 4, 5], // id 2 ("200 Austin St, Dallas") is NOT matched; id 6 is dead & excluded by default
    );
    assert.deepEqual(
      filterLeadsForExport(leads, { scope: "region", value: "GB" }).leads.map((l) => l.id),
      [3],
    );
  });

  it("14. cursor pagination exports > 1,000 records (2,350 across 5 pages) with no gaps or duplicates, and reports explicit safety-limit truncation", async () => {
    const TOTAL = 2350;
    const dataset: Lead[] = Array.from({ length: TOTAL }, (_, idx) =>
      makeLead({ id: idx + 1, businessName: `Coffee Co #${idx + 1}` }),
    );

    let callCount = 0;
    const mockFetch = async ({ limit, cursor }: { limit: number; cursor?: string }): Promise<LeadsResponse> => {
      callCount += 1;
      const start = cursor ? Number(cursor.replace("cur:", "")) : 0;
      const slice = dataset.slice(start, start + limit);
      // Intentionally overlap 1 duplicate item on page 2 to verify deduplication
      const withOverlap = start > 0 && start < TOTAL ? [dataset[start - 1], ...slice] : slice;
      const nextStart = start + slice.length;
      const hasMore = nextStart < TOTAL;
      return {
        leads: withOverlap,
        pagination: {
          page: callCount,
          limit,
          total: TOTAL,
          totalPages: Math.ceil(TOTAL / limit),
          hasMore,
          nextPage: hasMore ? callCount + 1 : null,
          nextCursor: hasMore ? `cur:${nextStart}` : null,
        },
      };
    };

    const result = await collectAllLeadsForExport(mockFetch, { pageSize: 500 });
    assert.equal(result.pagesFetched, 5);
    assert.equal(result.leads.length, TOTAL);
    assert.equal(result.truncated, false);
    assert.equal(result.truncationReason, null);
    // Verify zero gaps & zero duplicates
    const uniqueIds = new Set(result.leads.map((l) => l.id));
    assert.equal(uniqueIds.size, TOTAL);
    assert.equal(result.leads[0].id, 1);
    assert.equal(result.leads[TOTAL - 1].id, TOTAL);

    // Explicit safety limit reporting (never silent truncation)
    const capped = await collectAllLeadsForExport(mockFetch, { pageSize: 500, maxRecords: 1200 });
    assert.equal(capped.leads.length, 1200);
    assert.equal(capped.truncated, true);
    assert.ok(capped.truncationReason?.includes("1,200"));
    assert.ok(capped.truncationReason?.includes("2,350"));
  });

  it("15. selected CRM export returns ONLY explicitly selected IDs and never falls back to all CRM rows when empty", () => {
    const workspaceLeads = [makeLead({ id: 10 }), makeLead({ id: 20 }), makeLead({ id: 30 })];

    // Empty selection MUST return []
    assert.deepEqual(resolveSelectedLeadsForExport([], workspaceLeads), []);

    // Exact selected IDs only (deduplicated, workspace-scoped — unknown foreign ID 999 ignored)
    const selected = resolveSelectedLeadsForExport([30, 10, 30, 999], workspaceLeads);
    assert.deepEqual(
      selected.map((l) => l.id),
      [30, 10],
    );
  });

  it("16. failed pagination throws immediately and never returns a partial collection disguised as complete", async () => {
    let calls = 0;
    const failingFetch = async (): Promise<LeadsResponse> => {
      calls += 1;
      if (calls === 1) {
        return {
          leads: [makeLead({ id: 1 }), makeLead({ id: 2 })],
          pagination: {
            page: 1,
            limit: 500,
            total: 1000,
            totalPages: 2,
            hasMore: true,
            nextPage: 2,
            nextCursor: "cur:2",
          },
        };
      }
      throw new Error("Simulated network drop on page 2");
    };

    await assert.rejects(
      () => collectAllLeadsForExport(failingFetch, { pageSize: 500 }),
      /Simulated network drop on page 2/,
    );
  });
});
