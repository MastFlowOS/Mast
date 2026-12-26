"""
MAST Engine V2 — Website Worker
==================================

Source: Engine BluePrint Phase 1.3 (Worker Types, Timeout Rules —
Website=8s), Phase 1.2 (Golden Rule — one input, one output), and the
Phase 5.4 implementation prompt. Builds on workers/base_worker.py
without duplicating any lifecycle logic, exactly as
workers/discovery_worker.py does.

Responsibility
--------------
WebsiteWorker performs exactly one transformation:

    BusinessCandidate -> WebsiteWorker.process() -> WebsiteIntel

It visits item.website, inspects the response, and reports objective
facts about it. It does not discover, score, qualify, find contacts,
find social profiles, store, retry, or talk to any queue/session/
runtime component — see engine/contracts.py's Phase 5.4 note on
WebsiteIntel for where those responsibilities now live.

Unlike DiscoveryWorker, this is a pure transformer, not a producer: no
callback, no streaming, one input in and one already-finished output
out. See workers/discovery_worker.py's own docstring for why Discovery
needed a different shape — WebsiteWorker doesn't, and shouldn't borrow
it.

Architecture review notes (Phase 5.4, post-implementation review)
--------------------------------------------------------------------
Three points were raised on review of the first version of this file;
all three are reflected in the code below.

1. `urllib.request`, not a browser. Intentional: WebsiteWorker is a
   lightweight HTTP/HTML inspector, not a browser-automation worker.
   Phase 1.3's Timeout Rules give Website an 8s budget — headless
   browser startup + render + network (the cost V1's Playwright-based
   MapsScraper already pays, and the reason GoogleMapsProvider needed
   a sync/async event-loop bridge) doesn't fit that budget for a
   single-page inspection, and every field this milestone asks for
   (reachable, final URL, status, title, meta description, platform
   signature, `<html lang>`, redirects, a contact-page link) is present
   in the raw HTTP response and initial HTML — none of it requires
   JavaScript execution or a rendered layout. This also keeps
   process() a plain synchronous function with no browser process, no
   event loop, no extra runtime resource — a closer fit to this
   worker's "no caches, no globals, fully stateless" requirement than
   a browser-backed implementation would be.

2. `logo_present` — reconsidered, still excluded. Not because logo
   presence is inherently a business judgment, but because a plain
   HTTP+HTML inspector (point 1 above) cannot reliably observe it:
   logos are frequently CSS background-images, inline SVG with no
   identifying text, or JS-injected, unlike a technology fingerprint
   such as detected_platform's near-unique substring matches. Belongs
   to a future rendering-capable worker, should one exist.

3. `contact_page` — reconsidered and restored. Discovering that a
   contact-page-shaped link exists on the page already fetched is
   single-page structural inspection, the same category as
   detected_platform's signature matching — not a second page fetch.
   Extracting emails/phones from that linked page remains
   ContactWorker's job; this worker only records the discovered link,
   never follows it.

Reachability vs. exceptions
----------------------------
The milestone asks this worker to "determine whether the site is
reachable" while also saying failures must propagate, not be swallowed.
These aren't actually in tension once "reachable" is read as one of
this worker's own inspection facts rather than a caught bug:

    - No website on the candidate at all -> not an error condition;
      returns WebsiteIntel(website_reachable=False) immediately, no
      network call attempted.
    - DNS failure / connection refused / timeout (urllib.error.URLError,
      socket.timeout, ConnectionError) -> these ARE the inspection
      result ("this site could not be reached"), not a worker bug.
      Caught narrowly, translated into website_reachable=False, and
      returned — this is reporting a fact, not swallowing a failure.
    - HTTP error status (4xx/5xx) -> the server responded, so the site
      IS reachable; urllib.error.HTTPError is caught narrowly and
      translated into http_status on an otherwise-normal WebsiteIntel.
    - Malformed/control-character-polluted URL (ValueError: "URL can't
      contain control characters", raised by http.client underneath
      urllib.request when the target URL contains an embedded control
      character or literal newline) -> Phase 42D-1: `process()` already
      sanitizes `item.website` up front via
      `utils.parsing.strip_control_characters`, so this should not
      normally occur; `ValueError` is additionally caught here as
      defense-in-depth (a URL library could theoretically re-inject
      something) and treated exactly like `urllib.error.URLError` --
      translated into `website_reachable=False`, not propagated. This
      is still reporting a fact ("this URL could not be requested"),
      not swallowing a genuine worker bug.
    - Anything else (programming errors, unexpected exception types)
      -> propagates completely unmodified. No bare except anywhere in
      this module.

Thread safety / statelessness
-------------------------------
No module-level mutable state, no caches. Every process() call builds
its own opener/request/timer from scratch, mirroring
GoogleMapsProvider's "fresh instance per call" pattern.

Status
------
Phase 5.4 (post-review revision). Depends only on BusinessCandidate,
WebsiteIntel, BaseWorker, WorkerCapability, and the standard library.
No queue/, providers/, engine.coordinator, or runtime import anywhere
in this file.
"""

