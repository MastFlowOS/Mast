/**
 * src/lib/addressValidation.ts
 *
 * Deterministic address normalization and cross-source consistency verification.
 *
 * Compares Google Maps business address against:
 *   - Addresses extracted from the business's own website (JSON-LD PostalAddress
 *     and visible street/ZIP blocks from already-fetched HTML)
 *   - Previously persisted `businesses.address` (detecting legacy pre-Phase-2
 *     multi-branch row mismatches such as 605 2nd Ave NY 10016 vs 2541 Broadway NY 10025)
 *
 * Never invents location data and never merges distinct physical branches.
 */

import type { VerificationStatus } from "./contactVerification.js";

export interface NormalizedAddress {
  raw: string;
  normalized: string;
  streetNumber: string | null;
  streetCore: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  countryHint: string | null;
}

export interface AddressVerificationEvidence {
  channel: "address";
  value: string | null;
  normalizedValue: string | null;
  source: string | null;
  status: VerificationStatus;
  confidence: number;
  reason: string;
  details: {
    mapsAddress: NormalizedAddress | null;
    websiteAddresses: NormalizedAddress[];
    storedAddress?: NormalizedAddress | null;
    isMultiLocationWebsite: boolean;
    zipMatch: boolean | null;
    cityMatch: boolean | null;
    stateMatch: boolean | null;
    streetNumberMatch: boolean | null;
  };
}

// Trailing non-Latin country suffixes observed in localized Maps scrapes
// (e.g. "4360 Tujunga Ave Unit 5, Studio City, CA 91604، الولايات المتحدة")
const TRAILING_LOCALIZED_COUNTRY_RE =
  /[,\u060c]\s*(?:الولايات المتحدة|المملكة المتحدة|كندا|أستراليا|فرنسا|ألمانيا|إيطاليا|إسبانيا|مصر|الإمارات العربية المتحدة|المملكة العربية السعودية)\s*$/u;

const US_STATE_CODES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA",
  "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD",
  "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ",
  "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC",
  "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY",
  "DC",
]);

const STREET_ABBREV: Record<string, string> = {
  street: "st",
  avenue: "ave",
  boulevard: "blvd",
  road: "rd",
  drive: "dr",
  lane: "ln",
  court: "ct",
  place: "pl",
  parkway: "pkwy",
  highway: "hwy",
  terrace: "ter",
  square: "sq",
  suite: "ste",
  north: "n",
  south: "s",
  east: "e",
  west: "w",
};

const US_ZIP_RE = /\b(\d{5})(?:-\d{4})?\b/;
const CA_POSTAL_RE = /\b([A-Z]\d[A-Z])\s*-?\s*(\d[A-Z]\d)\b/i;
const UK_POSTAL_RE = /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i;

export function cleanRawAddress(raw?: string | null): string {
  if (!raw || typeof raw !== "string") return "";
  return raw
    .replace(TRAILING_LOCALIZED_COUNTRY_RE, "")
    .replace(/[\u200e\u200f\u202a-\u202e]/g, "")
    .replace(/\u060c/g, ",")
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/,\s*$/, "")
    .trim();
}

