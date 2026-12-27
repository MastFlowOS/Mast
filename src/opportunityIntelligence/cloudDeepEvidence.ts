/**
 * src/opportunityIntelligence/cloudDeepEvidence.ts
 *
 * Cloud (Web app) multi-page HTTP evidence collector for individual deep audits.
 * Desktop clients NEVER call this — Desktop collects evidence locally via
 * `mast-lead-engine/deep_audit.py` and submits raw evidence to `/finalize`.
 */

import { URL } from "node:url";
import { validateImapHost } from "../lib/inboxHostValidator.js";
import {
  extractWebsiteSignalsFromHtml,
  normalizeWebsiteUrl,
  type WebsiteSnapshot,
} from "../lib/leadInvestigate.js";
import { fetchLiveInstagramActivity } from "../lib/businessActivity.js";
import type {
  DeepInspectedPage,
  DeepPublicPresenceInput,
  DeepRawEvidence,
} from "./deepInvestigation.js";
import type { BusinessEvidenceInput } from "./evidenceCollector.js";

const INTERNAL_PATH_CANDIDATES = [
  "/menu",
  "/services",
  "/book",
  "/reserve",
  "/order",
  "/pricing",
  "/contact",
  "/about",
];

function snapshotToDeepPage(
  url: string,
  kind: "homepage" | "internal_page",
  snap: WebsiteSnapshot,
  loadTimeMs: number | null,
  extra?: { navItems?: string[]; menuOrServiceMentions?: string[]; pricingMentions?: string[] },
): DeepInspectedPage {
  let status: DeepInspectedPage["status"] = "inspected";
  if (snap.wafBlocked) status = "blocked";
  else if (snap.isJsShell) status = "js_shell";
  else if (!snap.reachable || (snap.statusCode != null && snap.statusCode >= 400)) {
    status = snap.error?.toLowerCase().includes("timeout") ? "timeout" : "unreachable";
  }

  return {
    url,
    finalUrl: snap.finalUrl,
    kind,
    status,
    statusCode: snap.statusCode,
    https: snap.https,
    loadTimeMs,
    title: snap.title,
    metaDescription: snap.metaDescription,
    heroHeadline: snap.heroHeadline ?? null,
    subHeadlines: snap.subHeadlines ?? [],
    navItems: extra?.navItems ?? [],
    ctaLabels: snap.ctaLabels ?? [],
    brokenLinks: snap.brokenLinks ?? [],
    hasContactForm: snap.hasContactForm,
    contactFormUrl: snap.contactFormUrl ?? null,
    hasContactLink: snap.hasContactLink ?? false,
    hasMobileViewport: snap.hasMobileViewport,
    mobileOverflowX: null,
    cmsOrTech: snap.cmsOrTech ?? [],
    ecommerceTools: snap.ecommerceTools ?? [],
    bookingTools: snap.bookingTools ?? [],
    paymentTools: [],
    analyticsTools: snap.analyticsTools ?? [],
    emailsFound: snap.emailsFound ?? [],
    phonesFound: [],
    socialLinks: snap.socialLinks ?? [],
    menuOrServiceMentions: extra?.menuOrServiceMentions ?? [],
    pricingMentions: extra?.pricingMentions ?? [],
    copyrightYear: snap.copyrightYear ?? null,
    imageCount: snap.imageCount ?? 0,
    brokenImagesCount: null,
    htmlTextLength: snap.htmlTextLength ?? 0,
    wafBlocked: Boolean(snap.wafBlocked),
    isJsShell: Boolean(snap.isJsShell),
    error: snap.error,
    checkedAt: new Date().toISOString(),
  };
}

function extractNavAndOfferingMentions(html: string): {
  navItems: string[];
  internalLinks: string[];
  menuOrServiceMentions: string[];
  pricingMentions: string[];
} {
  const navItems: string[] = [];
  const internalLinks: string[] = [];
  const menuOrServiceMentions: string[] = [];
  const pricingMentions: string[] = [];

  const navMatches = html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi);
  for (const m of navMatches) {
    const href = (m[1] || "").trim();
    const label = (m[2] || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (label && label.length >= 2 && label.length <= 45 && !navItems.includes(label)) {
      navItems.push(label);
    }
    if (
      href &&
      !href.startsWith("#") &&
      !href.startsWith("mailto:") &&
      !href.startsWith("tel:") &&
      INTERNAL_PATH_CANDIDATES.some((kw) => href.toLowerCase().includes(kw))
    ) {
      if (!internalLinks.includes(href)) internalLinks.push(href);
    }
    if (/\b(menu|services|treatments|packages|catering|pricing)\b/i.test(label) && !menuOrServiceMentions.includes(label)) {
      menuOrServiceMentions.push(label);
    }
    if (navItems.length >= 25 && internalLinks.length >= 10) break;
  }

  const priceMatches = html.replace(/<[^>]+>/g, " ").matchAll(/\$\s?\d{1,4}(?:[.,]\d{2})?/g);
  for (const pm of priceMatches) {
    if (!pricingMentions.includes(pm[0])) pricingMentions.push(pm[0]);
    if (pricingMentions.length >= 6) break;
  }

  return { navItems, internalLinks, menuOrServiceMentions, pricingMentions };
}

