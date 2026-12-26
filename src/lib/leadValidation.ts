/**
 * ROOT CAUSE this fixes: scraped data was trusted unconditionally.
 * `discoverJob.ts` / `poolExpandJob.ts` called `deliverLead()` on every
 * engine result with no format/sanity checking. The Python engine already
 * has its own extraction-time blocklists (utils/parsing.py:
 * `_EMAIL_BLOCKLIST_PREFIXES`, `_PHONE_BLOCKLIST`) and dedup
 * (storage/dedup.py, plus `businesses.fingerprints` overlap in
 * deliverLead.ts) — this is a second, independent gate on the TS side, at
 * the point of delivery, so a lead can't reach a user's CRM with obviously
 * broken data regardless of which extraction path produced it.
 *
 * Checks performed (deliberately conservative — reject only what's
 * unambiguously bad, since a false rejection silently shrinks the pool):
 *   - email: well-formed address syntax, not a placeholder domain/local-part
 *   - phone: digit count in a plausible international range
 *   - website: syntactically a URL (http/https)
 *   - instagram: syntactically an instagram.com profile URL
 *   - name: must be present (an empty name is a broken extraction, not a
 *     real business)
 *
 * Global-pool duplicate detection and website-reachability are handled
 * upstream of this (fingerprint overlap in deliverLead.ts;
 * `site.reachable` in the Python pipeline's `_merge`, respectively) — this
 * module only covers format/placeholder validity, which is the one gate
 * that didn't exist anywhere yet.
 */

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

const PLACEHOLDER_EMAIL_LOCAL_PARTS = new Set([
  "test",
  "example",
  "someone",
  "user",
  "youremail",
  "your-email",
  "name",
  "firstname.lastname",
  "email",
  "placeholder",
  "sample",
  "yourname",
  "username",
  "johnconner",
  "john.conner",
  "johnconnor",
  "john.connor",
  "sarahconnor",
  "sarah.connor",
  "johndoe",
  "john.doe",
  "john_doe",
  "janedoe",
  "jane.doe",
  "jane_doe",
  "jdoe",
  "testuser",
  "fake",
  "asdf",
  "qwerty",
  "nobody",
  "noone",
  "anonymous",
]);

const CODE_KEYWORD_LOCAL_PARTS = new Set([
  "for",
  "var",
  "let",
  "const",
  "while",
  "switch",
  "typeof",
  "instanceof",
  "void",
  "delete",
  "throw",
  "catch",
  "finally",
  "function",
]);

const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "test.com",
  "domain.com",
  "dominio.com",
  "ejemplo.com",
  "beispiel.de",
  "exemple.fr",
  "email.com",
  "yourdomain.com",
  // Parity with utils/parsing.py::_PLACEHOLDER_EMAIL_DOMAINS: platform /
  // vendor addresses that are never the business's own mailbox.
  "placeholder.com",
  "sentry.io",
  "wixpress.com",
  "godaddy.com",
  "squarespace.com",
  "shopify.com",
  "wix.com",
  "mailchimp.com",
  "klaviyo.com",
  "sendgrid.net",
  "constantcontact.com",
  "hubspot.com",
  "amazonaws.com",
  "cloudflare.com",
  // Third-party ordering / hospitality SaaS widget domains
  "getsauce.com",
  "toasttab.com",
  "chownow.com",
  "olo.com",
  "getbento.com",
  "bentobox.com",
  "popmenu.com",
  "spoton.com",
  "clover.com",
  "squareup.com",
  "doordash.com",
  "ubereats.com",
  "grubhub.com",
  "postmates.com",
  "opentable.com",
  "resy.com",
  "yelp.com",
  "order.online",
  "slicelife.com",
  "menufy.com",
  "beyondmenu.com",
  "eatstreet.com",
  "owner.com",
  "spothopperapp.com",
  "spothopper.com",
  "schedulista.com",
  // Webfont foundries, font/theme designers, CMS/theme/library vendors & hosting platforms
  "qodeinteractive.com",
  "theme-fusion.com",
  "elegantthemes.com",
  "latofonts.com",
  "rfuenzalida.com",
  "micahrich.com",
  "fonts.google.com",
  "typekit.com",
  "myfonts.com",
  "monotype.com",
  "fontshare.com",
  "fontawesome.com",
  "wordpress.org",
  "wordpress.com",
  "elementor.com",
  "wpengine.com",
  "webflow.com",
  "weebly.com",
  "jimdo.com",
  "duda.co",
  "dudamobile.com",
  "secureserver.net",
  "bluehost.com",
  "siteground.com",
  "dreamhost.com",
  "namecheap.com",
  "gstatic.com",
  "googleapis.com",
  "jquery.com",
  "getbootstrap.com",
  "github.com",
  "gitlab.com",
  "npmjs.com",
  // Disposable email providers
  "mailinator.com",
  "guerrillamail.com",
  "tempmail.com",
  "10minutemail.com",
  "yopmail.com",
  "sharklasers.com",
  "throwaway.email",
  "trashmail.com",
  "dispostable.com",
  "getnada.com",
  "maildrop.cc",
  // Fictional / template / third-party aggregator & form-SaaS domains observed in production
  "sky.net",
  "mystore.com",
  "template.gift",
  "allsetnow.com",
  "gist-apps.com",
  "powerfulform.com",
  "jotform.com",
  "typeform.com",
  "wufoo.com",
  "formspree.io",
  "cognitoforms.com",
  "123formbuilder.com",
  "paperform.co",
  "tally.so",
  "fillout.com",
  "elfsight.com",
  "powr.io",
  "privy.com",
  "judgeme.com",
  "yotpo.com",
  "okendo.io",
  "stamped.io",
  "loox.io",
  "gorgias.com",
  "zendesk.com",
  "freshdesk.com",
  "intercom.io",
  "drift.com",
  "crisp.chat",
  "tawk.to",
  "tidio.co",
  "livechatinc.com",
]);

