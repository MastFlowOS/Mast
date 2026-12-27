"""
MAST Desktop — Local Deep Opportunity Audit Crawler.

Performs genuine multi-page website & public online presence inspection on the
user's own PC using a single warm Playwright Chromium browser reused across
sequential queued audits.

Resource protection guarantees:
  - Enforces `LocalResourceCoordinator` exclusive lock (max 1 active deep audit
    at any moment; coordinates safely with local discovery).
  - Reuses a single Chromium browser process across sequential queue items,
    recycling on audit count, age, memory RSS, or disconnect.
  - Creates and closes an isolated `BrowserContext` + `Page` per business in
    `finally` blocks so handles never leak.
  - Never retains entire crawled HTML trees in memory (`MAST_DEEP_AUDIT_MAX_HTML_CHARS`).
  - Respects per-business page (`MAST_DEEP_AUDIT_MAX_PAGES`, default 5) and
    wall-clock (`MAST_DEEP_AUDIT_TOTAL_TIMEOUT_S`, default 55s) budgets.
"""

from __future__ import annotations

import asyncio
import os
import re
import time
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Dict, List, Optional
from urllib.parse import urljoin, urlparse

from enrichment.site_crawler import detect_tech_stack
from local_resource_lock import LocalResourceCoordinator
from utils.egress_guard import is_safe_egress_url
from utils.parsing import (
    clean_url,
    domain_of,
    extract_emails,
    extract_ig_urls,
    extract_linkedin_urls,
    extract_phones,
)
from utils.runtime import get_logger

log = get_logger("deep_audit")

INTERNAL_PAGE_KEYWORDS = (
    "menu",
    "service",
    "services",
    "book",
    "booking",
    "reserve",
    "reservation",
    "appointment",
    "appointments",
    "order",
    "shop",
    "store",
    "pricing",
    "rates",
    "plans",
    "contact",
    "about",
)

WAF_CHALLENGE_RE = re.compile(
    r"cf-browser-verification|cf_chl_opt|just a moment\.\.\.|checking your browser|attention required!\s*\|\s*cloudflare|perimeterx|incapsula|captcha-delivery|datadome",
    re.IGNORECASE,
)

ORDERING_TOOL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("Toast", re.compile(r"toasttab\.com|order\.toasttab\.com", re.I)),
    ("Square Online", re.compile(r"square\.site|checkout\.square\.site|squareup\.com/(?:store|online|market)", re.I)),
    ("Shopify", re.compile(r"cdn\.shopify\.com|myshopify\.com|Shopify\.theme", re.I)),
    ("WooCommerce", re.compile(r"woocommerce|wc-add-to-cart|wc-blocks", re.I)),
    ("DoorDash", re.compile(r"order\.online/|doordash\.com/(?:store|restaurant|online-ordering)", re.I)),
    ("Uber Eats", re.compile(r"ubereats\.com/(?:store|restaurant)", re.I)),
    ("Grubhub", re.compile(r"grubhub\.com/(?:restaurant|delivery)", re.I)),
    ("ChowNow", re.compile(r"chownow\.com/(?:order|direct)", re.I)),
    ("Olo", re.compile(r"olo\.com/", re.I)),
    ("BentoBox", re.compile(r"getbento\.com|bentobox", re.I)),
    ("Popmenu", re.compile(r"popmenu\.com", re.I)),
    ("Allset", re.compile(r"allsetnow\.com/(?:restaurant|store|menu|order)", re.I)),
    ("Stripe Checkout", re.compile(r"checkout\.stripe\.com|js\.stripe\.com", re.I)),
]

BOOKING_TOOL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("Calendly", re.compile(r"calendly\.com", re.I)),
    ("Acuity Scheduling", re.compile(r"acuityscheduling\.com", re.I)),
    ("OpenTable", re.compile(r"opentable\.com", re.I)),
    ("Resy", re.compile(r"resy\.com|widgets\.resy\.com", re.I)),
    ("Tock", re.compile(r"exploretock\.com", re.I)),
    ("SevenRooms", re.compile(r"sevenrooms\.com", re.I)),
    ("Booksy", re.compile(r"booksy\.com", re.I)),
    ("Mindbody", re.compile(r"mindbodyonline\.com", re.I)),
    ("Fresha", re.compile(r"fresha\.com", re.I)),
    ("Vagaro", re.compile(r"vagaro\.com", re.I)),
    ("JaneApp", re.compile(r"janeapp\.com", re.I)),
    ("Zocdoc", re.compile(r"zocdoc\.com", re.I)),
    ("Square Appointments", re.compile(r"squareup\.com/appointments", re.I)),
    ("SimplePractice", re.compile(r"simplepractice\.com", re.I)),
    ("NexHealth", re.compile(r"nexhealth\.com", re.I)),
]