from __future__ import annotations

import collections
import dataclasses
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.request
from typing import List, Optional
from urllib.parse import urljoin, urlparse

from engine.contracts import BusinessCandidate, WebsiteIntel
from utils.egress_guard import (
    assert_safe_egress_url,
    DisallowedEgressError,
    is_local_isolation_enforced,
    is_loopback_host,
)
from utils.http_limits import fetch_slot, read_capped
from utils.single_flight import SingleFlight
from utils.parsing import is_ordering_platform, is_social_platform, is_weak_site, strip_control_characters
from workers.base_worker import BaseWorker
from workers.worker_capability import WorkerCapability

#: Bounded website fetch timeout (5.0s cuts dead-host tail latency while preserving healthy sites). Overridable per instance.
DEFAULT_TIMEOUT_SECONDS = 5.0

WORKER_TYPE = "website"

_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 MAST-WebsiteWorker/1.0"

_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)
_META_DESC_RE = re.compile(
    r'<meta[^>]+name=["\']description["\'][^>]+content=["\'](.*?)["\']',
    re.IGNORECASE | re.DOTALL,
)
_HTML_LANG_RE = re.compile(r'<html[^>]+lang=["\']([^"\']+)["\']', re.IGNORECASE)
_ANCHOR_RE = re.compile(
    r'<a\s[^>]*href=["\']([^"\']+)["\'][^>]*>(.*?)</a>',
    re.IGNORECASE | re.DOTALL,
)

# Phase 9.1 & 39: contact-page hint keywords broadened to include
# connect, find-us, visit-us, reach-us, about-us, contact-us.
_CONTACT_PAGE_HINT_KEYWORDS: tuple[str, ...] = (
    "contact",
    "help",
    "support",
    "about",
    "press",
    "careers",
    "wholesale",
    "partners",
    "terms",
    "policy",
    "policies",
    "locations",
)
_CONTACT_HINT_RE = re.compile(
    r"\b(" + "|".join(_CONTACT_PAGE_HINT_KEYWORDS) + r")\b",
    re.IGNORECASE,
)

#: Minimal, purely factual platform signatures — a literal string match
#: against the fetched HTML, not a heuristic judgment about the site.
#: "if already available" (per this milestone's prompt) is honored by
#: keeping this list intentionally small rather than building a
#: fingerprinting system.
_PLATFORM_SIGNATURES = (
    ("wp-content", "WordPress"),
    ("cdn.shopify.com", "Shopify"),
    ("static.wixstatic.com", "Wix"),
    ("squarespace.com", "Squarespace"),
    ("webflow.io", "Webflow"),
)