// Automated / system mailbox prefixes (parity with
// utils/parsing.py::_EMAIL_BLOCKLIST_PREFIXES).
const BLOCKED_EMAIL_PREFIXES = [
  "noreply@",
  "no-reply@",
  "donotreply@",
  "do-not-reply@",
  "wordpress@",
  "example@",
  "sentry@",
  "mailer-daemon@",
  "privacy@",
  "legal@",
  "abuse@",
  "webmaster@",
  "postmaster@",
  "newsletter@",
  "unsubscribe@",
  "subscriptions@",
  "bounce@",
  "daemon@",
  "spam@",
  "phishing@",
  "security@",
  "test@",
  "demo@",
  "hostmaster@",
  "admin@wordpress",
];

// File-name suffixes that look like a TLD ("logo@2x.png").
const ASSET_TLDS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "bmp",
  "tif",
  "tiff",
  "avif",
  "heic",
  "css",
  "js",
  "mjs",
  "map",
  "json",
  "xml",
  "html",
  "htm",
  "php",
  "asp",
  "aspx",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "mp3",
  "mp4",
  "webm",
  "mov",
  "avi",
  "wav",
  "pdf",
  "zip",
  "gz",
  "tar",
  "rar",
  "txt",
  "csv",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "exe",
  "dmg",
  "apk",
  "wasm",
  "md",
  "yml",
  "yaml",
  "ts",
  "tsx",
  "jsx",
  "scss",
  "less",
]);