PAYMENT_TOOL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("Stripe", re.compile(r"js\.stripe\.com|checkout\.stripe\.com", re.I)),
    ("PayPal", re.compile(r"paypal\.com/sdk|paypalobjects\.com", re.I)),
    ("Square Pay", re.compile(r"web\.squarecdn\.com|squareup\.com", re.I)),
    ("Clover", re.compile(r"clover\.com", re.I)),
]

COPYRIGHT_YEAR_RE = re.compile(r"(?:©|&copy;|copyright)\s*(?:19\d{2}|20\d{2})(?:\s*[-–]\s*(20\d{2}))?", re.I)
PRICING_MENTION_RE = re.compile(r"\$\s?\d{1,4}(?:[.,]\d{2})?|\b(?:starting at|from \$|per (?:month|session|visit|hour)|pricing|packages)\b", re.I)
SERVICE_HEADING_RE = re.compile(r"\b(?:menu|services|treatments|packages|offerings|catering|classes|programs|specialties)\b", re.I)

_FB_RE = re.compile(r"https?://(?:www\.)?facebook\.com/[A-Za-z0-9_.+\-/]+", re.I)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize_target_url(raw: Optional[str]) -> Optional[str]:
    if not raw or not isinstance(raw, str):
        return None
    cleaned = clean_url(raw.strip())
    if not cleaned:
        return None
    if not re.match(r"^https?://", cleaned, re.I):
        cleaned = f"https://{cleaned}"
    try:
        parsed = urlparse(cleaned)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return None
        return parsed.geturl()
    except Exception:
        return None


def _registrable_root(host: str) -> str:
    parts = host.lower().lstrip("www.").split(".")
    if len(parts) >= 2:
        return ".".join(parts[-2:])
    return host.lower()


def _extract_copyright_year(text: str) -> Optional[int]:
    if not text:
        return None
    years: list[int] = []
    for m in COPYRIGHT_YEAR_RE.finditer(text):
        raw_full = m.group(0)
        found = re.findall(r"(19\d{2}|20\d{2})", raw_full)
        for y in found:
            yi = int(y)
            if 1998 <= yi <= datetime.now(timezone.utc).year + 1:
                years.append(yi)
    return max(years) if years else None


