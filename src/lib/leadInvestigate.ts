import { URL } from "node:url";
import { validateImapHost } from "./inboxHostValidator.js";

export interface WebsiteSnapshot {
  checked: boolean;
  reachable?: boolean;
  url: string | null;
  finalUrl: string | null;
  statusCode: number | null;
  https: boolean;
  title: string | null;
  metaDescription: string | null;
  cmsOrTech: string[];
  ecommerceTools?: string[];
  bookingTools: string[];
  analyticsTools: string[];
  emailsFound: string[];
  socialLinks: string[];
  ownerHints: string[];
  hasContactForm: boolean;
  contactFormUrl?: string | null;
  hasContactLink?: boolean;
  hasMobileViewport: boolean;
  heroHeadline?: string | null;
  subHeadlines?: string[];
  ctaLabels?: string[];
  detectedLocationCount?: number | null;
  brokenLinks?: string[];
  hasVideoOrMedia?: boolean;
  imageCount?: number;
  copyrightYear?: number | null;
  htmlTextLength?: number;
  isJsShell?: boolean;
  wafBlocked?: boolean;
  error: string | null;
}

export interface LeadInvestigationContext {
  lead: {
    id: number;
    businessName: string;
    niche: string | null;
    location: string | null;
    website: string | null;
    email: string | null;
    phone: string | null;
    instagramHandle: string | null;
    linkedinHandle: string | null;
    opportunityScore: number | null;
    status: string;
    igFollowers: string | null;
    igBio: string | null;
    igLastPost: string | null;
  };
  business: {
    id: string;
    category: string | null;
    address: string | null;
    website: string | null;
    email: string | null;
    phone: string | null;
    instagram: string | null;
    facebook: string | null;
    linkedin: string | null;
    reviewsCount: number | null;
    reviewsRating: number | null;
    hasPhotos: boolean | null;
    websiteIsWeak: boolean | null;
    sslValid: boolean | null;
    loadTimeMs: number | null;
    seo: unknown;
    blog: unknown;
    confidence: number | null;
    lastVerifiedAt: string | null;
    isDisqualified: boolean;
    disqualifyReason: string | null;
    signals: Record<string, unknown>;
  } | null;
  healthScore: {
    score: number;
    breakdown: Record<string, unknown> | null;
  } | null;
  explanation: {
    score: number;
    summary: string;
    reasons: Array<{ reason?: string; label?: string; detail?: string; component?: string; weight?: number }>;
  } | null;
  recentActivitySummary: string[];
  websiteSnapshot: WebsiteSnapshot;
}

export interface InvestigateLeadResult {
  question: string;
  answer: string;
  mode: "ai" | "verified_data";
  confidence: "high" | "medium" | "low";
  evidence: string[];
  gaps: string[];
  websiteSnapshot: WebsiteSnapshot;
  checkedAt: string;
}

const MAX_HTML_BYTES = 350_000;
const FETCH_TIMEOUT_MS = 4_500;
const MAX_REDIRECTS = 2;

function emptySnapshot(url: string | null, error: string | null = null): WebsiteSnapshot {
  return {
    checked: false,
    reachable: false,
    url,
    finalUrl: null,
    statusCode: null,
    https: Boolean(url && url.startsWith("https://")),
    title: null,
    metaDescription: null,
    cmsOrTech: [],
    ecommerceTools: [],
    bookingTools: [],
    analyticsTools: [],
    emailsFound: [],
    socialLinks: [],
    ownerHints: [],
    hasContactForm: false,
    contactFormUrl: null,
    hasContactLink: false,
    hasMobileViewport: false,
    heroHeadline: null,
    subHeadlines: [],
    ctaLabels: [],
    detectedLocationCount: null,
    brokenLinks: [],
    hasVideoOrMedia: false,
    imageCount: 0,
    copyrightYear: null,
    htmlTextLength: 0,
    isJsShell: false,
    wafBlocked: false,
    error,
  };
}

export function normalizeWebsiteUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&#0*38;|&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;|&#8220;|&#8221;|&ldquo;|&rdquo;/gi, '"')
    .replace(/&#39;|&#8217;|&rsquo;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function stripInlineCodeAndTags(fragment: string): string {
  return decodeHtmlEntities(
    fragment
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );
}