function canonicalizeStreetCore(streetPart: string): { streetNumber: string | null; streetCore: string | null } {
  const cleaned = streetPart
    .replace(/\b(?:located in [^,]+|easy access [^,]+)\b/gi, "")
    .trim();
  const numMatch = cleaned.match(/\b(\d+[A-Za-z]?)\b/);
  const streetNumber = numMatch ? numMatch[1].toLowerCase() : null;

  // Remove suite/unit/floor/apt tails for street comparison
  const withoutUnit = cleaned
    .replace(/(?:#|\b(?:ste|suite|unit|apt|apartment|fl|floor|bldg|building)\b\.?)\s*[A-Za-z0-9-]+/gi, " ")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ");

  const tokens = withoutUnit
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => STREET_ABBREV[t] ?? t);

  const coreTokens = streetNumber
    ? tokens.filter((t, idx) => !(idx === 0 && t === streetNumber))
    : tokens;

  return {
    streetNumber,
    streetCore: coreTokens.length > 0 ? coreTokens.join(" ") : null,
  };
}

export function normalizeAddress(raw?: string | null, countryCode?: string | null): NormalizedAddress | null {
  const cleaned = cleanRawAddress(raw);
  if (!cleaned) return null;

  const cc = (countryCode || "").trim().toUpperCase() || null;

  let postalCode: string | null = null;
  let state: string | null = null;
  let city: string | null = null;

  const parts = cleaned.split(",").map((p) => p.trim()).filter(Boolean);

  // Extract postal code (prefer right-most segments so street numbers like "11706 Moorpark" are never mistaken for ZIP)
  const tailText = parts.length >= 2 ? parts.slice(1).join(", ") : cleaned;

  const caMatch = tailText.match(CA_POSTAL_RE);
  const ukMatch = tailText.match(UK_POSTAL_RE);
  if (cc === "CA" && caMatch) {
    postalCode = `${caMatch[1].toUpperCase()} ${caMatch[2].toUpperCase()}`;
  } else if (cc === "GB" && ukMatch) {
    postalCode = ukMatch[1].toUpperCase().replace(/\s+/, " ");
  } else {
    // Check US State + ZIP pattern first (highest precision)
    const stateZipMatch = tailText.match(/\b([A-Z]{2})\s+(\d{5})(?:-\d{4})?\b/);
    if (stateZipMatch && US_STATE_CODES.has(stateZipMatch[1])) {
      state = stateZipMatch[1];
      postalCode = stateZipMatch[2];
    } else if (parts.length >= 2) {
      const zipMatch = tailText.match(US_ZIP_RE);
      if (zipMatch) postalCode = zipMatch[1];
    }
    if (!postalCode && caMatch) {
      postalCode = `${caMatch[1].toUpperCase()} ${caMatch[2].toUpperCase()}`;
    } else if (!postalCode && ukMatch) {
      postalCode = ukMatch[1].toUpperCase().replace(/\s+/, " ");
    }
  }

  // Extract state & city from comma-separated parts
  if (parts.length >= 2) {
    for (let i = parts.length - 1; i >= 1; i--) {
      const seg = parts[i];
      if (/^(?:usa|united states|us|canada|ca|uk|united kingdom)$/i.test(seg)) {
        continue;
      }
      if (!state) {
        const stMatch = seg.match(/\b([A-Z]{2})\b/);
        if (stMatch && US_STATE_CODES.has(stMatch[1])) {
          state = stMatch[1];
          // Check if city is in the same segment before state (e.g. "Los Angeles CA 90025")
          const beforeState = seg.slice(0, stMatch.index).trim();
          if (beforeState && !/\d/.test(beforeState)) {
            city = beforeState.toLowerCase();
          } else if (i >= 2) {
            const prev = parts[i - 1].trim();
            if (prev && !/^\d/.test(prev)) {
              city = prev.toLowerCase();
            }
          }
          continue;
        }
      }
      if (!city && !/\d/.test(seg) && seg.length >= 2) {
        city = seg.toLowerCase();
      }
    }
  }

  // Street segment is typically the segment starting with digits (or parts[0]).
  // Never fall back to a state+ZIP segment (e.g. "TX 77056") as the street segment!
  const isStateZipSegment = (seg: string) =>
    Boolean(postalCode && seg.includes(postalCode) && /\b[A-Z]{2}\s+\d{5}\b/.test(seg));
  const nonZipParts = parts.filter((p) => !isStateZipSegment(p));
  const streetSegment =
    nonZipParts.find((p) => /^\d+[A-Za-z]?\s+/.test(p)) ??
    nonZipParts.find((p) => /\b\d+\b/.test(p)) ??
    nonZipParts[0] ??
    "";
  const parsedStreet = streetSegment ? canonicalizeStreetCore(streetSegment) : { streetNumber: null, streetCore: null };
  const streetNumber =
    parsedStreet.streetNumber && parsedStreet.streetNumber !== postalCode?.toLowerCase()
      ? parsedStreet.streetNumber
      : null;
  const streetCore = parsedStreet.streetCore;

  const normParts = [streetNumber, streetCore, city, state?.toLowerCase(), postalCode?.toLowerCase()].filter(Boolean);
  return {
    raw: cleaned,
    normalized: normParts.join(" | ") || cleaned.toLowerCase(),
    streetNumber,
    streetCore,
    city,
    state,
    postalCode,
    countryHint: cc,
  };
}

function streetsCompatible(a: NormalizedAddress, b: NormalizedAddress): boolean {
  if (a.streetNumber && b.streetNumber && a.streetNumber !== b.streetNumber) {
    return false;
  }
  if (a.streetCore && b.streetCore) {
    if (a.streetCore === b.streetCore) return true;
    const aTokens = new Set(a.streetCore.split(" ").filter((t) => t.length >= 3));
    const bTokens = new Set(b.streetCore.split(" ").filter((t) => t.length >= 3));
    for (const t of aTokens) {
      if (bTokens.has(t)) return true;
    }
    return false;
  }
  return Boolean(a.streetNumber && b.streetNumber && a.streetNumber === b.streetNumber);
}

/**
 * Compares the candidate's Google Maps address against website-extracted
 * addresses and (optionally) a previously stored `businesses.address`.
 */
export function verifyAddressConsistency(params: {
  mapsAddress?: string | null;
  websiteAddresses?: string[] | null;
  storedAddress?: string | null;
  countryCode?: string | null;
  isMultiLocationHint?: boolean;
}): AddressVerificationEvidence {
  const mapsNorm = normalizeAddress(params.mapsAddress, params.countryCode);
  const storedNorm = normalizeAddress(params.storedAddress, params.countryCode);

  const webNorms: NormalizedAddress[] = [];
  const seenWeb = new Set<string>();
  for (const raw of params.websiteAddresses ?? []) {
    const n = normalizeAddress(raw, params.countryCode);
    if (!n) continue;
    // Detect malformed phone-tail/year-prefixed duplicate of an already-seen street
    // (e.g. "7048 2791 W 5th St, Brooklyn, NY 11224" alongside "2791 W 5th St, Brooklyn, NY 11224").
    const isPrefixedDuplicate = webNorms.some(
      (existing) =>
        Boolean(existing.postalCode && n.postalCode && existing.postalCode === n.postalCode) &&
        Boolean(existing.streetNumber && n.streetCore && n.streetCore.includes(existing.streetNumber)) &&
        Boolean(existing.streetCore && n.streetCore && n.streetCore.includes(existing.streetCore)),
    );
    if (isPrefixedDuplicate) continue;

    const key = `${n.streetNumber ?? ""}|${n.postalCode ?? ""}|${n.city ?? ""}`;
    if (!seenWeb.has(key)) {
      seenWeb.add(key);
      webNorms.push(n);
    }
  }

  const distinctWebZips = new Set(webNorms.map((w) => w.postalCode).filter(Boolean));
  const distinctWebStreets = new Set(
    webNorms.map((w) => (w.streetNumber ? `${w.streetNumber}:${w.postalCode ?? ""}` : null)).filter(Boolean),
  );
  const isMultiLocationWebsite =
    Boolean(params.isMultiLocationHint) ||
    distinctWebZips.size >= 2 ||
    distinctWebStreets.size >= 2;

  if (!mapsNorm) {
    return {
      channel: "address",
      value: null,
      normalizedValue: null,
      source: null,
      status: "invalid",
      confidence: 0,
      reason: "missing_maps_address",
      details: {
        mapsAddress: null,
        websiteAddresses: webNorms,
        storedAddress: storedNorm,
        isMultiLocationWebsite,
        zipMatch: null,
        cityMatch: null,
        stateMatch: null,
        streetNumberMatch: null,
      },
    };
  }

  // 1. Detect stored-record vs newly-discovered Maps branch conflict
  //    (e.g. legacy merged row "605 2nd Ave, NY 10016" vs "2541 Broadway, NY 10025").
  if (storedNorm) {
    const zipDiff =
      Boolean(mapsNorm.postalCode && storedNorm.postalCode && mapsNorm.postalCode !== storedNorm.postalCode);
    const streetNumDiff =
      Boolean(mapsNorm.streetNumber && storedNorm.streetNumber && mapsNorm.streetNumber !== storedNorm.streetNumber);
    if (zipDiff && streetNumDiff) {
      return {
        channel: "address",
        value: mapsNorm.raw,
        normalizedValue: mapsNorm.normalized,
        source: "google_maps",
        status: "conflicting",
        confidence: 20,
        reason: "stored_vs_maps_branch_address_conflict",
        details: {
          mapsAddress: mapsNorm,
          websiteAddresses: webNorms,
          storedAddress: storedNorm,
          isMultiLocationWebsite,
          zipMatch: false,
          cityMatch: mapsNorm.city && storedNorm.city ? mapsNorm.city === storedNorm.city : null,
          stateMatch: mapsNorm.state && storedNorm.state ? mapsNorm.state === storedNorm.state : null,
          streetNumberMatch: false,
        },
      };
    }
  }

  // 2. Compare Maps address against website-extracted addresses (if any)
  if (webNorms.length > 0) {
    // Check if any website address matches this Maps branch
    let bestZipMatch = false;
    let bestCityMatch = false;
    let bestStateMatch = false;
    let bestStreetMatch = false;

    for (const w of webNorms) {
      const zm = Boolean(mapsNorm.postalCode && w.postalCode && mapsNorm.postalCode === w.postalCode);
      const cm = Boolean(mapsNorm.city && w.city && mapsNorm.city === w.city);
      const sm = Boolean(mapsNorm.state && w.state && mapsNorm.state === w.state);
      const stm = streetsCompatible(mapsNorm, w);
      if (zm) bestZipMatch = true;
      if (cm) bestCityMatch = true;
      if (sm) bestStateMatch = true;
      if (stm) bestStreetMatch = true;

      if (zm && stm) {
        return {
          channel: "address",
          value: mapsNorm.raw,
          normalizedValue: mapsNorm.normalized,
          source: "google_maps+website",
          status: "verified",
          confidence: 95,
          reason: isMultiLocationWebsite ? "multi_location_branch_address_matched" : "maps_and_website_address_match",
          details: {
            mapsAddress: mapsNorm,
            websiteAddresses: webNorms,
            storedAddress: storedNorm,
            isMultiLocationWebsite,
            zipMatch: true,
            cityMatch: cm || null,
            stateMatch: sm || null,
            streetNumberMatch: true,
          },
        };
      }
    }

    // On a single-location website, same ZIP with explicitly different street
    // numbers (e.g. Maps "200 W 15th St, NY 10011" vs site "77 W 15th St, NY 10011")
    // is a concrete branch/relocation conflict — NEVER mark it verified!
    const singleWebForStreetCheck = !isMultiLocationWebsite ? webNorms[0] : null;
    const hasSameZipStreetConflict = Boolean(
      singleWebForStreetCheck &&
        bestZipMatch &&
        !bestStreetMatch &&
        mapsNorm.streetNumber &&
        singleWebForStreetCheck.streetNumber &&
        mapsNorm.streetNumber !== singleWebForStreetCheck.streetNumber,
    );

    if (hasSameZipStreetConflict && singleWebForStreetCheck) {
      return {
        channel: "address",
        value: mapsNorm.raw,
        normalizedValue: mapsNorm.normalized,
        source: "google_maps",
        status: "conflicting",
        confidence: 30,
        reason: `address_street_conflict:${mapsNorm.streetNumber}_vs_${singleWebForStreetCheck.streetNumber}`,
        details: {
          mapsAddress: mapsNorm,
          websiteAddresses: webNorms,
          storedAddress: storedNorm,
          isMultiLocationWebsite: false,
          zipMatch: true,
          cityMatch: bestCityMatch || null,
          stateMatch: bestStateMatch || null,
          streetNumberMatch: false,
        },
      };
    }

    if (bestZipMatch || (bestStreetMatch && (bestCityMatch || bestStateMatch))) {
      return {
        channel: "address",
        value: mapsNorm.raw,
        normalizedValue: mapsNorm.normalized,
        source: "google_maps+website",
        status: "verified",
        confidence: 90,
        reason: isMultiLocationWebsite ? "multi_location_zip_matched" : "maps_and_website_zip_or_street_match",
        details: {
          mapsAddress: mapsNorm,
          websiteAddresses: webNorms,
          storedAddress: storedNorm,
          isMultiLocationWebsite,
          zipMatch: bestZipMatch,
          cityMatch: bestCityMatch || null,
          stateMatch: bestStateMatch || null,
          streetNumberMatch: bestStreetMatch,
        },
      };
    }

    // No direct branch match on website: distinguish multi-location brand site
    // (where homepage lists headquarters or other branches) from a single-location
    // site with a genuinely conflicting ZIP/city/state.
    if (isMultiLocationWebsite) {
      return {
        channel: "address",
        value: mapsNorm.raw,
        normalizedValue: mapsNorm.normalized,
        source: "google_maps",
        status: "partially_verified",
        confidence: 70,
        reason: "multi_location_site_branch_unlisted",
        details: {
          mapsAddress: mapsNorm,
          websiteAddresses: webNorms,
          storedAddress: storedNorm,
          isMultiLocationWebsite: true,
          zipMatch: false,
          cityMatch: bestCityMatch || null,
          stateMatch: bestStateMatch || null,
          streetNumberMatch: false,
        },
      };
    }

    // Single-location website has a concrete ZIP or state/city that disagrees with Maps
    const singleWeb = webNorms[0];
    const hasZipConflict = Boolean(mapsNorm.postalCode && singleWeb.postalCode && mapsNorm.postalCode !== singleWeb.postalCode);
    const hasStateConflict = Boolean(mapsNorm.state && singleWeb.state && mapsNorm.state !== singleWeb.state);
    const hasCityConflict = Boolean(mapsNorm.city && singleWeb.city && mapsNorm.city !== singleWeb.city);

    if (hasZipConflict || hasStateConflict) {
      return {
        channel: "address",
        value: mapsNorm.raw,
        normalizedValue: mapsNorm.normalized,
        source: "google_maps",
        status: "conflicting",
        confidence: 20,
        reason: hasStateConflict
          ? `address_state_conflict:${mapsNorm.state}_vs_${singleWeb.state}`
          : `address_zip_conflict:${mapsNorm.postalCode}_vs_${singleWeb.postalCode}`,
        details: {
          mapsAddress: mapsNorm,
          websiteAddresses: webNorms,
          storedAddress: storedNorm,
          isMultiLocationWebsite: false,
          zipMatch: hasZipConflict ? false : null,
          cityMatch: hasCityConflict ? false : bestCityMatch || null,
          stateMatch: hasStateConflict ? false : bestStateMatch || null,
          streetNumberMatch: bestStreetMatch,
        },
      };
    }
  }

  // 3. Maps address only (no website address available to cross-check)
  const isCompleteMapsAddress = Boolean(mapsNorm.streetNumber && (mapsNorm.postalCode || (mapsNorm.city && mapsNorm.state)));
  return {
    channel: "address",
    value: mapsNorm.raw,
    normalizedValue: mapsNorm.normalized,
    source: "google_maps",
    status: isCompleteMapsAddress ? "partially_verified" : "unverified",
    confidence: isCompleteMapsAddress ? 80 : 55,
    reason: isCompleteMapsAddress ? "maps_address_only" : "incomplete_maps_address",
    details: {
      mapsAddress: mapsNorm,
      websiteAddresses: webNorms,
      storedAddress: storedNorm,
      isMultiLocationWebsite,
      zipMatch: null,
      cityMatch: null,
      stateMatch: null,
      streetNumberMatch: null,
    },
  };
}