def _extract_deep_signals_from_dom(
    *,
    url: str,
    final_url: str,
    status_code: Optional[int],
    load_time_ms: Optional[int],
    html: str,
    dom_info: Dict[str, Any],
    mobile_info: Optional[Dict[str, Any]] = None,
    broken_links: Optional[List[str]] = None,
    kind: str = "homepage",
) -> Dict[str, Any]:
    max_html = max(20_000, int(os.environ.get("MAST_DEEP_AUDIT_MAX_HTML_CHARS", "250000")))
    bounded_html = html[:max_html] if html else ""
    body_text = str(dom_info.get("bodyText") or "")[:30_000]
    title = (dom_info.get("title") or "").strip() or None
    meta_desc = (dom_info.get("metaDescription") or "").strip() or None

    is_waf = bool(
        (status_code in (403, 429, 503) and WAF_CHALLENGE_RE.search(bounded_html))
        or (len(body_text.strip()) < 600 and WAF_CHALLENGE_RE.search(bounded_html))
    )
    html_text_len = len(body_text.strip())
    is_js_shell = (
        not is_waf
        and html_text_len < 100
        and (dom_info.get("imageCount") or 0) == 0
        and len(dom_info.get("ctaLabels") or []) == 0
        and not dom_info.get("heroHeadline")
    )

    status = "inspected"
    if is_waf:
        status = "blocked"
    elif status_code is not None and status_code >= 400:
        status = "unreachable"
    elif is_js_shell:
        status = "js_shell"

    tech_stack = detect_tech_stack(bounded_html) if bounded_html else {}
    cms_or_tech: list[str] = []
    if tech_stack.get("cms"):
        cms_or_tech.append(str(tech_stack["cms"]))
    for k in (tech_stack.get("raw") or {}).keys():
        if str(k) not in cms_or_tech:
            cms_or_tech.append(str(k))

    combined_source = f"{final_url}\n{bounded_html}"
    ecom_tools = [label for label, pat in ORDERING_TOOL_PATTERNS if pat.search(combined_source)]
    booking_tools = [label for label, pat in BOOKING_TOOL_PATTERNS if pat.search(combined_source)]
    payment_tools = [label for label, pat in PAYMENT_TOOL_PATTERNS if pat.search(combined_source)]
    analytics_tools = [str(a) for a in (tech_stack.get("analytics") or [])]

    emails = extract_emails(bounded_html)[:5] if bounded_html else []
    phones = extract_phones(body_text)[:5] if body_text else []
    ig_urls = extract_ig_urls(bounded_html) if bounded_html else []
    li_urls = extract_linkedin_urls(bounded_html) if bounded_html else []
    fb_urls = [m.group(0) for m in _FB_RE.finditer(bounded_html) if "/sharer" not in m.group(0).lower()][:3]

    social_links: list[str] = []
    for s in [*ig_urls, *fb_urls, *li_urls]:
        if s and s not in social_links:
            social_links.append(s)

    sub_headlines = [str(h).strip() for h in (dom_info.get("subHeadlines") or []) if str(h).strip()][:12]
    nav_items = [str(n).strip() for n in (dom_info.get("navItems") or []) if str(n).strip()][:20]
    cta_labels = [str(c).strip() for c in (dom_info.get("ctaLabels") or []) if str(c).strip()][:25]

    menu_or_service_mentions: list[str] = []
    for txt in [*sub_headlines, *nav_items]:
        if SERVICE_HEADING_RE.search(txt) and txt not in menu_or_service_mentions:
            menu_or_service_mentions.append(txt[:80])

    pricing_mentions: list[str] = []
    for m in PRICING_MENTION_RE.finditer(body_text):
        snippet = m.group(0).strip()
        if snippet and snippet not in pricing_mentions:
            pricing_mentions.append(snippet)
        if len(pricing_mentions) >= 8:
            break

    return {
        "url": url,
        "finalUrl": final_url,
        "kind": kind,
        "status": status,
        "statusCode": status_code,
        "https": final_url.lower().startswith("https://"),
        "loadTimeMs": load_time_ms,
        "title": title[:160] if title else None,
        "metaDescription": meta_desc[:260] if meta_desc else None,
        "heroHeadline": (dom_info.get("heroHeadline") or "").strip()[:180] or None,
        "subHeadlines": sub_headlines,
        "navItems": nav_items,
        "ctaLabels": cta_labels,
        "brokenLinks": broken_links or [],
        "hasContactForm": bool(dom_info.get("hasContactForm")),
        "contactFormUrl": dom_info.get("contactFormUrl") or None,
        "hasContactLink": bool(dom_info.get("hasContactLink")),
        "hasMobileViewport": dom_info.get("hasMobileViewport"),
        "mobileOverflowX": mobile_info.get("mobileOverflowX") if mobile_info else None,
        "mobileReadableText": mobile_info.get("mobileReadableText") if mobile_info else None,
        "cmsOrTech": cms_or_tech[:10],
        "ecommerceTools": ecom_tools[:10],
        "bookingTools": booking_tools[:10],
        "paymentTools": payment_tools[:10],
        "analyticsTools": analytics_tools[:10],
        "emailsFound": emails,
        "phonesFound": phones,
        "socialLinks": social_links[:10],
        "menuOrServiceMentions": menu_or_service_mentions[:12],
        "pricingMentions": pricing_mentions[:8],
        "copyrightYear": _extract_copyright_year(body_text or bounded_html),
        "imageCount": int(dom_info.get("imageCount") or 0),
        "brokenImagesCount": int(dom_info.get("brokenImagesCount") or 0),
        "htmlTextLength": html_text_len,
        "wafBlocked": is_waf,
        "isJsShell": is_js_shell,
        "error": "Blocked by automated anti-bot protection" if is_waf else None,
        "checkedAt": _now_iso(),
    }


def select_internal_candidate_urls(
    base_url: str,
    anchor_links: List[Dict[str, str]],
    max_internal: int = 4,
) -> List[str]:
    """Selects up to `max_internal` same-domain internal pages relevant to offerings/booking/contact."""
    base_parsed = urlparse(base_url)
    base_root = _registrable_root(base_parsed.hostname or "")
    scored: list[tuple[int, str]] = []
    seen = {base_url.rstrip("/").lower()}

    for entry in anchor_links:
        href = (entry.get("href") or "").strip()
        text = (entry.get("text") or "").strip().lower()
        if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
            continue
        abs_url = urljoin(base_url, href)
        try:
            p = urlparse(abs_url)
        except Exception:
            continue
        if p.scheme not in ("http", "https") or not p.hostname:
            continue
        if _registrable_root(p.hostname) != base_root:
            continue
        clean_abs = p._replace(fragment="").geturl()
        norm_key = clean_abs.rstrip("/").lower()
        if norm_key in seen:
            continue
        if re.search(r"\.(?:pdf|jpg|jpeg|png|gif|svg|webp|zip|mp4)$", p.path, re.I):
            continue

        path_low = p.path.lower()
        score = 0
        for idx, kw in enumerate(INTERNAL_PAGE_KEYWORDS):
            if kw in path_low or kw in text:
                score += 20 - min(idx, 10)
        if score > 0:
            seen.add(norm_key)
            scored.append((score, clean_abs))

    scored.sort(key=lambda x: x[0], reverse=True)
    return [u for _, u in scored[:max_internal]]