async function fetchBoundedHtml(
  rawUrl: string,
  fetchImpl: typeof fetch,
  validateHost: typeof validateImapHost,
): Promise<{ snapshot: WebsiteSnapshot; html: string; loadTimeMs: number }> {
  const t0 = Date.now();
  const normalized = normalizeWebsiteUrl(rawUrl);
  if (!normalized) {
    return {
      snapshot: {
        checked: false,
        reachable: false,
        url: rawUrl,
        finalUrl: null,
        statusCode: null,
        https: false,
        title: null,
        metaDescription: null,
        cmsOrTech: [],
        bookingTools: [],
        analyticsTools: [],
        emailsFound: [],
        socialLinks: [],
        ownerHints: [],
        hasContactForm: false,
        hasMobileViewport: false,
        error: "Invalid URL",
      },
      html: "",
      loadTimeMs: 0,
    };
  }

  let current = normalized;
  for (let hop = 0; hop <= 2; hop++) {
    const parsed = new URL(current);
    await validateHost(parsed.hostname);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetchImpl(current, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; MastResearchBot/1.0)",
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc || hop === 2) break;
        current = new URL(loc, current).href;
        continue;
      }
      const text = (await res.text()).slice(0, 300_000);
      const snapshot = extractWebsiteSignalsFromHtml(text, current, res.status);
      return { snapshot, html: text, loadTimeMs: Date.now() - t0 };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    snapshot: {
      checked: false,
      reachable: false,
      url: normalized,
      finalUrl: null,
      statusCode: null,
      https: normalized.startsWith("https://"),
      title: null,
      metaDescription: null,
      cmsOrTech: [],
      bookingTools: [],
      analyticsTools: [],
      emailsFound: [],
      socialLinks: [],
      ownerHints: [],
      hasContactForm: false,
      hasMobileViewport: false,
      error: "Redirect limit reached",
    },
    html: "",
    loadTimeMs: Date.now() - t0,
  };
}

export async function collectCloudDeepEvidence(params: {
  business: BusinessEvidenceInput & {
    leadId?: number;
    location?: string | null;
    igLastPostDays?: number | null;
  };
  fetchImpl?: typeof fetch;
  validateHost?: typeof validateImapHost;
}): Promise<DeepRawEvidence> {
  const tStart = Date.now();
  const fetchImpl = params.fetchImpl ?? fetch;
  const validateHost = params.validateHost ?? validateImapHost;
  const websitePages: DeepInspectedPage[] = [];

  if (params.business.website) {
    try {
      const home = await fetchBoundedHtml(params.business.website, fetchImpl, validateHost);
      const extra = home.html ? extractNavAndOfferingMentions(home.html) : undefined;
      const homePage = snapshotToDeepPage(
        params.business.website,
        "homepage",
        home.snapshot,
        home.loadTimeMs,
        extra,
      );
      websitePages.push(homePage);

      if (homePage.status === "inspected" && extra?.internalLinks.length) {
        const baseUrl = homePage.finalUrl || homePage.url;
        const baseHost = new URL(baseUrl).hostname.replace(/^www\./, "").toLowerCase();
        const candidateUrls: string[] = [];
        for (const href of extra.internalLinks) {
          try {
            const abs = new URL(href, baseUrl);
            const h = abs.hostname.replace(/^www\./, "").toLowerCase();
            if (h === baseHost && abs.href !== baseUrl && !candidateUrls.includes(abs.href)) {
              candidateUrls.push(abs.href);
            }
          } catch {
            // ignore
          }
          if (candidateUrls.length >= 3) break;
        }

        for (const subUrl of candidateUrls) {
          try {
            const sub = await fetchBoundedHtml(subUrl, fetchImpl, validateHost);
            const subExtra = sub.html ? extractNavAndOfferingMentions(sub.html) : undefined;
            websitePages.push(
              snapshotToDeepPage(subUrl, "internal_page", sub.snapshot, sub.loadTimeMs, subExtra),
            );
          } catch {
            // skip unreachable sub-page cleanly
          }
        }
      }
    } catch (err) {
      websitePages.push({
        url: params.business.website,
        finalUrl: null,
        kind: "homepage",
        status: "unreachable",
        error: err instanceof Error ? err.message : "Failed to inspect website",
        checkedAt: new Date().toISOString(),
      });
    }
  }

  let publicPresence: DeepPublicPresenceInput = {
    instagramHandle: params.business.instagram ?? null,
    instagramStatus: params.business.instagram ? "unknown" : "missing",
    instagramAccessible: null,
    websiteToSocialLinks: websitePages.flatMap((p) => p.socialLinks ?? []),
  };

  if (params.business.instagram) {
    try {
      const igCheck = await fetchLiveInstagramActivity(params.business.instagram, fetchImpl);
      publicPresence = {
        ...publicPresence,
        instagramHandle: igCheck.handle,
        instagramUrl: `https://www.instagram.com/${igCheck.handle}/`,
        instagramAccessible: igCheck.ok,
        instagramStatus: igCheck.ok ? "inspected" : igCheck.isPrivate ? "private" : "blocked",
        instagramFollowers: igCheck.followersCount,
        instagramPostsCount: igCheck.postsCount,
        instagramLastPostDays: igCheck.lastPostDaysAgo,
        instagramNote: igCheck.note,
      };
    } catch {
      publicPresence.instagramStatus = "unreachable";
      publicPresence.instagramAccessible = false;
    }
  }

  return {
    executionTarget: "cloud",
    business: params.business,
    websitePages,
    publicPresence,
    collectedAt: new Date().toISOString(),
    durationMs: Date.now() - tStart,
  };
}