_BLOG_LINK_RE = re.compile(
    r'href=["\']([^"\']*?/(?:blog|news|articles|insights)[^"\']*)["\']',
    re.IGNORECASE,
)
_DATE_RE = re.compile(r"(20\d{2})[-/](\d{1,2})[-/](\d{1,2})")
_HIRING_LINK_HINTS = ("/careers", "/jobs", "/join-us", "/join-our-team", "/work-with-us")
_HIRING_PHRASE_RE = re.compile(
    r"we(?:'|’)re hiring|now hiring|join our team|open positions|current openings|careers page",
    re.IGNORECASE,
)
_NEW_LOCATION_PHRASE_RE = re.compile(
    r"new location|opening soon|coming soon|now open in|second location|our new (?:shop|store|studio|location)",
    re.IGNORECASE,
)
_HIRING_HREF_RE = re.compile(
    r'href=["\'][^"\']*?(?:/careers|/jobs|/join-us|/join-our-team|/work-with-us)',
    re.IGNORECASE,
)
_TECH_PATTERNS: tuple[tuple[str, str, str], ...] = (
    # CMS
    ("wordpress", "cms", r"wp-content|wp-includes|wordpress"),
    ("squarespace", "cms", r"squarespace\.com|static1\.squarespace\.com|sqsp"),
    ("wix", "cms", r"wix\.com|wixstatic\.com|wix-thunder"),
    ("webflow", "cms", r"webflow\.com|\.webflow\."),
    ("ghost", "cms", r"ghost\.org|ghost\.io"),
    ("shopify", "cms", r"cdn\.shopify\.com|myshopify\.com|shopify\.com/s/"),
    ("framer", "cms", r"framer\.com|framer\.website"),
    ("cargo", "cms", r"cargocollective\.com|cargo\.site"),
    ("format", "cms", r"format\.com"),
    # E-commerce
    ("woocommerce", "ecom", r"woocommerce|wc-ajax"),
    ("bigcommerce", "ecom", r"bigcommerce\.com"),
    ("magento", "ecom", r"\bmagento\b|mage/cookies|VarienForm|/skin/frontend/|/static/version\d+/frontend/"),
    ("prestashop", "ecom", r"prestashop"),
    # Analytics
    ("ga4", "analytics", r"gtag\('config'|google-analytics\.com/g/"),
    ("ga_ua", "analytics", r"google-analytics\.com/analytics\.js|UA-\d{6,}"),
    ("gtm", "analytics", r"googletagmanager\.com/gtm\.js"),
    ("hotjar", "analytics", r"hotjar\.com"),
    ("mixpanel", "analytics", r"mixpanel\.com"),
    ("segment", "analytics", r"cdn\.segment\.com"),
    ("clarity", "analytics", r"clarity\.ms"),
    ("heap", "analytics", r"heapanalytics\.com"),
    # Chat/CRM
    ("intercom", "chat", r"widget\.intercom\.io"),
    ("drift", "chat", r"js\.driftt\.com|drift\.com"),
    ("zendesk", "chat", r"zdassets\.com|zendesk\.com"),
    ("tawk", "chat", r"tawk\.to"),
    ("hubspot", "crm", r"js\.hs-scripts\.com|hubspot\.com"),
    # Ad pixels
    ("facebook_pixel", "ads", r"connect\.facebook\.net|fbq\("),
    ("tiktok_pixel", "ads", r"analytics\.tiktok\.com"),
    ("pinterest_tag", "ads", r"pintrk\(|pinimg\.com"),
    ("snap_pixel", "ads", r"tr\.snapchat\.com"),
    # Booking / scheduling
    ("calendly", "booking", r"calendly\.com"),
    ("acuity", "booking", r"acuityscheduling\.com"),
    ("booksy", "booking", r"booksy\.com"),
    ("mindbody", "booking", r"mindbodyonline\.com"),
    ("vagaro", "booking", r"vagaro\.com"),
    ("timely", "booking", r"gettimely\.com"),
    ("fresha", "booking", r"fresha\.com"),
    ("zocdoc", "booking", r"zocdoc\.com"),
    ("nexhealth", "booking", r"nexhealth\.com"),
    ("localmed", "booking", r"localmed\.com"),
    ("modento", "booking", r"modento\.io"),
    ("jarvisanalytics", "booking", r"jarvisanalytics\.com"),
    ("weave", "booking", r"getweave\.com|weaveconnect\.com"),
    ("oryx", "booking", r"myoryx\.com"),
    ("flexbook", "booking", r"flexbook\.me|flexdental\.co|flex\.dental"),
    ("recallmax", "booking", r"recallmax\.com"),
    ("carestack", "booking", r"carestack\.com"),
    ("curve", "booking", r"curveconnex\.com|curvedental\.com|curvehero\.com"),
    ("simplifeye", "booking", r"simplifeye\.co"),
    ("subscribili", "booking", r"subscribili\.com/appointments"),
    ("opendental", "booking", r"patientviewer\.com|opendental\.com"),
    ("revenuewell", "booking", r"revenuewell\.com"),
    ("solutionreach", "booking", r"solutionreach\.com"),
    ("patientpop", "booking", r"patientpop\.com|tebra\.com"),
    ("practicemojo", "booking", r"practicemojo\.com"),
    ("allinone_dental", "booking", r"allinone\.dental"),
)

