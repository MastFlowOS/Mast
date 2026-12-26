/**
 * src/lib/leadExport.ts
 *
 * Authoritative, unified lead export engine for MAST (Phase 4.3).
 *
 * Guarantees:
 * - Uses hydrated Phase 4.1 `Lead` fields directly (never queries DB or
 *   reclassifies contacts syntactically via `evaluateLeadContactQuality`).
 * - Exports persisted verification provenance (`verified`, `partially_verified`,
 *   `unverified`, `conflicting`, `invalid`, `missing`) verbatim without ever
 *   upgrading explicit negative statuses or discarding contact values.
 * - Full RFC 4180 CSV escaping + spreadsheet formula-injection protection
 *   that preserves legitimate E.164 / international phone numbers intact.
 * - Deterministic ISO-8601 timestamps (never locale-dependent `toLocaleDateString`).
 * - Genuine ZIP-based OOXML `.xlsx` workbook generation via `xlsxWriter.ts`.
 * - Strict export scope filtering (`status`, `niche`, `region`, `pipeline`)
 *   aligned with `FLOW_STAGES` / `normalizeLeadStatus()` / structured location
 *   fields, and default exclusion of archived / disqualified / dead records.
 * - Cursor-paginated full collection without silent truncation at 1,000 / 5,000 / 10,000.
 */

import type { Lead, LeadsResponse } from "./api";
import type { PersistedChannelStatus, SanitizedChannelProvenance } from "./leadHydration";
import { normalizeInstagram } from "./instagram";
import {
  FLOW_STAGES,
  LEAD_STATUSES,
  STATUS_TO_STAGE,
  nicheMatchKey,
  normalizeLeadStatus,
  type FlowStage,
} from "./lead-workspace";
import { normalizeVerificationConfidence } from "./trustPanel";
import { buildXlsxWorkbook, type XlsxCell } from "./xlsxWriter";

// ─── Canonical Export Schema ──────────────────────────────────────────────────

export const EXPORT_COLUMNS = [
  // Record & Business Identity
  "Mast ID",
  "Business ID",
  "Business Name",
  "Primary Category",
  "Secondary Categories",
  "Niche",
  "Google Maps Place ID",
  // Location
  "Full Address",
  "City",
  "Region",
  "Country Code",
  // Business Quality
  "Rating",
  "Review Count",
  "Disqualified",
  "Disqualification Reason",
  "Archived",
  "Archived At",
  "Archive Reason",
  // Contact Information
  "Website",
  "Email",
  "Phone",
  "Instagram",
  // Verification & Provenance (persisted only — never syntactically upgraded)
  "Website Status",
  "Website Confidence",
  "Website Reason",
  "Website Verified At",
  "Website Reachable",
  "Email Status",
  "Email Confidence",
  "Email Reason",
  "Email Verified At",
  "Phone Status",
  "Phone Confidence",
  "Phone Reason",
  "Phone Verified At",
  "Instagram Status",
  "Instagram Confidence",
  "Instagram Reason",
  "Instagram Verified At",
  "Address Status",
  "Address Confidence",
  "Address Reason",
  "Address Verified At",
  // CRM & Opportunity Intelligence
  "Lead Status",
  "Pipeline Stage",
  "Opportunity Score",
  "Opportunity Audit Status",
  "Score Source",
  "Opportunity Reason",
  "Recommended Services",
  "Follow-up Date",
  "Last Contacted",
  "Assigned To",
  "Estimated Value",
  "Priority",
  "Tags",
  "Notes",
  "Created At",
  "Updated At",
] as const;

export type ExportColumnName = (typeof EXPORT_COLUMNS)[number];

// ─── Spreadsheet & CSV Safety ─────────────────────────────────────────────────

/**
 * Matches legitimate international / E.164 phone numbers beginning with `+`
 * (7–15 digits, optional standard phone formatting separators, no formula
 * operators or alphabetic characters).
 */
export function isLegitimatePhoneNumber(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("+")) return false;
  // Strictly +, digits, spaces, hyphens, parentheses, and dots
  if (!/^\+\d[\d\s().-]{5,24}$/.test(trimmed)) return false;
  const digitCount = trimmed.replace(/\D/g, "").length;
  return digitCount >= 7 && digitCount <= 15;
}