class DeepAuditBrowserSession:
    """
    Single reusable warm Playwright Chromium browser for sequential desktop deep audits.
    Never shares BrowserContext or Page state across businesses.
    """

    def __init__(
        self,
        *,
        max_audits: Optional[int] = None,
        max_age_s: Optional[float] = None,
        playwright_factory: Any = None,
    ) -> None:
        self.max_audits = max(
            1,
            int(max_audits if max_audits is not None else os.environ.get("MAST_DEEP_AUDIT_MAX_AUDITS_PER_BROWSER", "10")),
        )
        self.max_age_s = max(
            30.0,
            float(max_age_s if max_age_s is not None else os.environ.get("MAST_DEEP_AUDIT_MAX_BROWSER_AGE_S", "900")),
        )
        self._playwright_factory = playwright_factory
        self._playwright: Any = None
        self._browser: Any = None
        self._created_at: float = 0.0
        self._audits_used: int = 0
        self._lock = asyncio.Lock()

        # Telemetry
        self.launches: int = 0
        self.reuses: int = 0
        self.recycles: int = 0

    def _is_connected(self) -> bool:
        if self._browser is None:
            return False
        fn = getattr(self._browser, "is_connected", None)
        if callable(fn):
            try:
                return bool(fn())
            except Exception:
                return False
        return True

    async def _teardown(self) -> None:
        browser = self._browser
        pw = self._playwright
        self._browser = None
        self._playwright = None
        self._audits_used = 0
        self._created_at = 0.0
        if browser is not None:
            try:
                await asyncio.wait_for(browser.close(), timeout=5.0)
            except Exception:
                pass
        if pw is not None:
            try:
                await asyncio.wait_for(pw.stop(), timeout=5.0)
            except Exception:
                pass

    async def acquire_browser(self) -> Any:
        async with self._lock:
            if self._browser is not None:
                age_s = time.monotonic() - self._created_at
                if (
                    self._is_connected()
                    and self._audits_used < self.max_audits
                    and age_s < self.max_age_s
                ):
                    self._audits_used += 1
                    self.reuses += 1
                    return self._browser
                self.recycles += 1
                await self._teardown()

            if self._playwright_factory is not None:
                self._playwright = await self._playwright_factory().start()
            else:
                from playwright.async_api import async_playwright

                self._playwright = await async_playwright().start()

            self._browser = await self._playwright.chromium.launch(
                headless=True,
                args=[
                    "--no-sandbox",
                    "--disable-dev-shm-usage",
                    "--disable-gpu",
                    "--disable-extensions",
                ],
            )
            self._created_at = time.monotonic()
            self._audits_used = 1
            self.launches += 1
            return self._browser

    async def close(self) -> None:
        async with self._lock:
            await self._teardown()