// RFC 2606 / RFC 6761 reserved pseudo-TLDs and common 3+ letter English prose
// words that are NOT delegated IANA TLDs (e.g. scraped artifacts like "feel@home.the").
// Deliberately excludes all 2-letter ISO-3166 ccTLDs (.in, .it, .at, .no, .me, etc.)
// and all valid uncommon ICANN gTLDs (.coffee, .cafe, .church, .kitchen, .berlin, etc.).
const NON_IANA_PSEUDO_OR_PROSE_TLDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "your",
  "our",
  "not",
  "but",
  "are",
  "was",
  "were",
  "been",
  "have",
  "has",
  "had",
  "will",
  "would",
  "can",
  "could",
  "should",
  "into",
  "over",
  "under",
  "then",
  "than",
  "here",
  "there",
  "when",
  "where",
  "why",
  "how",
  "all",
  "any",
  "both",
  "each",
  "few",
  "more",
  "most",
  "other",
  "some",
  "such",
  "only",
  "own",
  "same",
  "too",
  "very",
  "just",
  "local",
  "localhost",
  "internal",
  "invalid",
  "lan",
  "home",
  "corp",
  "intranet",
  "localdomain",
  "arpa",
  "example",
  "test",
  "null",
  "undefined",
  "none",
  "true",
  "false",
  "mailto",
  "http",
  "https",
  "www",
  // Common TLD typos
  "come",
  "comm",
  "comv",
  "comn",
  "comb",
  "comx",
  "comc",
  "comd",
  "coms",
  "comk",
  "con",
  "cmo",
  "ocm",
  "coom",
  "ogr",
  "orgg",
  "nett",
  "ney",
  "invald",
  "locl",
  "domian",
  "gamil",
  "gmial",
  "yaho",
  "hotmal",
  "outlok",
  // JavaScript / DOM methods & identifiers scraped as TLDs (e.g. for@clone.removeattribute)
  "removeattribute",
  "setattribute",
  "getattribute",
  "addeventlistener",
  "queryselector",
  "queryselectorall",
  "getelementbyid",
  "createelement",
  "appendchild",
  "innerhtml",
  "outerhtml",
  "textcontent",
  "classlist",
  "preventdefault",
  "stoppropagation",
  "tostring",
  "valueof",
  "hasownproperty",
  "foreach",
  "indexof",
  "substring",
  "lowercase",
  "uppercase",
  "prototype",
  "constructor",
  "length",
  "function",
  "object",
  "string",
  "number",
  "boolean",
  "array",
  "promise",
  "async",
  "await",
  "return",
  "import",
  "export",
  "default",
  "module",
  "require",
  "window",
  "document",
  "console",
  "error",
  "event",
  "target",
  "currenttarget",
  "clone",
  "node",
  "element",
  "attribute",
  // Non-IANA typography/CSS/prose words scraped as pseudo-TLDs (e.g. feels@home.bold)
  "bold",
  "italic",
  "regular",
  "semibold",
  "extrabold",
  "underline",
  "serif",
  "sans",
  "mono",
  "inherit",
  "initial",
  "unset",
  "important",
  "solid",
  "dashed",
  "dotted",
  "inline",
  "block",
  "flex",
  "grid",
  "static",
  "fixed",
  "relative",
  "absolute",
  "sticky",
  "hidden",
  "visible",
  "hover",
  "focus",
  "visited",
  "disabled",
  "checked",
  "selected",
  "required",
  "readonly",
]);

/**
 * Structural checks shared by isValidEmail() and validateLead(): placeholder
 * local-parts/domains, system mailboxes, asset-file "TLDs", non-IANA prose/
 * pseudo-TLDs, malformed dot sequences, retina ("2x") labels and hash-like
 * local parts. Mirrors utils/parsing.py::is_valid_email so the Python engine
 * and this gateway agree on what a real mailbox is.
 */
function emailRejectionReason(email: string): string | null {
  const at = email.indexOf("@");
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length === 0 || local.length > 50) return "invalid_email_format";
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    return "invalid_email_format";
  }
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) {
    return "invalid_email_format";
  }
  if (PLACEHOLDER_EMAIL_LOCAL_PARTS.has(local)) return "placeholder_email";
  if (CODE_KEYWORD_LOCAL_PARTS.has(local)) return "invalid_email_format";
  if (BLOCKED_EMAIL_PREFIXES.some((p) => email.startsWith(p))) return "placeholder_email";
  for (const d of PLACEHOLDER_EMAIL_DOMAINS) {
    if (domain === d || domain.endsWith("." + d)) return "placeholder_email";
  }
  const labels = domain.split(".");
  if (labels.length < 2) return "invalid_email_format";
  if (labels.some((l) => !l || l.startsWith("-") || l.endsWith("-"))) return "invalid_email_format";
  const tld = labels[labels.length - 1];
  if (tld.length < 2 || tld.length > 24 || !/^[a-z]+$/.test(tld)) return "invalid_email_format";
  if (ASSET_TLDS.has(tld)) return "invalid_email_format";
  if (NON_IANA_PSEUDO_OR_PROSE_TLDS.has(tld)) return "invalid_email_format";
  if (labels.some((l) => /^\d+x$/.test(l))) return "invalid_email_format";
  if (/^[0-9a-f]{24,}$/.test(local)) return "invalid_email_format";
  // Reject pure-numeric local parts (e.g. 000@wakefern.com)
  if (/^\d+$/.test(local)) return "invalid_email_format";
  // Reject malformed JSON Unicode escape prefixes (e.g. u003cfundraising@jenis.com)
  if (/^u00[0-9a-f]{2}/i.test(local)) return "invalid_email_format";
  return null;
}

const PLACEHOLDER_PHONE_RE = /^(\d)\1+$/; // e.g. "0000000000", "1111111111"
const BLOCKED_PHONE_DIGITS = new Set([
  "1234567890",
  "0123456789",
  "9876543210",
  "123456789",
  "1234567",
  "5555555555",
]);