export function extractWebsiteSignalsFromHtml(html: string, finalUrl: string, statusCode: number): WebsiteSnapshot {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).slice(0, 160) : null;

  const metaDescMatch =
    html.match(/<meta\b[^>]*name=["']description["'][^>]*content=["']([\s\S]*?)["'][^>]*>/i) ||
    html.match(/<meta\b[^>]*content=["']([\s\S]*?)["'][^>]*name=["']description["'][^>]*>/i);
  const metaDescription = metaDescMatch ? decodeHtmlEntities(metaDescMatch[1]).slice(0, 260) : null;

  const cmsOrTech: string[] = [];
  const addTech = (label: string, test: boolean) => {
    if (test && !cmsOrTech.includes(label)) cmsOrTech.push(label);
  };
  addTech("WordPress", /wp-content\/|wp-includes\/|<meta[^>]+generator[^>]+WordPress/i.test(html));
  addTech("Shopify", /cdn\.shopify\.com|Shopify\.theme/i.test(html));
  addTech("Wix", /wixstatic\.com|wix\.com\/|X-Wix-/i.test(html));
  addTech("Squarespace", /static1\.squarespace\.com|squarespace-cdn\.com/i.test(html));
  addTech("Webflow", /website-files\.com|data-wf-site|webflow\.com/i.test(html));
  addTech("Framer", /framerusercontent\.com|framer\.com/i.test(html));
  addTech("Next.js", /__NEXT_DATA__|\/_next\/static\//i.test(html));
  addTech("Elementor", /elementor/i.test(html));
  addTech("WooCommerce", /woocommerce|wc-blocks|wp-content\/plugins\/woocommerce/i.test(html));
  addTech("Square", /squareup\.com|square\.site|weebly\.com\/store/i.test(html));
  addTech("Toast", /toasttab\.com|order\.toasttab\.com/i.test(html));

  const ecommerceTools: string[] = [];
  const addEcommerce = (label: string, test: boolean) => {
    if (test && !ecommerceTools.includes(label)) ecommerceTools.push(label);
  };
  const hasOrderingHrefOrSrc = (pattern: RegExp): boolean => {
    if (pattern.test(finalUrl)) return true;
    const attrMatches = html.matchAll(/<(?:a|iframe|script|form)\b[^>]*\b(?:href|src|action)\s*=\s*["']([^"']+)["']/gi);
    for (const m of attrMatches) {
      if (m[1] && pattern.test(m[1])) return true;
    }
    return false;
  };
  addEcommerce("Shopify", /cdn\.shopify\.com|Shopify\.theme|myshopify\.com/i.test(html));
  addEcommerce("WooCommerce", /woocommerce|wc-blocks|wc-add-to-cart/i.test(html));
  addEcommerce("Square Online", /square\.site|squareup\.com\/(?:store|online|market)|checkout\.square\.site/i.test(html));
  addEcommerce("Toast", hasOrderingHrefOrSrc(/toasttab\.com\/(?:online|restaurants|local)|order\.toasttab\.com/i));
  addEcommerce("Allset", hasOrderingHrefOrSrc(/allsetnow\.com\/(?:restaurant|store|p|menu|order)/i));
  addEcommerce("Clover", hasOrderingHrefOrSrc(/clover\.com\/online-ordering/i));
  addEcommerce("Olo", hasOrderingHrefOrSrc(/(?:^|\/\/)(?:order\.)?olo\.com\//i));
  addEcommerce("ChowNow", hasOrderingHrefOrSrc(/chownow\.com\/(?:order|direct)/i));
  addEcommerce("BentoBox", /getbento\.com|bentobox/i.test(html));
  addEcommerce("Popmenu", /popmenu\.com/i.test(html));
  addEcommerce("DoorDash", hasOrderingHrefOrSrc(/order\.online\/(?:store|menu)|doordash\.com\/(?:store|restaurant|online-ordering)/i));
  addEcommerce("Uber Eats", hasOrderingHrefOrSrc(/ubereats\.com\/(?:store|restaurant)/i));
  addEcommerce("Grubhub", hasOrderingHrefOrSrc(/grubhub\.com\/(?:restaurant|delivery)/i));
  addEcommerce("Postmates", hasOrderingHrefOrSrc(/postmates\.com\/(?:store|merchant)/i));
  addEcommerce("Slice", hasOrderingHrefOrSrc(/slicelife\.com\/(?:restaurants|menu)/i));
  addEcommerce("Menufy", hasOrderingHrefOrSrc(/\.menufy\.com|menufy\.com\/order/i));
  addEcommerce("BigCommerce", /bigcommerce\.com|cdn11\.bigcommerce/i.test(html));
  addEcommerce("Joe Coffee / Odeko", hasOrderingHrefOrSrc(/joe\.coffee|odeko\.com/i));

  const bookingTools: string[] = [];
  const addBooking = (label: string, test: boolean) => {
    if (test && !bookingTools.includes(label)) bookingTools.push(label);
  };
  addBooking("Calendly", /calendly\.com/i.test(html));
  addBooking("Acuity Scheduling", /acuityscheduling\.com/i.test(html));
  addBooking("Booksy", /booksy\.com/i.test(html));
  addBooking("Mindbody", /mindbodyonline\.com/i.test(html));
  addBooking("Square Appointments", /squareup\.com\/appointments/i.test(html));
  addBooking("Fresha", /fresha\.com/i.test(html));
  addBooking("Vagaro", /vagaro\.com/i.test(html));
  addBooking("JaneApp", /janeapp\.com/i.test(html));
  addBooking("OpenTable", /opentable\.com/i.test(html));
  addBooking("Resy", /resy\.com|widgets\.resy\.com/i.test(html));
  addBooking("Tock", /exploretock\.com/i.test(html));
  addBooking("SevenRooms", /sevenrooms\.com/i.test(html));
  addBooking("Toast Tables", /tables\.toasttab\.com/i.test(html));
  addBooking("Yelp Reservations", /yelp\.com\/reservations/i.test(html));
  // Dental, healthcare, and appointment-service scheduling / patient portal integrations
  addBooking("Zocdoc", /zocdoc\.com/i.test(html));
  addBooking("NexHealth", /nexhealth\.com/i.test(html));
  addBooking("LocalMed", /localmed\.com/i.test(html));
  addBooking("Modento", /modento\.io/i.test(html));
  addBooking("Jarvis Analytics", /jarvisanalytics\.com/i.test(html));
  addBooking("Weave", /getweave\.com|weaveconnect\.com/i.test(html));
  addBooking("Oryx Dental", /myoryx\.com/i.test(html));
  addBooking("FlexBook", /flexbook\.me|flexdental\.co|flex\.dental/i.test(html));
  addBooking("RecallMax", /recallmax\.com/i.test(html));
  addBooking("Subscribili", /subscribili\.com\/appointments/i.test(html));
  addBooking("Simplifeye", /simplifeye\.co/i.test(html));
  addBooking("CareStack", /carestack\.com/i.test(html));
  addBooking("Curve Dental", /curveconnex\.com|curvedental\.com|curvehero\.com/i.test(html));
  addBooking("Open Dental", /patientviewer\.com|opendental\.com/i.test(html));
  addBooking("RevenueWell", /revenuewell\.com/i.test(html));
  addBooking("Solutionreach", /solutionreach\.com/i.test(html));
  addBooking("Dentrix", /dentrix\.com|henryscheinone\.com|patientengage\.com|ident\.ws/i.test(html));
  addBooking("Yapi", /yapicentral\.com|yapiapp\.com/i.test(html));
  addBooking("Adit", /adit\.com/i.test(html));
  addBooking("PatientPop / Tebra", /patientpop\.com|tebra\.com|kareo\.com/i.test(html));
  addBooking("PracticeMojo", /practicemojo\.com/i.test(html));
  addBooking("AllInOne Dental", /allinone\.dental/i.test(html));
  addBooking("Doctible", /doctible\.com/i.test(html));
  addBooking("Demandforce", /demandforce\.com/i.test(html));
  addBooking("Dental Intelligence", /dentalintel\.com|dentalintelligence\.com/i.test(html));
  addBooking("Lighthouse 360", /lh360\.com|lighthouse360\.com/i.test(html));
  addBooking("Sesame", /sesamecommunications\.com/i.test(html));
  addBooking("Opencare", /opencare\.com/i.test(html));
  addBooking("SimplePractice", /simplepractice\.com/i.test(html));
  addBooking("Phreesia", /phreesia\.com/i.test(html));
  addBooking("Klara", /klara\.com/i.test(html));
  addBooking("IntakeQ", /intakeq\.com/i.test(html));
  addBooking("Denticon", /denticon\.com|planetdds\.com/i.test(html));

  const analyticsTools: string[] = [];
  if (/googletagmanager\.com|gtag\(/i.test(html)) analyticsTools.push("Google Tag / Analytics");
  if (/connect\.facebook\.net\/.*fbevents\.js|fbq\(/i.test(html)) analyticsTools.push("Meta Pixel");
  if (/hotjar\.com/i.test(html)) analyticsTools.push("Hotjar");

  const emailMatches = Array.from(
    html.matchAll(/mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi),
  ).map((m) => m[1].toLowerCase());
  const emailsFound = Array.from(
    new Set(emailMatches.filter((e) => !/example\.com|sentry\.io|wixpress\.com/i.test(e))),
  ).slice(0, 3);

  const socialLinks: string[] = [];
  const socialPatterns = [
    /https?:\/\/(?:www\.)?instagram\.com\/[a-zA-Z0-9._-]+/gi,
    /https?:\/\/(?:www\.)?facebook\.com\/[a-zA-Z0-9._-]+/gi,
    /https?:\/\/(?:www\.)?linkedin\.com\/(?:company|in)\/[a-zA-Z0-9._-]+/gi,
  ];
  for (const pat of socialPatterns) {
    const match = html.match(pat);
    if (match && match[0] && !socialLinks.includes(match[0])) {
      socialLinks.push(match[0]);
    }
  }

  const ownerHints: string[] = [];
  const jsonLdBlocks = Array.from(
    html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi),
  );
  for (const block of jsonLdBlocks) {
    try {
      const parsed = JSON.parse(block[1]);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const founder = (item as any).founder ?? (item as any).author;
        const founderName =
          typeof founder === "string"
            ? founder
            : founder && typeof founder === "object" && typeof founder.name === "string"
              ? founder.name
              : null;
        if (founderName && founderName.trim().length >= 2 && founderName.trim().length <= 60) {
          ownerHints.push(`Schema founder/author: ${founderName.trim()}`);
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  const formMatches = Array.from(html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi));
  let hasContactForm = false;
  let contactFormUrl: string | null = null;
  for (const fm of formMatches) {
    const formAttrs = fm[1] || "";
    const formBody = fm[2] || "";
    const combined = `${formAttrs} ${formBody}`;
    if (/(?:email|message|contact|inquiry|inquire|catering|quote|phone|submit|textarea)/i.test(combined)) {
      hasContactForm = true;
      const actionMatch = formAttrs.match(/\baction\s*=\s*["']([^"']+)["']/i);
      if (actionMatch && actionMatch[1] && !actionMatch[1].startsWith("#") && !actionMatch[1].startsWith("javascript:")) {
        try {
          contactFormUrl = new URL(actionMatch[1].trim(), finalUrl).href;
        } catch {
          // Ignore invalid relative action
        }
      }
      if (!contactFormUrl) contactFormUrl = finalUrl;
      break;
    }
  }

  // Also detect embedded third-party intake/contact form iframes (JotForm, Typeform,
  // Formstack, HubSpot, CognitoForms, Wufoo, Paperform, LeadConnector/HighLevel widgets)
  if (!hasContactForm) {
    const iframeSrcMatches = html.matchAll(/<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi);
    for (const im of iframeSrcMatches) {
      const src = (im[1] || "").trim();
      if (
        /(?:jotform\.com|typeform\.com|formstack\.com|cognitoforms\.com|wufoo\.com|paperform\.co|hsforms\.net|widget\/form|fillout\.com|tally\.so)/i.test(
          src,
        )
      ) {
        hasContactForm = true;
        contactFormUrl = src;
        break;
      }
    }
  }

  let hasContactLink = false;
  const contactAnchorMatches = html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi);
  for (const am of contactAnchorMatches) {
    const attrs = am[1] || "";
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    const href = hrefMatch ? hrefMatch[1].trim() : "";
    const label = stripInlineCodeAndTags(am[2] || "");
    if (
      href &&
      !href.startsWith("javascript:") &&
      !href.startsWith("mailto:") &&
      !href.startsWith("tel:") &&
      (/(?:\/contact|\/contactus|\/contact_us|\/location-contact|\/inquir|\/get-in-touch|\/reach-us|\/catering|\/quote|\/events|#contact)/i.test(href) ||
        (!href.startsWith("#") && /\b(contact|inquire|inquiry|get in touch|catering|request a quote)\b/i.test(label)))
    ) {
      hasContactLink = true;
      if (!contactFormUrl && !href.startsWith("#")) {
        try {
          contactFormUrl = new URL(href, finalUrl).href;
        } catch {
          // Ignore malformed href
        }
      }
      break;
    }
  }

  const hasMobileViewport = /<meta\b[^>]*name=["']viewport["']/i.test(html);

  const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const rawH1 = h1Match ? stripInlineCodeAndTags(h1Match[1]) : "";
  const heroHeadline = rawH1 && rawH1.length >= 3 && rawH1.length <= 140 ? rawH1 : null;

  const subHeadlines: string[] = [];
  const h2Matches = html.matchAll(/<h[23]\b[^>]*>([\s\S]*?)<\/h[23]>/gi);
  for (const m of h2Matches) {
    const text = stripInlineCodeAndTags(m[1]);
    if (text.length >= 4 && text.length <= 90 && text !== heroHeadline && !subHeadlines.includes(text)) {
      subHeadlines.push(text);
      if (subHeadlines.length >= 4) break;
    }
  }

  const NAV_CHROME_LABEL_RE =
    /^(?:open\s+menu\s+close\s+menu|open\s+menu|close\s+menu|toggle\s+menu|toggle\s+navigation|menu\s+toggle|open\s+navigation|close\s+navigation|hamburger\s+toggle\s+menu|view\s+fullsize|view\s+full\s+size|skip\s+to\s+content|get|back\s+to\s+top|read\s+more|learn\s+more|view\s+all)$/i;
  const LOCATION_CTA_RE =
    /^(?:contact|visit|view|order|find|explore)?\s*(.+?)\s+location$/i;
  const GENERIC_LOCATION_PREFIX_RE = /^(?:your|our|a|the|this|my|select\s+a?|choose\s+a?|find\s+a?|nearest|store)$/i;
  const PRIORITY_CONVERSION_CTA_RE =
    /\b(order\s*online|order\s*now|order\s*ahead|order\s*pickup|order\s*delivery|order\s*food|start\s+(?:an?|your)\s+order|place\s+(?:an?|your)\s+order|pre-?order|shop\s*now|shop\s*online|view\s*cart|checkout|reserve|reservation|book\s*now|book\s*online|book\s+a\s+table|book\s+an?\s+(?:event|appointment|visit|consultation|complimentary\s+visit|free\s+appointment)|book\s+your\s+(?:stay|appointment|visit|free\s+appointment|[\w\s]{1,16}\s+visit)|book\s+appointment|book\s+at\s+\w+|schedule\s+(?:now|today|online|an?\s+(?:appointment|visit|consultation)|your\s+(?:appointment|visit|consultation)|appointment)|make\s+(?:an?\s+)?appointment|request\s+(?:an?\s+)?(?:appointment|consultation|visit)|appointment\s+request|patient\s+portal|get\s+a?\s*quote|request\s+a?\s*quote)\b|^(?:order|shop|store|cart|buy\s*now|book|reserve|appointments?)$/i;

  // Collect ALL meaningful CTAs first so high-intent ordering/booking signals
  // (e.g. CTA #7 "Place Your Order" on a multi-location site) are NEVER
  // discarded by display/storage caps.
  const priorityCtas: string[] = [];
  const otherCtas: string[] = [];
  const seenCtas = new Set<string>();
  const detectedLocationLabels = new Set<string>();
  const ctaMatches = html.matchAll(/<(button|a)\b([^>]*)>([\s\S]*?)<\/(?:button|a)>/gi);
  for (const m of ctaMatches) {
    const tag = (m[1] || "").toLowerCase();
    const attrs = m[2] || "";
    const label = stripInlineCodeAndTags(m[3] || "");
    if (!label || NAV_CHROME_LABEL_RE.test(label)) continue;

    // A "Book an Appointment" anchor that literally points to mailto: or tel:
    // is NOT an online self-serve booking CTA; skip adding it as a booking CTA.
    if (tag === "a") {
      const hm = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      const hrefVal = hm ? hm[1].trim().toLowerCase() : "";
      if (
        (hrefVal.startsWith("mailto:") || hrefVal.startsWith("tel:")) &&
        /\b(book|schedule|appoint|reserve)\b/i.test(label)
      ) {
        continue;
      }
    }

    // Track distinct named locations (e.g. "Contact Texas Ave Location", "Pasadena, TX Location")
    const locMatch = label.match(LOCATION_CTA_RE);
    if (locMatch && locMatch[1]) {
      const locPrefix = locMatch[1].trim().toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
      if (locPrefix.length >= 3 && !GENERIC_LOCATION_PREFIX_RE.test(locPrefix)) {
        detectedLocationLabels.add(locPrefix);
      }
    }

    if (
      label.length >= 3 &&
      label.length <= 48 &&
      /\b(book|order|schedule|shop|get|request|quote|menu|contact|call|buy|start|join|reserve|appointment|patient\s+portal|view|explore|location|place|pickup|delivery|cart|checkout)\b/i.test(label) &&
      !seenCtas.has(label)
    ) {
      seenCtas.add(label);
      if (PRIORITY_CONVERSION_CTA_RE.test(label)) {
        priorityCtas.push(label);
      } else {
        otherCtas.push(label);
      }
    }
  }
  // Preserve every priority ordering/booking CTA first, followed by remaining
  // meaningful CTAs (up to 20 total) so no ordering/booking signal is ever truncated.
  const ctaLabels = [...priorityCtas, ...otherCtas].slice(0, 20);
  const detectedLocationCount =
    detectedLocationLabels.size >= 2 ? detectedLocationLabels.size : null;

  const hasVideoOrMedia =
    /<video\b|youtube\.com\/embed|player\.vimeo\.com|tiktok\.com\/embed|instagram\.com\/reel|wistia\.com|loom\.com/i.test(
      html,
    );
  const imageCount = Array.from(html.matchAll(/<img\b/gi)).length;

  const brokenLinks: string[] = [];
  const HIGH_INTENT_CTA_RE =
    /^(?:(?:book|order|schedule|reserve)(?:\s+[a-zA-Z]{2,18}){1,3}|get\s+a?\s*quote|request\s+a?\s*quote|free\s+estimate|shop\s+now|buy\s+now)$/i;
  const JS_TRIGGER_ATTR_RE =
    /\b(?:onclick|data-toggle|data-bs-toggle|data-target|data-bs-target|data-modal|data-open|data-action|data-popup|data-wf-|aria-controls|aria-expanded|aria-haspopup|hx-get|hx-post|@click|x-on:click|role\s*=\s*["']button["'])\s*/i;
  const DEAD_PLACEHOLDER_HREF_RE =
    /^(?:https?:\/\/(?:localhost|127\.0\.0\.1|example\.com)\b|\/?(?:undefined|null|404)(?:[/?#]|$))/i;

  const intentBucket = (label: string): string => {
    const l = label.toLowerCase();
    if (/order|shop|buy/.test(l)) return "order";
    if (/book|reserve|schedule/.test(l)) return "book";
    if (/quote|estimate/.test(l)) return "quote";
    return "other";
  };

  // First pass: collect intents that ALREADY have a real working href on the page
  const workingIntentBuckets = new Set<string>();
  const allAnchors = Array.from(html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi));
  for (const m of allAnchors) {
    const attrs = m[1] || "";
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']*)["']/i);
    const href = hrefMatch ? hrefMatch[1].trim() : "";
    const label = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, " "));
    if (
      href &&
      !/^(?:#|#!|javascript:)/i.test(href) &&
      !DEAD_PLACEHOLDER_HREF_RE.test(href) &&
      label.length >= 3 &&
      label.length <= 40
    ) {
      const bucket = intentBucket(label);
      if (bucket !== "other") workingIntentBuckets.add(bucket);
    }
  }

  // Second pass: NEVER treat href="#", "#!", or "javascript:void(0)" as broken
  // links — modern Webflow/React/Bootstrap sites routinely use them for JS
  // modals, dropdowns, and ordering drawers. Only flag empty href="" (without
  // JS attributes and without a working sibling CTA for the same intent) or
  // explicit dead placeholder destinations (localhost/example.com/undefined/404).
  for (const m of allAnchors) {
    const attrs = m[1] || "";
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']*)["']/i);
    if (!hrefMatch) continue;
    const href = hrefMatch[1].trim();
    const isDeadEmpty = href === "";
    const isDeadPlaceholder = DEAD_PLACEHOLDER_HREF_RE.test(href);
    if (!isDeadEmpty && !isDeadPlaceholder) continue;
    if (isDeadEmpty && JS_TRIGGER_ATTR_RE.test(attrs)) continue;

    const label = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, " "));
    if (
      label.length >= 6 &&
      label.length <= 32 &&
      /^[a-zA-Z0-9\s&'-]+$/.test(label) &&
      HIGH_INTENT_CTA_RE.test(label)
    ) {
      const bucket = intentBucket(label);
      if (isDeadEmpty && workingIntentBuckets.has(bucket)) continue;
      const desc = `"${label}" button links to "${href || "empty"}"`;
      if (!brokenLinks.includes(desc)) brokenLinks.push(desc);
      if (brokenLinks.length >= 3) break;
    }
  }

  // Visible text length & WAF / JS-shell diagnostics
  const strippedVisibleText = decodeHtmlEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );
  const htmlTextLength = strippedVisibleText.length;

  const wafBlocked =
    statusCode === 403 ||
    statusCode === 429 ||
    statusCode === 503 ||
    /just a moment\.\.\.|attention required!\s*\|\s*cloudflare|cf-browser-verification|challenge-platform|access denied|you have been blocked|perimeterx|datadome|sucuri website firewall|enable cookies and javascript to continue/i.test(
      `${title ?? ""} ${strippedVisibleText.slice(0, 1200)} ${html.slice(0, 4000)}`,
    );

  const hasSpaRootMarker =
    /<div\b[^>]*id=["'](?:root|app|__next|__nuxt|gatsby-focus-wrapper)["'][^>]*>\s*<\/div>/i.test(html) ||
    /you need to enable javascript to run this app|please enable javascript/i.test(html);
  const scriptCount = (html.match(/<script\b/gi) ?? []).length;
  const isJsShell =
    !wafBlocked &&
    imageCount === 0 &&
    ctaLabels.length === 0 &&
    !heroHeadline &&
    subHeadlines.length === 0 &&
    (hasSpaRootMarker || (htmlTextLength < 120 && scriptCount >= 2));

  let copyrightYear: number | null = null;
  const currentYear = new Date().getFullYear();
  const copyMatches = Array.from(html.matchAll(/(?:©|&copy;|copyright)\s*(20\d{2})/gi));
  if (copyMatches.length > 0) {
    const years = copyMatches.map((m) => Number(m[1])).filter((y) => y >= 2010 && y <= currentYear);
    if (years.length > 0) {
      const newest = Math.max(...years);
      if (newest <= currentYear - 2) {
        copyrightYear = newest;
      }
    }
  }

  return {
    checked: true,
    reachable: statusCode >= 200 && statusCode < 400 && !wafBlocked,
    url: finalUrl,
    finalUrl,
    statusCode,
    https: finalUrl.startsWith("https://"),
    title: title || null,
    metaDescription: metaDescription || null,
    cmsOrTech,
    ecommerceTools,
    bookingTools,
    analyticsTools,
    emailsFound,
    socialLinks,
    ownerHints: Array.from(new Set(ownerHints)).slice(0, 3),
    hasContactForm,
    contactFormUrl,
    hasContactLink,
    hasMobileViewport,
    heroHeadline,
    subHeadlines,
    ctaLabels,
    detectedLocationCount,
    brokenLinks,
    hasVideoOrMedia,
    imageCount,
    copyrightYear,
    htmlTextLength,
    isJsShell,
    wafBlocked,
    error: null,
  };
}

export interface InspectWebsiteDeps {
  validateHost?: typeof validateImapHost;
  fetchImpl?: typeof fetch;
}

export async function inspectWebsiteSnapshot(
  rawUrl: string | null | undefined,
  deps: InspectWebsiteDeps = {},
): Promise<WebsiteSnapshot> {
  const normalized = normalizeWebsiteUrl(rawUrl);
  if (!normalized) return emptySnapshot(null, null);

  const validateHost = deps.validateHost ?? validateImapHost;
  const fetchImpl = deps.fetchImpl ?? fetch;

  let currentUrl = normalized;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const parsed = new URL(currentUrl);
      await validateHost(parsed.hostname);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetchImpl(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; MastResearchBot/1.0)",
            Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          },
        });
      } finally {
        clearTimeout(timer);
      }

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location || hop === MAX_REDIRECTS) {
          return emptySnapshot(normalized, `Website redirected (${res.status}) without a followable destination.`);
        }
        currentUrl = new URL(location, currentUrl).href;
        continue;
      }

      if (!res.ok) {
        return {
          ...emptySnapshot(normalized, `Website responded with HTTP ${res.status}.`),
          checked: true,
          reachable: false,
          wafBlocked: res.status === 403 || res.status === 429 || res.status === 503,
          finalUrl: currentUrl,
          statusCode: res.status,
          https: currentUrl.startsWith("https://"),
        };
      }

      const contentType = res.headers.get("content-type") || "";
      if (contentType && !/text\/html|application\/xhtml/i.test(contentType)) {
        return {
          ...emptySnapshot(normalized, `Non-HTML content type (${contentType.split(";")[0]}).`),
          checked: true,
          finalUrl: currentUrl,
          statusCode: res.status,
          https: currentUrl.startsWith("https://"),
        };
      }

      const text = (await res.text()).slice(0, MAX_HTML_BYTES);
      const snapshot = extractWebsiteSignalsFromHtml(text, currentUrl, res.status);
      snapshot.url = normalized;
      return snapshot;
    }
    return emptySnapshot(normalized, "Too many redirects.");
  } catch (err: any) {
    const message = err?.name === "AbortError" ? "Website request timed out." : err?.message || "Could not reach website.";
    return emptySnapshot(normalized, message);
  }
}