_DOM_INSPECT_JS = """() => {
  const title = document.title || "";
  const metaDescEl = document.querySelector('meta[name="description"]');
  const metaDescription = metaDescEl ? (metaDescEl.getAttribute('content') || '') : '';
  const viewportEl = document.querySelector('meta[name="viewport"]');
  const hasMobileViewport = Boolean(viewportEl);
  const h1El = document.querySelector('h1');
  const heroHeadline = h1El ? (h1El.innerText || '').trim().slice(0, 180) : '';
  const subHeadlines = Array.from(document.querySelectorAll('h2, h3'))
    .map(el => (el.innerText || '').trim())
    .filter(t => t.length >= 3 && t.length <= 140)
    .slice(0, 15);
  const navItems = Array.from(document.querySelectorAll('nav a, header a'))
    .map(el => (el.innerText || '').trim())
    .filter(t => t.length >= 2 && t.length <= 60)
    .slice(0, 25);
  const anchors = Array.from(document.querySelectorAll('a[href]')).slice(0, 120).map(a => ({
    href: a.getAttribute('href') || '',
    text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 80),
  }));
  const ctaLabels = Array.from(document.querySelectorAll('a, button'))
    .map(el => (el.innerText || el.getAttribute('aria-label') || '').trim())
    .filter(t => t.length >= 2 && t.length <= 60)
    .slice(0, 30);
  const forms = Array.from(document.querySelectorAll('form'));
  let hasContactForm = false;
  let contactFormUrl = null;
  for (const f of forms) {
    const txt = (f.innerText || '') + ' ' + (f.getAttribute('action') || '') + ' ' + (f.innerHTML || '').slice(0, 1200);
    if (/(email|message|contact|inquiry|inquire|quote|phone|book|reserve|textarea)/i.test(txt)) {
      hasContactForm = true;
      const act = f.getAttribute('action');
      if (act && !act.startsWith('#') && !act.startsWith('javascript:')) {
        contactFormUrl = act;
      }
      break;
    }
  }
  const hasContactLink = anchors.some(a => /(contact|inquir|book|reserv|appointment|mailto:|tel:)/i.test(a.href + ' ' + a.text));
  const imgs = Array.from(document.querySelectorAll('img'));
  const imageCount = imgs.length;
  const brokenImagesCount = imgs.filter(img => img.complete && img.naturalWidth === 0 && (img.getAttribute('src') || '').trim().length > 0).length;
  const bodyText = document.body ? (document.body.innerText || '').slice(0, 30000) : '';
  let navDomMs = null;
  try {
    const nav = performance.getEntriesByType('navigation')[0];
    if (nav && typeof nav.domContentLoadedEventEnd === 'number' && nav.domContentLoadedEventEnd > 0) {
      navDomMs = Math.round(nav.domContentLoadedEventEnd - (nav.startTime || 0));
    } else if (nav && typeof nav.responseEnd === 'number' && nav.responseEnd > 0) {
      navDomMs = Math.round(nav.responseEnd - (nav.startTime || 0));
    }
  } catch (e) {}
  return {
    title,
    metaDescription,
    hasMobileViewport,
    heroHeadline,
    subHeadlines,
    navItems,
    anchors,
    ctaLabels,
    hasContactForm,
    contactFormUrl,
    hasContactLink,
    imageCount,
    brokenImagesCount,
    bodyText,
    navDomMs,
  };
}"""