const INTL_CALLING_CODE_NATIONAL_LENGTHS: Array<[string, number, number]> = [
  ["971", 9, 9],
  ["966", 9, 9],
  ["90", 10, 10],
  ["81", 9, 10],
  ["61", 9, 9],
  ["55", 10, 11],
  ["52", 10, 10],
  ["49", 10, 11],
  ["44", 9, 10],
  ["39", 9, 11],
  ["34", 9, 9],
  ["33", 9, 9],
  ["20", 9, 10],
  ["91", 10, 10],
];

export type LeadValidationCandidate = {
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  website?: string | null;
  instagram?: string | null;
};

export type LeadValidationResult = { valid: true } | { valid: false; reason: string };

function digitsOnly(v: string): string {
  return v.replace(/\D/g, "");
}

/**
 * Per-field checks, factored out of validateLead() so callers that need to
 * validate ONE newly-observed field in isolation (e.g. enrichBusiness()
 * re-validating a just-crawled email/phone — see audit Broken #3) can drop
 * just that field on failure instead of failing an entire lead/business
 * that's otherwise fine. validateLead() below is just these applied
 * together, plus the whole-lead requirements (name, "has any channel").
 */
export function isValidEmail(value: string | null | undefined): boolean {
  const email = (value || "").trim().toLowerCase();
  if (!email) return false;
  if (!EMAIL_RE.test(email)) return false;
  return emailRejectionReason(email) === null;
}

const SEQUENTIAL_PHONE_SUFFIX_RE = /(?:012345678|12345678|23456789|98765432|87654321)/;

export function isValidPhone(value: string | null | undefined): boolean {
  const phone = (value || "").trim();
  if (!phone) return false;
  const digits = digitsOnly(phone);
  if (digits.length < 7 || digits.length > 15 || PLACEHOLDER_PHONE_RE.test(digits)) return false;
  if (BLOCKED_PHONE_DIGITS.has(digits) || SEQUENTIAL_PHONE_SUFFIX_RE.test(digits) || new Set(digits).size <= 2) return false;
  // Reject year-prefixed bare 7-9 digit numeric IDs/dates (e.g. 202610180, 202610140)
  if (!phone.startsWith("+") && digits.length <= 9 && /^(?:19|20)\d{5,7}$/.test(digits)) {
    return false;
  }
  // Enforce international calling code national lengths when explicitly prefixed (skip +1 to preserve country-agnostic fixtures; use isValidPhoneForCountry for US/CA)
  if (phone.startsWith("+") && !phone.startsWith("+1")) {
    for (const [cc, minLen, maxLen] of INTL_CALLING_CODE_NATIONAL_LENGTHS) {
      if (digits.startsWith(cc)) {
        const nat = digits.slice(cc.length).replace(/^0/, "");
        if (nat.length < minLen || nat.length > maxLen) return false;
        break;
      }
    }
  }
  return true;
}

/**
 * Normalize a valid phone into canonical E.164 / NANP display format,
 * returning null if invalid. Preserves raw input if caller wants both.
 */
export function normalizePhone(
  value: string | null | undefined,
  countryCode?: string | null,
): string | null {
  if (!isValidPhoneForCountry(value, countryCode)) return null;
  const raw = (value || "").trim();
  const digits = digitsOnly(raw);
  const cc = (countryCode || "").trim().toUpperCase();
  if ((cc === "US" || cc === "CA" || raw.startsWith("+1")) && (digits.length === 10 || (digits.length === 11 && digits.startsWith("1")))) {
    const d10 = digits.slice(-10);
    return `+1 (${d10.slice(0, 3)}) ${d10.slice(3, 6)}-${d10.slice(6)}`;
  }
  if (raw.startsWith("+")) return `+${digits}`;
  if (raw.startsWith("00")) return `+${digits.slice(2)}`;
  return raw.replace(/\s+/g, " ");
}

/**
 * Country-aware phone validation. Preserves `isValidPhone` global checks, and
 * when `countryCode` is a NANP country ("US" or "CA"), enforces valid 10-digit
 * NANP structure (or 11-digit with leading country code `1`) so non-US
 * numbers like `+44760526520520` or `+95123456789` are rejected early.
 */