/**
 * Protects untrusted text against spreadsheet formula injection (CSV/Excel DDE
 * and formula payloads starting with `=`, `@`, `\t`, `\r`, or formula-like
 * `+`/`-` expressions) while preserving legitimate E.164 phone numbers and
 * ordinary business names/text unchanged.
 */
export function sanitizeSpreadsheetText(
  raw: string,
  options: { preservePhone?: boolean } = {},
): string {
  if (!raw) return "";

  // Preserve legitimate international / E.164 phone numbers verbatim
  if (options.preservePhone && isLegitimatePhoneNumber(raw)) {
    return raw;
  }

  const first = raw[0];

  // Leading tab or carriage return can bypass naive formula filters in spreadsheets
  if (first === "\t" || first === "\r") {
    return `'${raw}`;
  }

  // Direct formula triggers `=` or `@` (including after leading spaces)
  const trimmedStart = raw.trimStart();
  if (trimmedStart.startsWith("=") || trimmedStart.startsWith("@")) {
    return `'${raw}`;
  }

  // `+` or `-` prefix: protect formula-like expressions while preserving
  // legitimate international phone numbers and harmless text.
  if (first === "+" || first === "-") {
    if (first === "+" && isLegitimatePhoneNumber(raw)) {
      return raw;
    }
    const afterSign = raw.slice(1);
    const looksLikeFormula =
      // +cmd|..., -SUM(...), +=..., +@..., +1+1, -2*3, +1/2, +A1, etc.
      /^[\s]*[=@a-zA-Z(]/.test(afterSign) ||
      /[=|!*^/;]/.test(afterSign) ||
      /^\s*\d[\d.]*\s*[+\-*/]/.test(afterSign);
    if (looksLikeFormula) {
      return `'${raw}`;
    }
  }

  return raw;
}

/**
 * Deterministic ISO-8601 UTC timestamp serializer (never locale-dependent).
 * Returns empty string for null/blank/unparseable inputs.
 */
export function formatIsoTimestamp(value: string | null | undefined): string {
  if (!value || typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toISOString();
}

/** RFC 4180 cell quoting: doubles internal `"` and wraps in double quotes. */
export function escapeCsvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Full RFC 4180 CSV parser (handles quoted commas, escaped `""`, embedded LF/CRLF
 * newlines inside quoted fields, Unicode, and empty fields).
 */
export function parseRfc4180Csv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\r" && next === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    cell += ch;
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}

// ─── Authoritative Row Projection ─────────────────────────────────────────────

interface ProjectedChannelProvenance {
  status: string;
  confidence: number | null;
  reason: string;
  verifiedAt: string;
}

function projectChannelProvenance(
  entry: SanitizedChannelProvenance | null | undefined,
  options: { websiteReachable?: boolean | null } = {},
): ProjectedChannelProvenance {
  let status: PersistedChannelStatus | "" = entry?.status ?? "";

  // Preserve Phase 4.2 truthfulness: an explicitly unreachable website can
  // never be presented as `verified` or `partially_verified` (downgrade only,
  // never an upgrade).
  if (
    options.websiteReachable === false &&
    (status === "verified" || status === "partially_verified")
  ) {
    status = "unverified";
  }

  const normalizedConfidence = normalizeVerificationConfidence(entry?.confidence ?? null);

  return {
    status,
    confidence: normalizedConfidence,
    reason: typeof entry?.reason === "string" ? entry.reason.trim() : "",
    verifiedAt: formatIsoTimestamp(entry?.verifiedAt),
  };
}

function formatValidRating(rating: number | null | undefined): number | null {
  if (typeof rating !== "number" || !Number.isFinite(rating) || rating <= 0 || rating > 5) {
    return null;
  }
  return Math.round(rating * 10) / 10;
}

function formatValidReviewsCount(reviewsCount: number | null | undefined): number | null {
  if (
    typeof reviewsCount !== "number" ||
    !Number.isFinite(reviewsCount) ||
    reviewsCount < 0
  ) {
    return null;
  }
  return Math.floor(reviewsCount);
}

function formatExportInstagram(lead: Lead): string {
  const raw = (lead.instagram ?? lead.instagramHandle ?? "").trim();
  if (!raw) return "";
  const normalized = normalizeInstagram(raw);
  // Export canonical URL when recognized; otherwise preserve raw value (never discard).
  return normalized ? normalized.profileUrl : raw;
}

function formatPipelineStageForExport(status: string | null | undefined): string {
  const normalized = normalizeLeadStatus(status);
  if (normalized === "dead") return "";
  const stage = STATUS_TO_STAGE[normalized];
  if (!stage) return "";
  const meta = FLOW_STAGES.find((s) => s.value === stage);
  return meta ? meta.label : stage;
}

function formatSecondaryCategories(lead: Lead): string {
  if (!Array.isArray(lead.secondaryCategories) || lead.secondaryCategories.length === 0) {
    return "";
  }
  const primaryLower = (lead.category ?? "").trim().toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const cat of lead.secondaryCategories) {
    if (typeof cat !== "string") continue;
    const trimmed = cat.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (key === primaryLower || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.join("; ");
}

interface ExportRowRecord {
  csvCells: string[];
  xlsxCells: XlsxCell[];
}

function projectLeadExportRow(lead: Lead): ExportRowRecord {
  const websiteProv = projectChannelProvenance(lead.contactProvenance?.website, {
    websiteReachable: lead.websiteReachable,
  });
  const emailProv = projectChannelProvenance(lead.contactProvenance?.email);
  const phoneProv = projectChannelProvenance(lead.contactProvenance?.phone);
  const instagramProv = projectChannelProvenance(lead.contactProvenance?.instagram);

  // Address status uses explicit `lead.addressStatus` falling back to `contactProvenance.address.status`
  const addressEntry: SanitizedChannelProvenance | null = lead.contactProvenance?.address
    ? {
        ...lead.contactProvenance.address,
        status: lead.addressStatus ?? lead.contactProvenance.address.status ?? null,
      }
    : lead.addressStatus
      ? { status: lead.addressStatus, confidence: null, reason: null, verifiedAt: null }
      : null;
  const addressProv = projectChannelProvenance(addressEntry);

  const rating = formatValidRating(lead.rating);
  const reviewsCount = formatValidReviewsCount(lead.reviewsCount);

  const isDisqualified = typeof lead.isDisqualified === "boolean" ? lead.isDisqualified : null;
  const archivedAt = formatIsoTimestamp(lead.archivedAt);
  const isArchived = archivedAt !== "" ? true : lead.archivedAt === null ? false : null;

  const auditStatus = (lead.opportunityAuditStatus ?? "").trim();
  const scoreSource = (lead.opportunityScoreSource ?? "").trim();
  const hideNumericScore = auditStatus === "insufficient_evidence" || auditStatus === "failed";
  const opportunityScore =
    !hideNumericScore &&
    typeof lead.opportunityScore === "number" &&
    Number.isFinite(lead.opportunityScore)
      ? Math.round(lead.opportunityScore)
      : null;

  const estimatedValue =
    typeof lead.estimatedValue === "number" && Number.isFinite(lead.estimatedValue)
      ? lead.estimatedValue
      : null;

  const recommendedServices = Array.isArray(lead.recommendedServices)
    ? lead.recommendedServices.filter(Boolean).join("; ")
    : "";

  const normalizedStatus = normalizeLeadStatus(lead.status);
  const pipelineStage = formatPipelineStageForExport(lead.status);
  const fullAddress = (lead.address ?? lead.location ?? "").trim();
  const secondaryCategories = formatSecondaryCategories(lead);
  const instagramValue = formatExportInstagram(lead);

  const txt = (v: string | null | undefined): string =>
    sanitizeSpreadsheetText(typeof v === "string" ? v : "");
  const phoneTxt = (v: string | null | undefined): string =>
    sanitizeSpreadsheetText(typeof v === "string" ? v : "", { preservePhone: true });
  const strCell = (v: string, style: "text" | "general" = "general"): XlsxCell =>
    v ? { type: "string", value: v, style } : { type: "empty" };
  const numCell = (v: number | null, format: "integer" | "decimal" = "integer"): XlsxCell =>
    v !== null ? { type: "number", value: v, format } : { type: "empty" };
  const boolCell = (v: boolean | null): XlsxCell =>
    v !== null ? { type: "boolean", value: v } : { type: "empty" };

  // Safe string representations matching EXPORT_COLUMNS order 1:1
  const idStr = lead.id != null ? String(lead.id) : "";
  const businessIdStr = txt(lead.businessId);
  const businessNameStr = txt(lead.businessName);
  const primaryCategoryStr = txt(lead.category);
  const secondaryCategoriesStr = txt(secondaryCategories);
  const nicheStr = txt(lead.niche);
  const placeIdStr = txt(lead.placeId);

  const fullAddressStr = txt(fullAddress);
  const cityStr = txt(lead.city);
  const regionStr = txt(lead.region);
  const countryCodeStr = txt(lead.countryCode);

  const ratingStr = rating !== null ? String(rating) : "";
  const reviewsCountStr = reviewsCount !== null ? String(reviewsCount) : "";
  const disqualifiedStr = isDisqualified === null ? "" : String(isDisqualified);
  const disqualifyReasonStr = txt(lead.disqualifyReason);
  const archivedStr = isArchived === null ? "" : String(isArchived);
  const archiveReasonStr = txt(lead.archivedReason);

  const websiteStr = txt(lead.website);
  const emailStr = txt(lead.email);
  const phoneStr = phoneTxt(lead.phone);
  const instagramStr = txt(instagramValue);

  const websiteReachableStr =
    typeof lead.websiteReachable === "boolean" ? String(lead.websiteReachable) : "";

  const followUpIso = formatIsoTimestamp(lead.followUpAt);
  const lastContactedIso = formatIsoTimestamp(lead.lastContactedAt);
  const assignedToStr = txt(lead.assignedTo);
  const priorityStr = txt(lead.priority);
  const tagsStr = txt(lead.tags);
  const notesStr = txt(lead.notes);
  const createdAtIso = formatIsoTimestamp(lead.createdAt);
  const updatedAtIso = formatIsoTimestamp(lead.updatedAt);
  const opportunityReasonStr = txt(lead.opportunityReason);
  const recommendedServicesStr = txt(recommendedServices);

  const csvCells: string[] = [
    idStr,
    businessIdStr,
    businessNameStr,
    primaryCategoryStr,
    secondaryCategoriesStr,
    nicheStr,
    placeIdStr,
    fullAddressStr,
    cityStr,
    regionStr,
    countryCodeStr,
    ratingStr,
    reviewsCountStr,
    disqualifiedStr,
    disqualifyReasonStr,
    archivedStr,
    archivedAt,
    archiveReasonStr,
    websiteStr,
    emailStr,
    phoneStr,
    instagramStr,
    websiteProv.status,
    websiteProv.confidence !== null ? String(websiteProv.confidence) : "",
    txt(websiteProv.reason),
    websiteProv.verifiedAt,
    websiteReachableStr,
    emailProv.status,
    emailProv.confidence !== null ? String(emailProv.confidence) : "",
    txt(emailProv.reason),
    emailProv.verifiedAt,
    phoneProv.status,
    phoneProv.confidence !== null ? String(phoneProv.confidence) : "",
    txt(phoneProv.reason),
    phoneProv.verifiedAt,
    instagramProv.status,
    instagramProv.confidence !== null ? String(instagramProv.confidence) : "",
    txt(instagramProv.reason),
    instagramProv.verifiedAt,
    addressProv.status,
    addressProv.confidence !== null ? String(addressProv.confidence) : "",
    txt(addressProv.reason),
    addressProv.verifiedAt,
    normalizedStatus,
    pipelineStage,
    opportunityScore !== null ? String(opportunityScore) : "",
    auditStatus,
    scoreSource,
    opportunityReasonStr,
    recommendedServicesStr,
    followUpIso,
    lastContactedIso,
    assignedToStr,
    estimatedValue !== null ? String(estimatedValue) : "",
    priorityStr,
    tagsStr,
    notesStr,
    createdAtIso,
    updatedAtIso,
  ];

  const xlsxCells: XlsxCell[] = [
    typeof lead.id === "number" && Number.isFinite(lead.id)
      ? { type: "number", value: lead.id, format: "integer" }
      : strCell(idStr, "text"),
    strCell(businessIdStr, "text"),
    strCell(businessNameStr, "text"),
    strCell(primaryCategoryStr, "text"),
    strCell(secondaryCategoriesStr, "text"),
    strCell(nicheStr, "text"),
    strCell(placeIdStr, "text"), // Google Maps Place ID strictly preserved as text
    strCell(fullAddressStr, "text"),
    strCell(cityStr, "text"),
    strCell(regionStr, "text"),
    strCell(countryCodeStr, "text"),
    numCell(rating, "decimal"),
    numCell(reviewsCount, "integer"),
    boolCell(isDisqualified),
    strCell(disqualifyReasonStr, "text"),
    boolCell(isArchived),
    strCell(archivedAt, "text"),
    strCell(archiveReasonStr, "text"),
    strCell(websiteStr, "text"),
    strCell(emailStr, "text"),
    strCell(phoneStr, "text"), // International / E.164 phone strictly preserved as text
    strCell(instagramStr, "text"),
    strCell(websiteProv.status, "text"),
    numCell(websiteProv.confidence, "integer"),
    strCell(txt(websiteProv.reason), "text"),
    strCell(websiteProv.verifiedAt, "text"),
    boolCell(typeof lead.websiteReachable === "boolean" ? lead.websiteReachable : null),
    strCell(emailProv.status, "text"),
    numCell(emailProv.confidence, "integer"),
    strCell(txt(emailProv.reason), "text"),
    strCell(emailProv.verifiedAt, "text"),
    strCell(phoneProv.status, "text"),
    numCell(phoneProv.confidence, "integer"),
    strCell(txt(phoneProv.reason), "text"),
    strCell(phoneProv.verifiedAt, "text"),
    strCell(instagramProv.status, "text"),
    numCell(instagramProv.confidence, "integer"),
    strCell(txt(instagramProv.reason), "text"),
    strCell(instagramProv.verifiedAt, "text"),
    strCell(addressProv.status, "text"),
    numCell(addressProv.confidence, "integer"),
    strCell(txt(addressProv.reason), "text"),
    strCell(addressProv.verifiedAt, "text"),
    strCell(normalizedStatus, "text"),
    strCell(pipelineStage, "text"),
    numCell(opportunityScore, "integer"),
    strCell(auditStatus, "text"),
    strCell(scoreSource, "text"),
    strCell(opportunityReasonStr, "text"),
    strCell(recommendedServicesStr, "text"),
    strCell(followUpIso, "text"),
    strCell(lastContactedIso, "text"),
    strCell(assignedToStr, "text"),
    numCell(estimatedValue, "decimal"),
    strCell(priorityStr, "text"),
    strCell(tagsStr, "text"),
    strCell(notesStr, "text"),
    strCell(createdAtIso, "text"),
    strCell(updatedAtIso, "text"),
  ];

  return { csvCells, xlsxCells };
}

/**
 * Converts hydrated Lead objects into an RFC 4180 compliant, formula-safe CSV
 * string using persisted provenance and deterministic ISO timestamps.
 */
export function leadsToCSV(leads: Lead[]): string {
  const headerLine = EXPORT_COLUMNS.map((h) => escapeCsvCell(h)).join(",");
  const dataLines = leads.map((lead) =>
    projectLeadExportRow(lead).csvCells.map((cell) => escapeCsvCell(cell)).join(","),
  );
  return [headerLine, ...dataLines].join("\n");
}

/**
 * Converts hydrated Lead objects into a genuine ZIP-based OOXML `.xlsx` binary workbook.
 */
export function leadsToXLSX(leads: Lead[], sheetName = "MAST Leads"): Uint8Array {
  const rows = leads.map((lead) => projectLeadExportRow(lead).xlsxCells);
  return buildXlsxWorkbook(sheetName, [...EXPORT_COLUMNS], rows);
}

// ─── Archive / Disqualified / Dead Policy & Export Filtering ──────────────────

export type ExportScope = "all" | "status" | "niche" | "region" | "pipeline";

export interface ExportFilterConfig {
  scope: ExportScope;
  value?: string | null;
  /** Default false: exclude businesses with `archivedAt`. */
  includeArchived?: boolean;
  /** Default false: exclude businesses with `isDisqualified === true`. */
  includeDisqualified?: boolean;
  /** Default false: exclude CRM leads whose normalized status is `dead`. */
  includeDead?: boolean;
}

export interface ExportFilterValidation {
  isValid: boolean;
  reason: string | null;
}

export const EXPORT_STATUS_OPTIONS = LEAD_STATUSES;
export const EXPORT_PIPELINE_STAGES = FLOW_STAGES;

const VALID_PIPELINE_STAGE_SET = new Set<string>(FLOW_STAGES.map((s) => s.value));
const VALID_STATUS_INPUT_SET = new Set<string>([
  ...LEAD_STATUSES.map((s) => s.value),
  // Legacy inputs that cleanly normalize via normalizeLeadStatus()
  "discovered",
  "ready",
  "outreach",
  "conversation",
  "meeting",
  "negotiation",
  "closed_won",
  "closed_lost",
  "won",
  "lost",
  "crm",
  "priority",
  "warm",
  "contacted",
  "contact_form_sent",
  "interested",
  "follow_up_due",
]);

export function isArchivedLead(lead: Lead): boolean {
  return Boolean(lead.archivedAt && String(lead.archivedAt).trim());
}

export function isDisqualifiedLead(lead: Lead): boolean {
  return lead.isDisqualified === true;
}

export function isDeadLead(lead: Lead): boolean {
  return normalizeLeadStatus(lead.status) === "dead";
}

export function validateExportFilter(config: ExportFilterConfig): ExportFilterValidation {
  if (config.scope === "all") {
    return { isValid: true, reason: null };
  }

  const trimmed = (config.value ?? "").trim();
  if (!trimmed) {
    const label =
      config.scope === "status"
        ? "status"
        : config.scope === "niche"
          ? "niche"
          : config.scope === "region"
            ? "region"
            : "pipeline stage";
    return {
      isValid: false,
      reason: `Select a ${label} before exporting.`,
    };
  }

  if (config.scope === "pipeline") {
    const key = trimmed.toLowerCase();
    if (!VALID_PIPELINE_STAGE_SET.has(key)) {
      return {
        isValid: false,
        reason: `Unknown pipeline stage "${trimmed}".`,
      };
    }
  }

  if (config.scope === "status") {
    const key = trimmed.toLowerCase();
    if (!VALID_STATUS_INPUT_SET.has(key)) {
      return {
        isValid: false,
        reason: `Unknown lead status "${trimmed}".`,
      };
    }
  }

  return { isValid: true, reason: null };
}

/**
 * Extracts structured location filter options strictly from `city`, `region`,
 * and `countryCode` (never raw street addresses from `location`/`address`).
 */
export function extractStructuredRegionOptions(leads: Lead[]): string[] {
  const seen = new Map<string, string>();
  const add = (raw: string | null | undefined) => {
    if (!raw || typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) seen.set(key, trimmed);
  };

  for (const lead of leads) {
    add(lead.region);
    add(lead.city);
    add(lead.countryCode);
    if (lead.city && lead.countryCode) {
      add(`${lead.city.trim()}, ${lead.countryCode.trim().toUpperCase()}`);
    }
  }

  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
}

/**
 * Matches a lead against a region filter strictly using structured location
 * fields (`city`, `region`, `countryCode`, or `"city, countryCode"`), NEVER
 * substring-matching full street addresses.
 */
export function leadMatchesStructuredRegion(lead: Lead, regionFilter: string): boolean {
  const target = regionFilter.trim().toLowerCase();
  if (!target) return false;

  const city = (lead.city ?? "").trim().toLowerCase();
  const region = (lead.region ?? "").trim().toLowerCase();
  const countryCode = (lead.countryCode ?? "").trim().toLowerCase();
  const cityCountry = city && countryCode ? `${city}, ${countryCode}` : "";

  return (
    (city !== "" && city === target) ||
    (region !== "" && region === target) ||
    (countryCode !== "" && countryCode === target) ||
    (cityCountry !== "" && cityCountry === target)
  );
}

export interface ExportFilterResult {
  leads: Lead[];
  validation: ExportFilterValidation;
  excludedCounts: {
    archived: number;
    disqualified: number;
    dead: number;
    totalExcluded: number;
  };
}

/**
 * Filters leads for export with strict scope validation and default exclusion
 * of archived, disqualified, and dead records.
 */
export function filterLeadsForExport(
  allLeads: Lead[],
  config: ExportFilterConfig,
): ExportFilterResult {
  const validation = validateExportFilter(config);
  if (!validation.isValid) {
    return {
      leads: [],
      validation,
      excludedCounts: { archived: 0, disqualified: 0, dead: 0, totalExcluded: 0 },
    };
  }

  const trimmedValue = (config.value ?? "").trim();
  const explicitDeadStatusScope =
    config.scope === "status" && normalizeLeadStatus(trimmedValue) === "dead";

  const includeArchived = config.includeArchived === true;
  const includeDisqualified = config.includeDisqualified === true;
  const includeDead = config.includeDead === true || explicitDeadStatusScope;

  let excludedArchived = 0;
  let excludedDisqualified = 0;
  let excludedDead = 0;
  let totalExcluded = 0;

  const matched: Lead[] = [];

  for (const lead of allLeads) {
    // 1. Scope predicate
    let matchesScope = true;
    if (config.scope === "status") {
      matchesScope = normalizeLeadStatus(lead.status) === normalizeLeadStatus(trimmedValue);
    } else if (config.scope === "niche") {
      const targetKey = nicheMatchKey(trimmedValue);
      matchesScope = Boolean(targetKey) && nicheMatchKey(lead.niche) === targetKey;
    } else if (config.scope === "region") {
      matchesScope = leadMatchesStructuredRegion(lead, trimmedValue);
    } else if (config.scope === "pipeline") {
      const normStatus = normalizeLeadStatus(lead.status);
      if (normStatus === "dead") {
        matchesScope = false;
      } else {
        const stage: FlowStage = STATUS_TO_STAGE[normStatus];
        matchesScope = stage === (trimmedValue.toLowerCase() as FlowStage);
      }
    }

    if (!matchesScope) continue;

    // 2. Archive / Disqualified / Dead policy
    const archived = isArchivedLead(lead);
    const disqualified = isDisqualifiedLead(lead);
    const dead = isDeadLead(lead);

    let blocked = false;
    if (archived && !includeArchived) {
      excludedArchived += 1;
      blocked = true;
    }
    if (disqualified && !includeDisqualified) {
      excludedDisqualified += 1;
      blocked = true;
    }
    if (dead && !includeDead) {
      excludedDead += 1;
      blocked = true;
    }

    if (blocked) {
      totalExcluded += 1;
      continue;
    }

    matched.push(lead);
  }

  return {
    leads: matched,
    validation,
    excludedCounts: {
      archived: excludedArchived,
      disqualified: excludedDisqualified,
      dead: excludedDead,
      totalExcluded,
    },
  };
}

// ─── Cursor-Paginated Full Export Collection ──────────────────────────────────

export const EXPORT_PAGE_SIZE = 500;
export const DEFAULT_EXPORT_SAFETY_LIMIT = 100_000;

export interface PaginatedExportCollection {
  leads: Lead[];
  pagesFetched: number;
  totalAvailable: number | null;
  truncated: boolean;
  truncationReason: string | null;
}

export type ExportPageFetcher = (params: {
  limit: number;
  cursor?: string;
  page?: number;
}) => Promise<LeadsResponse>;

/**
 * Exhaustively collects all workspace-scoped leads via Phase 4.1 cursor
 * pagination (500 rows/page), deduplicating by lead ID.
 *
 * - Never depends on a single 1,000-row request or silently stops at 5,000 / 10,000.
 * - If `maxRecords` is hit while more rows exist, explicitly sets `truncated = true`
 *   with a clear `truncationReason` so the caller informs the user.
 * - Any pagination error throws immediately (never returning a partial result as complete).
 */
export async function collectAllLeadsForExport(
  fetchPage: ExportPageFetcher,
  options: {
    pageSize?: number;
    maxRecords?: number;
    onProgress?: (loaded: number, total: number | null) => void;
  } = {},
): Promise<PaginatedExportCollection> {
  const pageSize = Math.max(1, Math.min(EXPORT_PAGE_SIZE, options.pageSize ?? EXPORT_PAGE_SIZE));
  const maxRecords = Math.max(1, options.maxRecords ?? DEFAULT_EXPORT_SAFETY_LIMIT);

  const collected: Lead[] = [];
  const seenIds = new Set<number>();
  let pagesFetched = 0;
  let totalAvailable: number | null = null;
  let cursor: string | undefined;
  let pageNum = 1;
  let truncated = false;
  let truncationReason: string | null = null;

  while (true) {
    const remaining = maxRecords - collected.length;
    if (remaining <= 0) {
      truncated = true;
      truncationReason =
        totalAvailable !== null && totalAvailable > collected.length
          ? `Exported ${collected.length.toLocaleString()} of ${totalAvailable.toLocaleString()} records (safety limit of ${maxRecords.toLocaleString()} reached).`
          : `Exported ${collected.length.toLocaleString()} records (safety limit of ${maxRecords.toLocaleString()} reached; additional records exist).`;
      break;
    }

    const requestLimit = Math.min(pageSize, remaining);
    const res = await fetchPage(
      cursor ? { limit: requestLimit, cursor } : { limit: requestLimit, page: pageNum },
    );
    pagesFetched += 1;

    const batch = Array.isArray(res.leads) ? res.leads : [];
    if (typeof res.pagination?.total === "number" && Number.isFinite(res.pagination.total)) {
      totalAvailable = res.pagination.total;
    }

    for (const lead of batch) {
      if (!seenIds.has(lead.id)) {
        seenIds.add(lead.id);
        collected.push(lead);
      }
    }

    options.onProgress?.(collected.length, totalAvailable);

    const hasMore = Boolean(res.pagination?.hasMore);
    const nextCursor = res.pagination?.nextCursor ?? null;

    if (!hasMore || batch.length === 0) {
      break;
    }

    if (collected.length >= maxRecords) {
      truncated = true;
      truncationReason =
        totalAvailable !== null && totalAvailable > collected.length
          ? `Exported ${collected.length.toLocaleString()} of ${totalAvailable.toLocaleString()} records (safety limit of ${maxRecords.toLocaleString()} reached).`
          : `Exported ${collected.length.toLocaleString()} records (safety limit of ${maxRecords.toLocaleString()} reached; additional records exist).`;
      break;
    }

    if (nextCursor) {
      if (nextCursor === cursor) {
        throw new Error("Pagination cursor did not advance; aborting export to prevent incomplete data.");
      }
      cursor = nextCursor;
    } else {
      pageNum += 1;
    }
  }

  return {
    leads: collected,
    pagesFetched,
    totalAvailable,
    truncated,
    truncationReason,
  };
}

// ─── CRM Selected-Row Resolution ──────────────────────────────────────────────

/**
 * Resolves ONLY the explicitly selected lead IDs from workspace-scoped leads.
 * Never falls back to exporting all leads when `selectedIds` is empty.
 */
export function resolveSelectedLeadsForExport(
  selectedIds: readonly number[],
  workspaceLeads: readonly Lead[],
): Lead[] {
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) {
    return [];
  }

  const wanted = new Set<number>(selectedIds);
  const byId = new Map<number, Lead>();
  for (const lead of workspaceLeads) {
    if (wanted.has(lead.id) && !byId.has(lead.id)) {
      byId.set(lead.id, lead);
    }
  }

  // Preserve selection order without duplicates
  const ordered: Lead[] = [];
  const emitted = new Set<number>();
  for (const id of selectedIds) {
    if (emitted.has(id)) continue;
    const match = byId.get(id);
    if (match) {
      emitted.add(id);
      ordered.push(match);
    }
  }

  return ordered;
}

// ─── Browser Download Helpers ─────────────────────────────────────────────────

/**
 * Triggers a client-side browser file download for text or binary content.
 */
export function downloadFile(
  content: BlobPart,
  filename: string,
  mimeType: string,
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Exports one or more leads directly as a CSV file.
 */
export function exportLeadsAsCSV(
  leads: Lead[],
  customFilename?: string,
): { success: boolean; count: number; filename: string } {
  if (!leads || leads.length === 0) {
    throw new Error("No leads selected for export");
  }

  const timestamp = new Date().toISOString().slice(0, 10);
  let filename = customFilename;

  if (!filename) {
    if (leads.length === 1) {
      const sanitizedName = (leads[0].businessName || "lead")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "");
      filename = `mast-lead-${sanitizedName || leads[0].id}-${timestamp}.csv`;
    } else {
      filename = `mast-leads-export-${leads.length}-${timestamp}.csv`;
    }
  }

  const csvContent = leadsToCSV(leads);
  downloadFile(csvContent, filename, "text/csv;charset=utf-8;");

  return { success: true, count: leads.length, filename };
}

/**
 * Exports one or more leads directly as a genuine OOXML `.xlsx` workbook.
 */
export function exportLeadsAsXLSX(
  leads: Lead[],
  customFilename?: string,
): { success: boolean; count: number; filename: string } {
  if (!leads || leads.length === 0) {
    throw new Error("No leads selected for export");
  }

  const timestamp = new Date().toISOString().slice(0, 10);
  const filename =
    customFilename ?? `mast-leads-export-${leads.length}-${timestamp}.xlsx`;

  const workbookBytes = leadsToXLSX(leads);
  downloadFile(
    workbookBytes as BlobPart,
    filename,
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );

  return { success: true, count: leads.length, filename };
}