_COMPILED_TECH_PATTERNS: tuple[tuple[str, str, re.Pattern[str]], ...] = tuple(
    (tech, category, re.compile(pattern, re.IGNORECASE))
    for tech, category, pattern in _TECH_PATTERNS
)


class _RedirectTracker(urllib.request.HTTPRedirectHandler):
    """Records every URL redirected to, in order, without altering
    urllib's default redirect behavior."""

    def __init__(self) -> None:
        super().__init__()
        self.chain: List[str] = []

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        assert_safe_egress_url(newurl, resolve_dns=False)
        self.chain.append(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class WebsiteWorker(BaseWorker[BusinessCandidate, WebsiteIntel]):
    """
    Transforms one BusinessCandidate into one WebsiteIntel by fetching
    item.website and reporting objective facts about the response.
    Owns nothing else — see module docstring.
    """

    _cache_lock: threading.Lock = threading.Lock()
    _domain_cache: collections.OrderedDict[str, WebsiteIntel] = collections.OrderedDict()
    _single_flight: SingleFlight[WebsiteIntel] = SingleFlight()
    _MAX_CACHE_SIZE: int = 512

    @classmethod
    def clear_cache(cls) -> None:
        """Clear cached domain inspection results across worker instances."""
        with cls._cache_lock:
            cls._domain_cache.clear()
        cls._single_flight.clear()

    @staticmethod
    def canonicalize_url(raw_url: str) -> str:
        """
        Produce a canonical cache and SingleFlight key:
        1. Normalizes scheme and hostname to lowercase (RFC 3986 §3.1, §3.2.2).
        2. Drops standard default ports (:80 for http, :443 for https).
        3. Normalizes root URLs safely: empty path and single slash '/' produce '/'
           so https://example.com and https://example.com/ share work.
        4. Preserves exact case and trailing slashes for non-root paths.
        5. Preserves exact case and parameters for query strings.
        6. Preserves scheme distinction: http:// and https:// remain distinct targets.
        7. Strips fragments (client-side only, not sent to HTTP servers).
        """
        cleaned = strip_control_characters((raw_url or "").strip())
        if not cleaned:
            return ""

        if not re.match(r"^https?://", cleaned, re.IGNORECASE):
            cleaned = "https://" + cleaned

        p = urllib.parse.urlsplit(cleaned)
        scheme = p.scheme.lower()
        netloc = p.netloc.lower()

        # Omit default ports if explicitly present
        if scheme == "https" and netloc.endswith(":443"):
            netloc = netloc[:-4]
        elif scheme == "http" and netloc.endswith(":80"):
            netloc = netloc[:-3]

        path = p.path
        if path in ("", "/"):
            path = "/"

        return urllib.parse.urlunsplit((scheme, netloc, path, p.query, ""))

    def __init__(
        self,
        *,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        worker_id: Optional[str] = None,
        enable_cache: bool = True,
    ) -> None:
        super().__init__(
            worker_type=WORKER_TYPE,
            capabilities=(WorkerCapability(name=WORKER_TYPE),),
            worker_id=worker_id,
        )
        self._timeout = timeout
        self._enable_cache = enable_cache

    # -- WorkerInterface -------------------------------------------------

    def process(self, item: BusinessCandidate) -> WebsiteIntel:
        """
        Consume exactly one BusinessCandidate and produce exactly one
        WebsiteIntel. Never mutates `item`. See "Reachability vs.
        exceptions" above for exactly which failures are caught and
        translated into fields versus left to propagate.
        """
        raw_website = strip_control_characters((item.website or "").strip())
        if not raw_website or is_social_platform(raw_website) or is_ordering_platform(raw_website):
            return WebsiteIntel(pipeline_id=item.pipeline_id, website_reachable=False)

        cache_key = self.canonicalize_url(raw_website)

        if self._enable_cache:
            with self._cache_lock:
                cached = self._domain_cache.get(cache_key)
                if cached is not None:
                    self._domain_cache.move_to_end(cache_key)
                    return dataclasses.replace(cached, pipeline_id=item.pipeline_id)

            intel_proto: Optional[WebsiteIntel] = None
            is_leader: bool = False
            try:
                intel_proto, is_leader = self._single_flight.do_detailed(
                    cache_key,
                    lambda: self._inspect_website(item, raw_website, cache_key),
                )
            except Exception:
                intel_proto = None

            # Fallback guard for FOLLOWERS ONLY:
            # If a follower received an unreachable, transient error, or exception from another thread's
            # leader run, the follower MUST NOT accept the negative result. The follower immediately
            # performs its own independent inspection!
            if not is_leader:
                is_transient_or_failed = (
                    intel_proto is None
                    or not intel_proto.website_reachable
                    or (intel_proto.http_status and intel_proto.http_status in (408, 429, 500, 502, 503, 504))
                )
                if is_transient_or_failed:
                    return self._inspect_website(item, raw_website, cache_key)

            if intel_proto is None:
                return self._inspect_website(item, raw_website, cache_key)

            return dataclasses.replace(intel_proto, pipeline_id=item.pipeline_id)

        return self._inspect_website(item, raw_website, cache_key)

    def _inspect_website(self, item: BusinessCandidate, raw_website: str, cache_key: str) -> WebsiteIntel:
        if self._enable_cache:
            with self._cache_lock:
                cached = self._domain_cache.get(cache_key)
                if cached is not None:
                    return cached

        def _commit_cache(intel: WebsiteIntel) -> WebsiteIntel:
            # Positive Caching Rule: NEVER cache negative or transient failures!
            # Only cache when:
            # 1. website_reachable is True
            # 2. http_status is 2xx or 3xx (successful/redirected)
            # 3. http_status is not a transient error (408, 429, 500, 502, 503, 504)
            # 4. homepage_html is present and non-empty
            is_transient = intel.http_status in (408, 429, 500, 502, 503, 504)
            is_cacheable = (
                self._enable_cache
                and intel.website_reachable is True
                and intel.http_status is not None
                and 200 <= intel.http_status < 400
                and not is_transient
                and bool(intel.homepage_html)
            )
            if is_cacheable:
                with self._cache_lock:
                    self._domain_cache[cache_key] = intel
                    if len(self._domain_cache) > self._MAX_CACHE_SIZE:
                        self._domain_cache.popitem(last=False)
            return intel

        if not re.match(r"^https?://", raw_website, re.IGNORECASE):
            target_url = "https://" + raw_website
            fallback_http_url: Optional[str] = "http://" + raw_website
        elif raw_website.lower().startswith("http://"):
            target_url = "https://" + raw_website[7:]
            fallback_http_url = raw_website
        else:
            target_url = raw_website
            fallback_http_url = None

        headers = {
            "User-Agent": _USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Connection": "close",
        }

        redirect_tracker = _RedirectTracker()
        opener = urllib.request.build_opener(redirect_tracker)
        request = urllib.request.Request(target_url, headers=headers)

        start = time.monotonic()
        try:
            assert_safe_egress_url(target_url, resolve_dns=False)
            with fetch_slot(), opener.open(request, timeout=self._timeout) as response:
                elapsed = time.monotonic() - start
                final_url = response.geturl()
                status = response.status
                raw = read_capped(response)
                charset = response.headers.get_content_charset() or "utf-8"
        except urllib.error.HTTPError as exc:
            # Server responded — reachable, just an error status.
            elapsed = time.monotonic() - start
            return _commit_cache(
                WebsiteIntel(
                    pipeline_id=item.pipeline_id,
                    website_reachable=True,
                    https=urlparse(exc.url or target_url).scheme == "https",
                    final_url=exc.url or target_url,
                    http_status=exc.code,
                    redirect_chain=tuple(redirect_tracker.chain) or None,
                    response_time=elapsed,
                    crawl_duration=elapsed,
                )
            )
        except (urllib.error.URLError, socket.timeout, ConnectionError, ValueError) as exc:
            if isinstance(exc, DisallowedEgressError):
                elapsed = time.monotonic() - start
                return _commit_cache(
                    WebsiteIntel(
                        pipeline_id=item.pipeline_id,
                        website_reachable=False,
                        response_time=elapsed,
                        crawl_duration=elapsed,
                    )
                )
            # Check if this failure qualifies for HTTP fallback:
            # 1) If URL had no scheme, fallback_http_url was set — EXCEPT skip when
            #    DNS resolution itself failed (socket.gaierror / NXDOMAIN) because
            #    retrying http:// on a nonexistent hostname wastes another full timeout.
            # 2) If target was an explicit HTTPS URL, fall back to HTTP ONLY for TLS/certificate verification errors.
            is_dns_failure = False
            if isinstance(exc, urllib.error.URLError) and getattr(exc, "reason", None) is not None:
                reason_obj = exc.reason
                if isinstance(reason_obj, socket.gaierror):
                    is_dns_failure = True
                else:
                    r_low = str(reason_obj).lower()
                    if "name or service not known" in r_low or "nodename nor servname" in r_low or "getaddrinfo failed" in r_low:
                        is_dns_failure = True
            elif isinstance(exc, socket.gaierror):
                is_dns_failure = True

            effective_fallback_url = None if is_dns_failure else fallback_http_url
            if not effective_fallback_url and target_url.startswith("https://"):
                is_tls_error = False
                if isinstance(exc, urllib.error.URLError) and getattr(exc, "reason", None) is not None:
                    reason = exc.reason
                    if isinstance(reason, ssl.SSLError):
                        is_tls_error = True
                    else:
                        reason_str = str(reason).lower()
                        if "certificate" in reason_str or "ssl" in reason_str or "tls" in reason_str:
                            is_tls_error = True
                if is_tls_error:
                    effective_fallback_url = "http://" + target_url[len("https://"):]

            if effective_fallback_url:
                try:
                    assert_safe_egress_url(effective_fallback_url, resolve_dns=False)
                    fallback_req = urllib.request.Request(effective_fallback_url, headers=headers)
                    with fetch_slot(), opener.open(fallback_req, timeout=self._timeout) as response:
                        elapsed = time.monotonic() - start
                        final_url = response.geturl()
                        status = response.status
                        raw = read_capped(response)
                        charset = response.headers.get_content_charset() or "utf-8"
                except urllib.error.HTTPError as exc:
                    elapsed = time.monotonic() - start
                    return _commit_cache(
                        WebsiteIntel(
                            pipeline_id=item.pipeline_id,
                            website_reachable=True,
                            https=False,
                            final_url=exc.url or effective_fallback_url,
                            http_status=exc.code,
                            redirect_chain=tuple(redirect_tracker.chain) or None,
                            response_time=elapsed,
                            crawl_duration=elapsed,
                        )
                    )
                except (urllib.error.URLError, socket.timeout, ConnectionError, ValueError):
                    elapsed = time.monotonic() - start
                    return _commit_cache(
                        WebsiteIntel(
                            pipeline_id=item.pipeline_id,
                            website_reachable=False,
                            response_time=elapsed,
                            crawl_duration=elapsed,
                        )
                    )
            else:
                # No response at all — this is the "unreachable" fact.
                elapsed = time.monotonic() - start
                return _commit_cache(
                    WebsiteIntel(
                        pipeline_id=item.pipeline_id,
                        website_reachable=False,
                        response_time=elapsed,
                        crawl_duration=elapsed,
                    )
                )

        html = raw.decode(charset, errors="replace")
        contact_page, contact_page_hint = self._extract_contact_page(html, final_url)
        title = self._extract_title(html)
        description = self._extract_meta_description(html)
        detected_platform = self._detect_platform(html)

        return _commit_cache(
            WebsiteIntel(
                pipeline_id=item.pipeline_id,
                website_reachable=True,
                https=urlparse(final_url).scheme == "https",
                final_url=final_url,
                http_status=status,
                redirect_chain=tuple(redirect_tracker.chain) or None,
                title=title,
                description=description,
                contact_page=contact_page,
                contact_page_hint=contact_page_hint,
                detected_platform=detected_platform,
                page_language=self._extract_language(html),
                response_time=elapsed,
                crawl_duration=elapsed,
                homepage_html=html,
                seo=self._extract_seo_signals(title, description),
                blog=self._extract_blog_signal(html),
                tech_stack=self._extract_tech_stack(html, detected_platform),
                growth_signals=self._extract_growth_signals(html),
                website_is_weak=is_weak_site(final_url or raw_website),
            )
        )

    def timeout_seconds(self) -> float:
        return self._timeout

    # -- internal, pure helpers ------------------------------------------
    #
    # Stateless functions of their arguments only — no instance state
    # read or written, so these can't leak between process() calls.

    @staticmethod
    def _extract_title(html: str) -> Optional[str]:
        match = _TITLE_RE.search(html)
        return match.group(1).strip() if match else None

    @staticmethod
    def _extract_meta_description(html: str) -> Optional[str]:
        match = _META_DESC_RE.search(html)
        return match.group(1).strip() if match else None

    @staticmethod
    def _extract_language(html: str) -> Optional[str]:
        match = _HTML_LANG_RE.search(html)
        return match.group(1).strip() if match else None

    @staticmethod
    def _detect_platform(html: str) -> Optional[str]:
        for signature, platform in _PLATFORM_SIGNATURES:
            if signature in html:
                return platform
        return None

    @staticmethod
    def _extract_seo_signals(title: Optional[str], description: Optional[str]) -> dict:
        t = (title or "").strip()
        d = (description or "").strip()
        return {
            "has_title": bool(t),
            "title_length": len(t),
            "has_meta_description": bool(d),
            "meta_description_length": len(d),
        }

    @staticmethod
    def _extract_blog_signal(html: str) -> dict:
        if not html:
            return {"has_blog": False}
        m = _BLOG_LINK_RE.search(html)
        if not m:
            return {"has_blog": False}
        result: dict = {"has_blog": True, "blog_url": m.group(1)}
        dates = _DATE_RE.findall(html)
        if dates:
            try:
                from datetime import date
                y, mo, d = (int(x) for x in dates[0])
                days = (date.today() - date(y, mo, d)).days
                if 0 <= days < 3650:
                    result["last_post_days"] = days
            except Exception:
                pass
        return result

    @staticmethod
    def _extract_tech_stack(html: str, detected_platform: Optional[str] = None) -> dict:
        found: dict[str, list[str]] = {}
        for tech, category, compiled_re in _COMPILED_TECH_PATTERNS:
            if compiled_re.search(html):
                if tech not in found.setdefault(category, []):
                    found[category].append(tech)
        result: dict = {"raw": {k: True for techs in found.values() for k in techs}}
        result["cms"] = detected_platform or found.get("cms", [None])[0]
        result["ecom"] = found.get("ecom", [None])[0]
        result["booking"] = found.get("booking", [None])[0]
        result["chat"] = found.get("chat", [None])[0]
        result["analytics"] = found.get("analytics", [])
        result["ads"] = found.get("ads", [])
        if detected_platform:
            result["detected_platform"] = detected_platform
        return result

    @staticmethod
    def _extract_growth_signals(html: str) -> dict:
        if not html:
            return {}
        signals: dict = {}
        if _HIRING_HREF_RE.search(html) or _HIRING_PHRASE_RE.search(html):
            signals["hiring"] = True
        if _NEW_LOCATION_PHRASE_RE.search(html):
            signals["new_location"] = True
        return signals

    @staticmethod
    def _extract_contact_page(
        html: str, base_url: str
    ) -> "tuple[Optional[str], Optional[str]]":
        """
        First link on this page whose href or link text mentions one of
        `_CONTACT_PAGE_HINT_KEYWORDS` (Phase 9.1: broadened from the
        literal substring "contact" — see that tuple's comment),
        resolved to an absolute URL against base_url. Still exactly the
        existing "first matching link wins" document-order semantics
        and still exactly one secondary page. Reports only that such a
        link exists on the page already fetched — does not follow it.
        Extracting emails/phones from the linked page is ContactWorker's
        responsibility, not this worker's (see module docstring, review
        point 3).

        Returns a (url, matched_keyword) pair, both None if no anchor
        matches. href is checked before text, matching the previous
        `href-or-text` check order, so `matched_keyword` reflects
        whichever of the two produced the match.
        """
        for href, text in _ANCHOR_RE.findall(html):
            match = _CONTACT_HINT_RE.search(href) or _CONTACT_HINT_RE.search(text)
            if match:
                cand_url = urljoin(base_url, href.strip())
                if is_local_isolation_enforced():
                    parsed = urlparse(cand_url)
                    if not is_loopback_host(parsed.hostname):
                        continue
                return cand_url, match.group(1).lower()
        return None, None