export function isValidPhoneForCountry(
  value: string | null | undefined,
  countryCode?: string | null,
): boolean {
  if (!isValidPhone(value)) return false;
  const cc = (countryCode || "").trim().toUpperCase();
  if (cc !== "US" && cc !== "CA") return true;

  const digits = digitsOnly((value || "").trim());
  let national10: string | null = null;
  if (digits.length === 10) {
    national10 = digits;
  } else if (digits.length === 11 && digits.startsWith("1")) {
    national10 = digits.slice(1);
  } else if (digits.length === 13 && digits.startsWith("001")) {
    national10 = digits.slice(3);
  }
  if (!national10 || national10.length !== 10) return false;
  // NANP: area code (NPA) and central office (NXX) cannot start with 0 or 1
  if (national10[0] === "0" || national10[0] === "1") return false;
  if (national10[3] === "0" || national10[3] === "1") return false;
  // Reject classic NANP fictional 555-1234 (e.g. +1 (212) 555-1234)
  if (national10.slice(3) === "5551234") return false;
  return true;
}

export function isValidWebsite(value: string | null | undefined): boolean {
  const website = (value || "").trim();
  if (!website) return false;
  return /^https?:\/\/[^\s]+\.[^\s]{2,}/i.test(website);
}

import { normalizeInstagram } from "./instagram.js";

export function isValidInstagram(value: string | null | undefined): boolean {
  return normalizeInstagram(value) !== null;
}

export function validateLead(lead: LeadValidationCandidate): LeadValidationResult {
  if (!lead.name || !lead.name.trim()) {
    return { valid: false, reason: "missing_name" };
  }

  const email = (lead.email || "").trim().toLowerCase();
  if (email) {
    if (!EMAIL_RE.test(email)) {
      return { valid: false, reason: "invalid_email_format" };
    }
    const reason = emailRejectionReason(email);
    if (reason) {
      return { valid: false, reason };
    }
  }

  const phone = (lead.phone || "").trim();
  if (phone && !isValidPhone(phone)) {
    return { valid: false, reason: "invalid_phone_format" };
  }

  const website = (lead.website || "").trim();
  if (website && !isValidWebsite(website)) {
    return { valid: false, reason: "invalid_website_format" };
  }

  const instagram = (lead.instagram || "").trim();
  if (instagram && !isValidInstagram(instagram)) {
    return { valid: false, reason: "invalid_instagram_format" };
  }

  // At least one usable contact/presence channel, or there's nothing an
  // outreach flow could ever do with this lead.
  if (!email && !phone && !website && !instagram) {
    return { valid: false, reason: "no_usable_channel" };
  }

  return { valid: true };
}

/**
 * Optional-channel sanitation. A malformed OPTIONAL contact value (a junk
 * email, a non-profile Instagram link, a bad phone) used to make
 * validateLead() reject the WHOLE lead even when the business had other
 * perfectly good channels. This drops each invalid contact field in place
 * (email/phone/instagram/website -> "" and the emails/phones arrays are
 * filtered to valid entries) so that:
 *   - an invalid value can never satisfy a requested channel
 *     (channelsSatisfied() sees it as missing), and
 *   - a lead is only rejected when it genuinely has no name or no usable
 *     channel left (validateLead's own whole-lead rules).
 * Valid values are never altered, and nothing is invented. Returns the
 * names of the fields that were dropped (for logging).
 */
export function sanitizeLeadContacts(
  lead: {
    email?: string | null;
    phone?: string | null;
    website?: string | null;
    instagram?: string | null;
    emails?: Array<string | { email: string }> | null;
    phones?: string[] | null;
  },
  countryCode?: string | null,
): string[] {
  const dropped: string[] = [];
  const email = (lead.email || "").trim();
  if (email && !isValidEmail(email)) {
    lead.email = "";
    dropped.push("email");
  }
  const phone = (lead.phone || "").trim();
  if (phone && !isValidPhoneForCountry(phone, countryCode)) {
    lead.phone = "";
    dropped.push("phone");
  }
  const website = (lead.website || "").trim();
  if (website && !isValidWebsite(website)) {
    lead.website = "";
    dropped.push("website");
  }
  const instagram = (lead.instagram || "").trim();
  if (instagram && !isValidInstagram(instagram)) {
    lead.instagram = "";
    dropped.push("instagram");
  }
  if (Array.isArray(lead.emails)) {
    lead.emails = lead.emails.filter((e) => isValidEmail(typeof e === "string" ? e : e?.email));
  }
  if (Array.isArray(lead.phones)) {
    lead.phones = lead.phones.filter((p) => isValidPhoneForCountry(p, countryCode));
  }
  return dropped;
}