export function buildDeterministicInvestigation(
  question: string,
  ctx: LeadInvestigationContext,
): InvestigateLeadResult {
  const q = question.toLowerCase();
  const biz = ctx.business;
  const snap = ctx.websiteSnapshot;
  const evidence: string[] = [];
  const gaps: string[] = [];
  const answers: string[] = [];

  const websiteUrl = ctx.lead.website || biz?.website || null;
  const email = ctx.lead.email || biz?.email || null;
  const phone = ctx.lead.phone || biz?.phone || null;
  const ig = ctx.lead.instagramHandle || biz?.instagram || null;
  const linkedin = ctx.lead.linkedinHandle || biz?.linkedin || null;
  const signals = (biz?.signals ?? {}) as Record<string, unknown>;
  const techStack = (signals.tech_stack ?? {}) as Record<string, unknown>;

  if (websiteUrl) evidence.push(`Website on record: ${websiteUrl}`);
  else gaps.push("No official website is on record for this business.");

  if (email) evidence.push(`Verified email: ${email}`);
  if (phone) evidence.push(`Phone: ${phone}`);
  if (ig) evidence.push(`Instagram: @${ig.replace(/^@/, "")}${ctx.lead.igFollowers ? ` (${ctx.lead.igFollowers} followers)` : ""}`);
  if (linkedin) evidence.push(`LinkedIn: ${linkedin}`);

  if (biz?.reviewsCount != null || biz?.reviewsRating != null) {
    evidence.push(
      `Google reputation: ${biz.reviewsRating ?? "?"}★ across ${biz.reviewsCount ?? 0} reviews`,
    );
  }
  if (biz?.sslValid !== null && biz?.sslValid !== undefined) {
    evidence.push(`SSL valid: ${biz.sslValid ? "Yes" : "No"}`);
  }
  if (biz?.loadTimeMs != null) {
    evidence.push(`Stored page load time: ${biz.loadTimeMs}ms`);
  }
  if (snap.checked) {
    evidence.push(`Live homepage checked (HTTP ${snap.statusCode ?? "?"}${snap.title ? ` · "${snap.title}"` : ""})`);
    if (snap.cmsOrTech.length > 0) evidence.push(`Detected web tech: ${snap.cmsOrTech.join(", ")}`);
    if (snap.bookingTools.length > 0) evidence.push(`Detected booking tools: ${snap.bookingTools.join(", ")}`);
    if (snap.analyticsTools.length > 0) evidence.push(`Detected tracking: ${snap.analyticsTools.join(", ")}`);
    if (snap.ownerHints.length > 0) evidence.push(...snap.ownerHints);
    if (snap.emailsFound.length > 0) evidence.push(`Homepage mailto email(s): ${snap.emailsFound.join(", ")}`);
  } else if (websiteUrl && snap.error) {
    gaps.push(`Live website check did not complete: ${snap.error}`);
  }

  // Question-specific direct answering
  if (/wordpress|wix|shopify|squarespace|webflow|cms|platform|tech|stack|built with/i.test(q)) {
    const dbTech = Array.isArray(techStack.cms) ? techStack.cms : typeof techStack.cms === "string" ? [techStack.cms] : [];
    const combinedTech = Array.from(new Set([...snap.cmsOrTech, ...dbTech.map(String)]));
    if (!websiteUrl) {
      answers.push(`${ctx.lead.businessName} has no website on record, so no CMS or website stack is in use.`);
    } else if (combinedTech.length > 0) {
      answers.push(`Detected website technology: ${combinedTech.join(", ")}.`);
    } else if (snap.checked) {
      answers.push(
        `Checked ${snap.finalUrl ?? websiteUrl} (HTTP ${snap.statusCode}) and did not see WordPress, Shopify, Wix, Squarespace, or Webflow signatures in the homepage HTML (it may be custom-built or rendered client-side).`,
      );
    } else {
      answers.push(`Could not inspect ${websiteUrl} right now (${snap.error || "unreachable"}), and no CMS is stored in the database.`);
    }
  }

  if (/owner|founder|ceo|decision|who|manager|person|name/i.test(q)) {
    if (snap.ownerHints.length > 0) {
      answers.push(`Found potential leadership clues on the homepage: ${snap.ownerHints.join("; ")}.`);
    } else {
      const contactHint = linkedin
        ? `LinkedIn is listed (${linkedin}), which is the best place to identify the owner or decision-maker.`
        : email
          ? `No owner name is stored in MAST's database or homepage metadata. Direct contact on record is ${email}.`
          : `No owner or decision-maker name is stored in MAST's database or homepage metadata.`;
      answers.push(contactHint);
      gaps.push("Owner/decision-maker name is not verified in stored data.");
    }
  }

  if (/book|schedul|appoint|calendly|online/i.test(q)) {
    const storedBooking = Array.isArray(techStack.booking) ? techStack.booking.map(String) : [];
    const allBooking = Array.from(new Set([...snap.bookingTools, ...storedBooking]));
    if (allBooking.length > 0) {
      answers.push(`Online booking tool detected: ${allBooking.join(", ")}.`);
    } else if (snap.checked) {
      answers.push(
        `No known online booking widget (Calendly, Acuity, Booksy, Square, Fresha, Vagaro, Mindbody) was detected on their homepage${snap.hasContactForm ? ", though a contact form is present" : ""}.`,
      );
    } else {
      answers.push("No online booking tool is recorded in MAST's stored signals for this lead.");
    }
  }

  if (/ssl|https|mobile|speed|slow|seo|blog|website|weak/i.test(q)) {
    const webFacts: string[] = [];
    if (biz?.websiteIsWeak != null) webFacts.push(`website_is_weak=${biz.websiteIsWeak ? "yes" : "no"}`);
    if (biz?.sslValid != null) webFacts.push(`SSL=${biz.sslValid ? "valid" : "invalid/missing"}`);
    if (biz?.loadTimeMs != null) webFacts.push(`load time=${biz.loadTimeMs}ms`);
    if (snap.checked) webFacts.push(`mobile viewport=${snap.hasMobileViewport ? "present" : "missing"}`);
    if (webFacts.length > 0) {
      answers.push(`Website health telemetry: ${webFacts.join(", ")}.`);
    } else if (!websiteUrl) {
      answers.push(`${ctx.lead.businessName} has no website listed on record.`);
    }
  }

  if (/instagram|social|ig|follower|post|bio/i.test(q)) {
    if (ig) {
      answers.push(
        `Instagram @${ig.replace(/^@/, "")} is on record${ctx.lead.igFollowers ? ` with ${ctx.lead.igFollowers} followers` : ""}${ctx.lead.igLastPost ? ` (last post: ${ctx.lead.igLastPost})` : ""}.${ctx.lead.igBio ? ` Bio: "${ctx.lead.igBio}"` : ""}`,
      );
    } else {
      answers.push("No Instagram handle is recorded for this lead.");
    }
  }

  if (/review|rating|reputation|google/i.test(q)) {
    if (biz?.reviewsRating != null || biz?.reviewsCount != null) {
      answers.push(
        `${ctx.lead.businessName} has a ${biz?.reviewsRating ?? "?"}★ rating across ${biz?.reviewsCount ?? 0} reviews.`,
      );
    } else {
      answers.push("No Google review count or rating is stored for this lead.");
    }
  }

  if (answers.length === 0) {
    const scorePart =
      ctx.explanation?.score != null
        ? `Opportunity Score is ${ctx.explanation.score}/100${ctx.explanation.summary ? ` (${ctx.explanation.summary})` : ""}.`
        : ctx.lead.opportunityScore != null
          ? `Opportunity Score is ${ctx.lead.opportunityScore}/100.`
          : "";
    const techPart =
      snap.cmsOrTech.length > 0
        ? ` Live homepage check detected: ${snap.cmsOrTech.join(", ")}.`
        : snap.checked
          ? ` Live homepage responded HTTP ${snap.statusCode} (${snap.title || "no title"}).`
          : "";
    answers.push(
      `${scorePart || `Verified record for ${ctx.lead.businessName}.`}${techPart} See the verified evidence bullets below for everything confirmed on record.`.trim(),
    );
  }

  if (ctx.recentActivitySummary.length > 0) {
    evidence.push(`Recent outreach activity: ${ctx.recentActivitySummary[0]}`);
  }

  const confidence: "high" | "medium" | "low" =
    evidence.length >= 4 ? "high" : evidence.length >= 2 ? "medium" : "low";

  return {
    question,
    answer: answers.join(" "),
    mode: "verified_data",
    confidence,
    evidence: evidence.slice(0, 8),
    gaps: gaps.slice(0, 4),
    websiteSnapshot: snap,
    checkedAt: new Date().toISOString(),
  };
}