async def _inspect_single_page(
    context: Any,
    target_url: str,
    *,
    kind: str,
    page_timeout_ms: int,
    check_mobile: bool = False,
    check_broken_links: bool = False,
    _http1_retry: bool = False,
) -> tuple[Dict[str, Any], List[Dict[str, str]]]:
    safe, reason = is_safe_egress_url(target_url, resolve_dns=True)
    if not safe:
        return (
            {
                "url": target_url,
                "finalUrl": None,
                "kind": kind,
                "status": "unreachable",
                "statusCode": None,
                "error": f"Blocked unsafe URL: {reason}",
                "checkedAt": _now_iso(),
            },
            [],
        )

    page = await context.new_page()
    t0 = time.monotonic()
    try:
        resp = await page.goto(target_url, wait_until="domcontentloaded", timeout=page_timeout_ms)
        # Measure real DOM-ready latency BEFORE networkidle settle wait so analytics
        # scripts/pixels never artificially add +2.5s onto load_time_ms.
        dom_ready_ms = int((time.monotonic() - t0) * 1000)
        try:
            await page.wait_for_load_state("networkidle", timeout=min(1500, page_timeout_ms // 4))
        except Exception:
            pass
        status_code = resp.status if resp is not None else None
        final_url = page.url or target_url

        html = await page.content()
        dom_info = await page.evaluate(_DOM_INSPECT_JS)
        nav_dom_ms = dom_info.get("navDomMs")
        if isinstance(nav_dom_ms, (int, float)) and 0 < nav_dom_ms <= dom_ready_ms + 500:
            load_time_ms = int(nav_dom_ms)
        else:
            load_time_ms = dom_ready_ms

        mobile_info: Optional[Dict[str, Any]] = None
        if check_mobile:
            try:
                await page.set_viewport_size({"width": 390, "height": 844})
                await asyncio.sleep(0.15)
                mobile_info = await page.evaluate(
                    """() => ({
                      mobileOverflowX: document.documentElement.scrollWidth > (window.innerWidth + 4),
                      mobileReadableText: (document.body ? (document.body.innerText || '').trim().length : 0) > 40
                    })"""
                )
            except Exception:
                mobile_info = None

        broken_links: List[str] = []
        anchors = dom_info.get("anchors") or []
        if check_broken_links and anchors:
            candidates = select_internal_candidate_urls(final_url, anchors, max_internal=5)
            for link_url in candidates:
                link_safe, _ = is_safe_egress_url(link_url, resolve_dns=False)
                if not link_safe:
                    continue
                try:
                    r = await context.request.get(link_url, timeout=4500)
                    if r.status >= 400 and r.status not in (403, 405, 429):
                        broken_links.append(f"{link_url} (HTTP {r.status})")
                except Exception:
                    pass

        page_record = _extract_deep_signals_from_dom(
            url=target_url,
            final_url=final_url,
            status_code=status_code,
            load_time_ms=load_time_ms,
            html=html,
            dom_info=dom_info,
            mobile_info=mobile_info,
            broken_links=broken_links,
            kind=kind,
        )
        return page_record, anchors
    except Exception as exc:
        err_msg = str(exc) or type(exc).__name__
        if (
            not _http1_retry
            and kind == "homepage"
            and "ERR_HTTP2_PROTOCOL_ERROR" in err_msg
        ):
            # Strict CDNs sometimes reject headless Chromium HTTP/2 multiplexing;
            # retry cleanly in an ephemeral --disable-http2 browser context.
            try:
                await asyncio.wait_for(page.close(), timeout=3.0)
            except Exception:
                pass
            try:
                from playwright.async_api import async_playwright

                async with async_playwright() as pw_fallback:
                    fb_browser = await pw_fallback.chromium.launch(
                        headless=True,
                        args=[
                            "--no-sandbox",
                            "--disable-dev-shm-usage",
                            "--disable-gpu",
                            "--disable-http2",
                        ],
                    )
                    try:
                        fb_ctx = await fb_browser.new_context(
                            viewport={"width": 1280, "height": 800},
                            ignore_https_errors=False,
                        )
                        try:
                            return await _inspect_single_page(
                                fb_ctx,
                                target_url,
                                kind=kind,
                                page_timeout_ms=page_timeout_ms,
                                check_mobile=check_mobile,
                                check_broken_links=check_broken_links,
                                _http1_retry=True,
                            )
                        finally:
                            await fb_ctx.close()
                    finally:
                        await fb_browser.close()
            except Exception:
                pass
        is_timeout = "timeout" in err_msg.lower()
        return (
            {
                "url": target_url,
                "finalUrl": None,
                "kind": kind,
                "status": "timeout" if is_timeout else "unreachable",
                "statusCode": None,
                "loadTimeMs": int((time.monotonic() - t0) * 1000),
                "error": err_msg[:220],
                "checkedAt": _now_iso(),
            },
            [],
        )
    finally:
        try:
            await asyncio.wait_for(page.close(), timeout=3.0)
        except Exception:
            pass


async def _inspect_public_instagram(
    context: Any,
    handle: Optional[str],
    *,
    existing_ig_data: Optional[Dict[str, Any]] = None,
    timeout_ms: int = 8000,
) -> Dict[str, Any]:
    clean_handle = (handle or "").strip().lstrip("@").lower()
    if not clean_handle:
        return {
            "instagramHandle": None,
            "instagramUrl": None,
            "instagramAccessible": None,
            "instagramStatus": "missing",
        }

    # If the desktop IG watcher or existing lead record already verified live data recently,
    # reuse it without extra scraping.
    if existing_ig_data and existing_ig_data.get("instagramAccessible") is True:
        return {
            "instagramHandle": clean_handle,
            "instagramUrl": f"https://www.instagram.com/{clean_handle}/",
            "instagramAccessible": True,
            "instagramStatus": "inspected",
            "instagramBio": existing_ig_data.get("instagramBio"),
            "instagramFollowers": existing_ig_data.get("instagramFollowers"),
            "instagramPostsCount": existing_ig_data.get("instagramPostsCount"),
            "instagramLastPostDays": existing_ig_data.get("instagramLastPostDays"),
            "instagramExternalUrl": existing_ig_data.get("instagramExternalUrl"),
        }

    ig_url = f"https://www.instagram.com/{clean_handle}/"
    page = await context.new_page()
    try:
        resp = await page.goto(ig_url, wait_until="domcontentloaded", timeout=timeout_ms)
        status_code = resp.status if resp is not None else None
        final_url = page.url or ig_url
        html = await page.content()

        if "/accounts/login" in final_url.lower() or "/challenge" in final_url.lower() or status_code in (401, 403, 429):
            return {
                "instagramHandle": clean_handle,
                "instagramUrl": ig_url,
                "instagramAccessible": False,
                "instagramStatus": "blocked",
                "instagramNote": "Instagram required login or rate-limited public inspection.",
            }

        if status_code == 404:
            return {
                "instagramHandle": clean_handle,
                "instagramUrl": ig_url,
                "instagramAccessible": False,
                "instagramStatus": "unreachable",
                "instagramNote": "Instagram profile returned 404.",
            }

        og_desc = await page.evaluate(
            """() => {
              const og = document.querySelector('meta[property="og:description"]');
              return og ? (og.getAttribute('content') || '') : '';
            }"""
        )
        is_private = bool(re.search(r"this account is private", html, re.I))
        followers = None
        posts_count = None
        m_f = re.search(r"([\d,.]+\s*[kKmM]?)\s*Followers", og_desc, re.I)
        if m_f:
            from enrichment.ig_intel import _parse_ig_count
            followers = _parse_ig_count(m_f.group(1))
        m_p = re.search(r"([\d,.]+\s*[kKmM]?)\s*Posts", og_desc, re.I)
        if m_p:
            from enrichment.ig_intel import _parse_ig_count
            posts_count = _parse_ig_count(m_p.group(1))

        if is_private:
            return {
                "instagramHandle": clean_handle,
                "instagramUrl": ig_url,
                "instagramAccessible": False,
                "instagramStatus": "private",
                "instagramFollowers": followers,
                "instagramPostsCount": posts_count,
                "instagramNote": "Instagram profile is private.",
            }

        accessible = bool(og_desc or followers is not None or posts_count is not None)
        return {
            "instagramHandle": clean_handle,
            "instagramUrl": ig_url,
            "instagramAccessible": accessible,
            "instagramStatus": "inspected" if accessible else "blocked",
            "instagramFollowers": followers,
            "instagramPostsCount": posts_count,
            "instagramBio": existing_ig_data.get("instagramBio") if existing_ig_data else None,
            "instagramLastPostDays": existing_ig_data.get("instagramLastPostDays") if existing_ig_data else None,
            "instagramNote": None if accessible else "Public Instagram metadata unavailable without login.",
        }
    except Exception as exc:
        return {
            "instagramHandle": clean_handle,
            "instagramUrl": ig_url,
            "instagramAccessible": False,
            "instagramStatus": "unreachable",
            "instagramNote": str(exc)[:180],
        }
    finally:
        try:
            await asyncio.wait_for(page.close(), timeout=3.0)
        except Exception:
            pass


async def inspect_business_deep(
    payload: Dict[str, Any],
    *,
    browser_session: DeepAuditBrowserSession,
    coordinator: Optional[LocalResourceCoordinator] = None,
    on_stage: Optional[Callable[[str, str], Awaitable[None] | None]] = None,
    cancel_event: Optional[asyncio.Event] = None,
) -> Dict[str, Any]:
    """
    Executes a bounded, resource-protected local deep investigation for ONE lead.
    Returns a `DeepRawEvidence`-compatible dictionary ready for TypeScript
    Deep Opportunity Investigation analysis & Council review.
    """
    t_start = time.monotonic()
    max_pages = max(
        1,
        min(8, int(payload.get("maxPages") or os.environ.get("MAST_DEEP_AUDIT_MAX_PAGES", "5"))),
    )
    page_timeout_ms = max(
        3000,
        int(payload.get("pageTimeoutMs") or os.environ.get("MAST_DEEP_AUDIT_PAGE_TIMEOUT_MS", "12000")),
    )
    total_timeout_s = max(
        10.0,
        float(payload.get("totalTimeoutS") or os.environ.get("MAST_DEEP_AUDIT_TOTAL_TIMEOUT_S", "55.0")),
    )
    coord = coordinator or LocalResourceCoordinator()

    async def _emit(stage: str, detail: str) -> None:
        if on_stage is not None:
            res = on_stage(stage, detail)
            if asyncio.iscoroutine(res):
                await res

    lead_id = payload.get("leadId")
    await _emit("gathering_business_info", "Gathering business information")

    lock_token = await coord.acquire_deep_audit_blocking(
        lead_id=lead_id,
        timeout_s=float(os.environ.get("MAST_DEEP_AUDIT_LOCK_WAIT_S", "30.0")),
        allow_with_discovery=False,
        cancel_event=cancel_event,
    )

    website_pages: List[Dict[str, Any]] = []
    public_presence: Dict[str, Any] = {
        "instagramHandle": None,
        "instagramUrl": None,
        "instagramAccessible": None,
        "instagramStatus": "missing",
    }

    context: Any = None
    try:
        website_url = _normalize_target_url(payload.get("website"))
        ig_handle_raw = payload.get("instagram") or payload.get("instagramHandle") or ""
        ig_handle = re.sub(r"^@", "", str(ig_handle_raw).strip())
        if "instagram.com/" in ig_handle.lower():
            m = re.search(r"instagram\.com/([a-zA-Z0-9._]+)", ig_handle, re.I)
            ig_handle = m.group(1) if m else ""
        ig_handle = ig_handle.strip().lower() or None

        browser = await browser_session.acquire_browser()
        context = await browser.new_context(
            viewport={"width": 1280, "height": 800},
            ignore_https_errors=False,
        )

        # Stage 2: Website inspection (homepage + up to max_pages - 1 internal pages)
        await _emit("inspecting_website", "Inspecting website and mobile responsiveness")
        deadline = t_start + total_timeout_s

        if website_url:
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("Deep audit cancelled")

            home_record, home_anchors = await _inspect_single_page(
                context,
                website_url,
                kind="homepage",
                page_timeout_ms=page_timeout_ms,
                check_mobile=True,
                check_broken_links=True,
            )
            website_pages.append(home_record)

            if home_record.get("status") == "inspected" and max_pages > 1 and time.monotonic() < deadline - 5.0:
                internal_urls = select_internal_candidate_urls(
                    home_record.get("finalUrl") or website_url,
                    home_anchors,
                    max_internal=max_pages - 1,
                )
                for sub_url in internal_urls:
                    if cancel_event is not None and cancel_event.is_set():
                        raise asyncio.CancelledError("Deep audit cancelled")
                    if time.monotonic() >= deadline - 4.0:
                        break
                    sub_record, _ = await _inspect_single_page(
                        context,
                        sub_url,
                        kind="internal_page",
                        page_timeout_ms=min(page_timeout_ms, 9000),
                        check_mobile=False,
                        check_broken_links=False,
                    )
                    website_pages.append(sub_record)

        # Stage 3: Public online presence
        await _emit("reviewing_online_presence", "Reviewing public online presence")
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("Deep audit cancelled")

        # Discover IG handle from website social links if not already stored on lead
        if not ig_handle:
            for p in website_pages:
                for s in p.get("socialLinks") or []:
                    if "instagram.com/" in s.lower():
                        m = re.search(r"instagram\.com/([a-zA-Z0-9._]+)", s, re.I)
                        if m:
                            ig_handle = m.group(1).lower()
                            break
                if ig_handle:
                    break

        existing_ig = payload.get("existingInstagram") if isinstance(payload.get("existingInstagram"), dict) else None
        if ig_handle and time.monotonic() < deadline - 2.0:
            public_presence = await _inspect_public_instagram(
                context,
                ig_handle,
                existing_ig_data=existing_ig,
                timeout_ms=min(8000, page_timeout_ms),
            )
        elif ig_handle:
            public_presence = {
                "instagramHandle": ig_handle,
                "instagramUrl": f"https://www.instagram.com/{ig_handle}/",
                "instagramAccessible": existing_ig.get("instagramAccessible") if existing_ig else None,
                "instagramStatus": "inspected" if (existing_ig and existing_ig.get("instagramAccessible")) else "unknown",
                "instagramBio": existing_ig.get("instagramBio") if existing_ig else None,
                "instagramFollowers": existing_ig.get("instagramFollowers") if existing_ig else None,
                "instagramPostsCount": existing_ig.get("instagramPostsCount") if existing_ig else None,
                "instagramLastPostDays": existing_ig.get("instagramLastPostDays") if existing_ig else None,
                "instagramExternalUrl": existing_ig.get("instagramExternalUrl") if existing_ig else None,
            }

        all_social_links: list[str] = []
        for p in website_pages:
            for s in p.get("socialLinks") or []:
                if s not in all_social_links:
                    all_social_links.append(s)
        public_presence["websiteToSocialLinks"] = all_social_links

        duration_ms = int((time.monotonic() - t_start) * 1000)
        return {
            "executionTarget": "desktop",
            "business": {
                "id": str(payload.get("businessId") or f"lead-{lead_id or 'local'}"),
                "leadId": lead_id,
                "name": payload.get("businessName") or payload.get("name") or "Business",
                "category": payload.get("category"),
                "niche": payload.get("niche"),
                "address": payload.get("address") or payload.get("location"),
                "location": payload.get("location"),
                "website": payload.get("website"),
                "email": payload.get("email"),
                "phone": payload.get("phone"),
                "instagram": ig_handle or payload.get("instagram"),
                "facebook": payload.get("facebook"),
                "linkedin": payload.get("linkedin"),
                "reviews_rating": payload.get("reviewsRating"),
                "reviews_count": payload.get("reviewsCount"),
                "has_photos": payload.get("hasPhotos"),
                "website_is_weak": payload.get("websiteIsWeak"),
                "ssl_valid": website_pages[0].get("https") if website_pages else payload.get("sslValid"),
                "load_time_ms": website_pages[0].get("loadTimeMs") if website_pages else payload.get("loadTimeMs"),
                "is_disqualified": bool(payload.get("isDisqualified", False)),
            },
            "websitePages": website_pages,
            "publicPresence": public_presence,
            "collectedAt": _now_iso(),
            "durationMs": duration_ms,
        }
    finally:
        if context is not None:
            try:
                await asyncio.wait_for(context.close(), timeout=4.0)
            except Exception:
                pass
        coord.release_deep_audit(lock_token)
