"""
Mast Lead Engine — On-Demand Business Owner Finder & Email Verifier.

Multi-source OSINT pipeline designed to discover a business owner's full name,
role/title, and direct outreach channels (email, phone, personal Instagram,
LinkedIn) on demand.

Extraction layers:
  1. Website deep crawl (/about, /team, /our-story, /leadership, /contact,
     /privacy, /terms, /impressum), JSON-LD / schema.org, meta author tags,
     footer copyright lines, and WordPress `/wp-json/wp/v2/users`.
  2. Instagram bio @mention parsing + bio-link hub hopping (Linktree, Beacons,
     Carrd, Stan Store, Campsite, Taplink).
  3. Yelp "Meet the Business Owner" + Facebook Page meta/intro + Google Maps
     owner review-reply / snippet signals.
  4. Search engine OSINT dorking (DuckDuckGo HTML/Lite — business owner,
     LinkedIn profile, Yelp listing, and public LLC/company filings).
  5. Public RDAP / WHOIS domain registrant lookup (filtering privacy proxies).
  6. Optional LLM synthesis (OpenRouter / DeepSeek when configured) strictly
     grounded in collected evidence snippets, plus deterministic regex fallback.
  7. Optional paid enrichment API fallback (Apollo / Hunter) when API keys
     are configured in environment variables.
  8. Domain email permutation + DNS-over-HTTPS MX + SMTP verification with
     catch-all detection.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import smtplib
import socket
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qs, quote_plus, unquote, urljoin, urlparse

import aiohttp
from bs4 import BeautifulSoup

from utils.parsing import (
    clean_url,
    domain_of,
    extract_emails,
    extract_ig_urls,
    extract_linkedin_urls,
    extract_phones,
    is_valid_email,
    is_valid_ig_handle,
    origin_of,
    pick_best_phone,
)
from utils.runtime import get_logger, random_ua

log = get_logger("owner_finder")

# ─── Constants & Filters ──────────────────────────────────────────────────────

_OWNER_PATHS = (
    "/about",
    "/about-us",
    "/our-story",
    "/team",
    "/our-team",
    "/leadership",
    "/founders",
    "/people",
    "/staff",
    "/contact",
    "/contact-us",
    "/impressum",
    "/privacy",
    "/privacy-policy",
    "/terms",
)

_BIO_LINK_HOSTS = frozenset({
    "linktr.ee",
    "beacons.ai",
    "stan.store",
    "campsite.bio",
    "bio.site",
    "taplink.cc",
    "carrd.co",
    "solo.to",
    "lnk.bio",
    "hoo.be",
})

_FREE_EMAIL_DOMAINS = frozenset({
    "gmail.com",
    "yahoo.com",
    "hotmail.com",
    "outlook.com",
    "icloud.com",
    "aol.com",
    "proton.me",
    "protonmail.com",
    "me.com",
    "live.com",
    "msn.com",
})

_GENERIC_LOCAL_PARTS = frozenset({
    "info",
    "contact",
    "hello",
    "hi",
    "hey",
    "team",
    "support",
    "help",
    "sales",
    "admin",
    "office",
    "careers",
    "jobs",
    "billing",
    "accounts",
    "bookings",
    "booking",
    "appointments",
    "noreply",
    "no-reply",
    "donotreply",
    "privacy",
    "legal",
    "press",
    "media",
    "marketing",
    "orders",
    "service",
    "reception",
    "frontdesk",
    "mail",
    "webmaster",
})

_PRIVACY_PROXY_HINTS = (
    "redacted",
    "privacy",
    "proxy",
    "whoisguard",
    "withheld",
    "domains by proxy",
    "contact privacy",
    "perfect privacy",
    "identity protect",
    "gdpr masked",
    "data protected",
    "not disclosed",
    "statutory masking",
    "registrar",
)

_NON_PERSON_WORDS = frozenset({
    "llc",
    "inc",
    "ltd",
    "corp",
    "corporation",
    "company",
    "studio",
    "agency",
    "group",
    "salon",
    "spa",
    "bakery",
    "cafe",
    "coffee",
    "restaurant",
    "bar",
    "grill",
    "kitchen",
    "clinic",
    "dental",
    "medical",
    "realty",
    "properties",
    "solutions",
    "services",
    "consulting",
    "media",
    "digital",
    "marketing",
    "design",
    "web",
    "admin",
    "administrator",
    "wordpress",
    "editor",
    "author",
    "staff",
    "team",
    "owner",
    "founder",
    "manager",
    "support",
    "contact",
    "welcome",
    "about",
    "home",
    "privacy",
    "policy",
    "terms",
    "copyright",
    "rights",
    "reserved",
})

_ROLE_WORDS_RE = (
    r"(?i:co[-\s]?founder|founder|owner|proprietor|ceo|chief executive|"
    r"managing partner|managing director|president|principal|director)"
)

_NAME_TOKEN = r"[A-Z][a-zA-Z'\-]{1,20}"
_FULL_NAME = rf"({_NAME_TOKEN}\s+{_NAME_TOKEN}(?:\s+{_NAME_TOKEN})?)"

_FOUNDED_BY_RE = re.compile(
    rf"(?i:founded|started|created|owned|run|led)\s+(?i:by)\s+{_FULL_NAME}",
)
_ROLE_NAME_RE = re.compile(
    rf"(?:{_ROLE_WORDS_RE})\s*[:\-–—,]?\s*{_FULL_NAME}",
)
_NAME_ROLE_RE = re.compile(
    rf"{_FULL_NAME}\s*[,\-–—|]\s*({_ROLE_WORDS_RE})",
)
_COPYRIGHT_NAME_RE = re.compile(
    rf"(?:©|(?i:copyright))\s*(?:\d{{4}}(?:\s*[-–]\s*\d{{4}})?\s*)?{_FULL_NAME}",
)
_MEET_OWNER_RE = re.compile(
    rf"(?i:meet\s+(?:the\s+)?(?:owner|founder)|hi,?\s+i['’]?m|my\s+name\s+is)\s+{_FULL_NAME}",
)
_IG_FOUNDER_MENTION_RE = re.compile(
    r"(?:founded|owned|by|founder|owner|ceo)\s*(?::|by)?\s*@([a-zA-Z0-9_.]{2,30})",
    re.IGNORECASE,
)
_LINKEDIN_TITLE_RE = re.compile(
    rf"^{_FULL_NAME}\s*[-–|]\s*([^|\n]{{2,80}})",
)


# ─── Name & Entity Helpers ────────────────────────────────────────────────────

def _is_plausible_person_name(name: str, business_name: str = "") -> bool:
    """Validate that a candidate string looks like a real 2-3 word human name."""
    if not name:
        return False
    cleaned = re.sub(r"\s+", " ", name.strip())
    parts = cleaned.split(" ")
    if not (2 <= len(parts) <= 3):
        return False
    biz_lower = (business_name or "").lower().strip()
    if biz_lower and cleaned.lower() == biz_lower:
        return False
    for part in parts:
        alpha = re.sub(r"[^a-zA-Z]", "", part)
        if len(alpha) < 2 or len(alpha) > 20:
            return False
        if not part[0].isupper():
            return False
        if alpha.lower() in _NON_PERSON_WORDS:
            return False
    return True


def _split_name(full_name: str) -> tuple[str, str]:
    """Return (first_name, last_name) from a cleaned full name."""
    parts = [p for p in re.sub(r"\s+", " ", (full_name or "").strip()).split(" ") if p]
    if not parts:
        return "", ""
    if len(parts) == 1:
        return parts[0], ""
    return parts[0], parts[-1]


def _normalize_handle(raw: str) -> str:
    """Extract bare Instagram handle from a URL or @handle string."""
    s = (raw or "").strip()
    if not s:
        return ""
    if "instagram.com/" in s.lower():
        parsed = urlparse(s if "://" in s else f"https://{s}")
        segs = [p for p in parsed.path.split("/") if p]
        s = segs[0] if segs else ""
    s = s.lstrip("@").split("?")[0].strip("/")
    return s.lower() if is_valid_ig_handle(s) else ""


def _is_personal_email(email: str, business_domain: str = "") -> bool:
    """Return True if an email looks like a personal/named mailbox rather than generic."""
    if not is_valid_email(email):
        return False
    local, dom = email.lower().split("@", 1)
    if local in _GENERIC_LOCAL_PARTS:
        return False
    if business_domain and dom == business_domain.lower():
        return True
    # Named gmail/outlook etc. (e.g. john.smith@gmail.com) is common for solo/new owners
    return dom in _FREE_EMAIL_DOMAINS or "." in local


def _looks_like_privacy_proxy(text: str) -> bool:
    low = (text or "").lower()
    return any(hint in low for hint in _PRIVACY_PROXY_HINTS)


# ─── HTTP Fetch Helpers ───────────────────────────────────────────────────────

async def _fetch_text(
    session: aiohttp.ClientSession,
    url: str,
    *,
    timeout_s: float = 10.0,
    headers: dict[str, str] | None = None,
) -> tuple[int, str, str]:
    """Fetch URL returning (status, final_url, text). Never raises on network errors."""
    req_headers = {
        "User-Agent": random_ua(),
        "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    }
    if headers:
        req_headers.update(headers)
    try:
        timeout = aiohttp.ClientTimeout(total=timeout_s)
        async with session.get(url, headers=req_headers, timeout=timeout, allow_redirects=True) as resp:
            ctype = (resp.headers.get("content-type") or "").lower()
            if resp.status >= 400:
                return resp.status, str(resp.url), ""
            if ctype and not any(t in ctype for t in ("text/", "json", "xml", "xhtml")):
                return resp.status, str(resp.url), ""
            raw = await resp.content.read(650_000)
            text = raw.decode("utf-8", errors="ignore")
            return resp.status, str(resp.url), text
    except Exception as exc:
        log.debug(f"HTTP fetch failed for {url}: {exc}")
        return 0, url, ""


# ─── Extractors: Website HTML / JSON-LD / WordPress / Meta ───────────────────

def _extract_jsonld_people(soup: BeautifulSoup, business_name: str) -> list[dict[str, str]]:
    """Extract Person / founder / author entries from schema.org JSON-LD blocks."""
    results: list[dict[str, str]] = []

    def _walk(node: Any, role_hint: str = "") -> None:
        if isinstance(node, list):
            for item in node:
                _walk(item, role_hint)
            return
        if not isinstance(node, dict):
            return

        node_type = str(node.get("@type") or "").lower()
        if "person" in node_type or role_hint in ("founder", "founders", "author", "owner"):
            name = str(node.get("name") or "").strip()
            if _is_plausible_person_name(name, business_name):
                role = str(node.get("jobTitle") or role_hint or "Founder").strip()
                email = str(node.get("email") or "").replace("mailto:", "").strip()
                phone = str(node.get("telephone") or "").strip()
                same_as = node.get("sameAs") or []
                if isinstance(same_as, str):
                    same_as = [same_as]
                li = next((u for u in same_as if isinstance(u, str) and "linkedin.com/in/" in u.lower()), "")
                ig = next((u for u in same_as if isinstance(u, str) and "instagram.com/" in u.lower()), "")
                results.append({
                    "name": name,
                    "role": role[:60],
                    "email": email if is_valid_email(email) else "",
                    "phone": phone,
                    "linkedin": li,
                    "instagram": _normalize_handle(ig),
                    "source": "schema_jsonld",
                    "evidence": f"Schema.org JSON-LD: {name} ({role})",
                })

        for key in ("founder", "founders", "author", "employee", "employees", "member", "mainEntity", "@graph"):
            if key in node:
                _walk(node[key], key)

    for script in soup.find_all("script", attrs={"type": re.compile(r"ld\+json", re.I)}):
        raw = script.string or script.get_text() or ""
        if not raw.strip():
            continue
        try:
            data = json.loads(raw)
            _walk(data)
        except Exception:
            continue

    return results


def _extract_candidates_from_text(
    text: str,
    source_tag: str,
    business_name: str,
) -> list[dict[str, str]]:
    """Run deterministic pattern extractors over visible page or snippet text."""
    found: list[dict[str, str]] = []
    if not text:
        return found

    patterns = (
        (_FOUNDED_BY_RE, "Founder"),
        (_ROLE_NAME_RE, "Owner / Founder"),
        (_MEET_OWNER_RE, "Owner"),
        (_COPYRIGHT_NAME_RE, "Owner"),
    )
    for regex, default_role in patterns:
        for m in regex.finditer(text):
            name = re.sub(r"\s+", " ", m.group(1).strip())
            if _is_plausible_person_name(name, business_name):
                snippet = re.sub(r"\s+", " ", m.group(0).strip())[:140]
                found.append({
                    "name": name,
                    "role": default_role,
                    "source": source_tag,
                    "evidence": f"{source_tag}: '{snippet}'",
                })

    for m in _NAME_ROLE_RE.finditer(text):
        name = re.sub(r"\s+", " ", m.group(1).strip())
        role = re.sub(r"\s+", " ", m.group(2).strip()).title()
        if _is_plausible_person_name(name, business_name):
            snippet = re.sub(r"\s+", " ", m.group(0).strip())[:140]
            found.append({
                "name": name,
                "role": role,
                "source": source_tag,
                "evidence": f"{source_tag}: '{snippet}'",
            })

    return found


def _extract_wp_users(raw_json: str, business_name: str) -> list[dict[str, str]]:
    """Parse WordPress `/wp-json/wp/v2/users` for real human names."""
    try:
        data = json.loads(raw_json)
    except Exception:
        return []
    if not isinstance(data, list):
        return []
    out: list[dict[str, str]] = []
    for user in data[:5]:
        if not isinstance(user, dict):
            continue
        name = str(user.get("name") or "").strip()
        if _is_plausible_person_name(name, business_name):
            out.append({
                "name": name,
                "role": "Site Owner / Author",
                "source": "wp_users",
                "evidence": f"WordPress author profile: '{name}'",
            })
    return out


# ─── Layer 1: Website Deep Crawl ──────────────────────────────────────────────

async def _crawl_website_for_owner(
    session: aiohttp.ClientSession,
    website: str,
    business_name: str,
) -> dict[str, Any]:
    """Crawl homepage, about/team/legal pages, and WP users endpoint."""
    result: dict[str, Any] = {
        "candidates": [],
        "emails": [],
        "phones": [],
        "linkedins": [],
        "instagrams": [],
        "facebooks": [],
        "yelps": [],
        "snippets": [],
        "sources_checked": [],
    }
    if not website:
        return result

    base = clean_url(website)
    orig = origin_of(base)
    if not orig:
        return result

    status, final_url, home_html = await _fetch_text(session, base, timeout_s=10.0)
    urls_to_visit: list[tuple[str, str]] = []
    if home_html:
        urls_to_visit.append((final_url or base, home_html))
        result["sources_checked"].append("website_home")
        soup = BeautifulSoup(home_html, "lxml")
        discovered_links: list[str] = []
        for a in soup.find_all("a", href=True):
            href = (a.get("href") or "").strip()
            low_href = href.lower()
            if "facebook.com/" in low_href and "sharer" not in low_href:
                result["facebooks"].append(href)
            elif "yelp.com/biz/" in low_href:
                result["yelps"].append(href)
            elif any(hint in low_href for hint in _OWNER_PATHS):
                full = urljoin(orig, href)
                if domain_of(full) == domain_of(orig):
                    discovered_links.append(full)

        # Prioritize discovered links + fallback standard paths
        seen_urls = {base.rstrip("/"), (final_url or "").rstrip("/")}
        candidate_urls: list[str] = []
        for u in discovered_links + [urljoin(orig, p) for p in _OWNER_PATHS]:
            norm = u.split("#")[0].rstrip("/")
            if norm not in seen_urls:
                seen_urls.add(norm)
                candidate_urls.append(u)

        # Fetch up to 6 key subpages concurrently
        subpages = await asyncio.gather(
            *[_fetch_text(session, u, timeout_s=8.0) for u in candidate_urls[:6]],
            return_exceptions=True,
        )
        for item in subpages:
            if isinstance(item, tuple) and item[2]:
                urls_to_visit.append((item[1], item[2]))

    # Parse all fetched pages
    for page_url, html in urls_to_visit:
        path = urlparse(page_url).path.lower() or "/"
        source_tag = "website_about" if any(k in path for k in ("about", "story", "team", "founder", "leadership", "people")) else (
            "website_legal" if any(k in path for k in ("privacy", "terms", "impressum")) else "website_home"
        )
        soup = BeautifulSoup(html, "lxml")

        # JSON-LD & Meta author
        result["candidates"].extend(_extract_jsonld_people(soup, business_name))
        meta_author = soup.find("meta", attrs={"name": re.compile(r"^author$", re.I)})
        if meta_author and meta_author.get("content"):
            author_val = str(meta_author["content"]).strip()
            if _is_plausible_person_name(author_val, business_name):
                result["candidates"].append({
                    "name": author_val,
                    "role": "Author / Owner",
                    "source": "meta_author",
                    "evidence": f"HTML meta author: '{author_val}'",
                })

        # Clean visible text for pattern matching + LLM context
        for tag in soup(["script", "style", "noscript", "svg"]):
            tag.decompose()
        visible = re.sub(r"\s+", " ", soup.get_text(separator=" ")).strip()

        result["candidates"].extend(_extract_candidates_from_text(visible, source_tag, business_name))
        result["emails"].extend(extract_emails(html))
        result["phones"].extend(extract_phones(html))
        result["linkedins"].extend(extract_linkedin_urls(html))
        result["instagrams"].extend(extract_ig_urls(html))

        if visible and (source_tag in ("website_about", "website_legal") or len(result["snippets"]) < 2):
            result["snippets"].append(f"[{source_tag} {page_url}] {visible[:1600]}")

    # WordPress `/wp-json/wp/v2/users` check
    wp_status, _, wp_text = await _fetch_text(session, urljoin(orig, "/wp-json/wp/v2/users"), timeout_s=6.0)
    if wp_status == 200 and wp_text:
        wp_users = _extract_wp_users(wp_text, business_name)
        if wp_users:
            result["candidates"].extend(wp_users)
            result["sources_checked"].append("wp_users")

    return result


# ─── Layer 2: Instagram & Bio-Link Hub Hopping ────────────────────────────────

async def _inspect_ig_and_biolinks(
    session: aiohttp.ClientSession,
    ig_handle: str,
    ig_bio: str,
    external_url: str,
    business_name: str,
) -> dict[str, Any]:
    """Extract founder @mentions from IG bio and crawl Linktree/Beacons/Carrd links."""
    out: dict[str, Any] = {
        "candidates": [],
        "instagrams": [],
        "emails": [],
        "phones": [],
        "linkedins": [],
        "snippets": [],
    }

    if ig_bio:
        out["emails"].extend(extract_emails(ig_bio))
        out["phones"].extend(extract_phones(ig_bio))
        out["candidates"].extend(_extract_candidates_from_text(ig_bio, "instagram_bio", business_name))
        for m in _IG_FOUNDER_MENTION_RE.finditer(ig_bio):
            handle = _normalize_handle(m.group(1))
            if handle and handle != _normalize_handle(ig_handle):
                out["instagrams"].append(handle)
                out["snippets"].append(f"[instagram_bio] Mentions personal handle @{handle}: {ig_bio[:300]}")

    # Hop to bio-link hub if external_url is one
    if external_url:
        host = domain_of(external_url)
        if host in _BIO_LINK_HOSTS:
            _, _, bio_html = await _fetch_text(session, clean_url(external_url), timeout_s=8.0)
            if bio_html:
                soup = BeautifulSoup(bio_html, "lxml")
                text = re.sub(r"\s+", " ", soup.get_text(separator=" ")).strip()
                out["emails"].extend(extract_emails(bio_html))
                out["phones"].extend(extract_phones(bio_html))
                out["linkedins"].extend(extract_linkedin_urls(bio_html))
                for ig_url in extract_ig_urls(bio_html):
                    h = _normalize_handle(ig_url)
                    if h and h != _normalize_handle(ig_handle):
                        out["instagrams"].append(h)
                out["candidates"].extend(_extract_candidates_from_text(text, "biolink_hub", business_name))
                out["snippets"].append(f"[biolink_hub {external_url}] {text[:1000]}")

    return out


# ─── Layer 3: Yelp & Facebook Extraction ──────────────────────────────────────

async def _inspect_yelp_and_facebook(
    session: aiohttp.ClientSession,
    yelp_urls: list[str],
    fb_urls: list[str],
    business_name: str,
) -> dict[str, Any]:
    """Fetch Yelp 'Meet the Business Owner' and public Facebook Page meta/intro."""
    out: dict[str, Any] = {"candidates": [], "emails": [], "phones": [], "snippets": []}

    for y_url in list(dict.fromkeys(yelp_urls))[:1]:
        _, _, html = await _fetch_text(session, clean_url(y_url), timeout_s=8.0)
        if not html:
            continue
        soup = BeautifulSoup(html, "lxml")
        text = re.sub(r"\s+", " ", soup.get_text(separator=" ")).strip()
        # Look for Yelp's "Meet the Business Owner" section
        idx = text.lower().find("meet the business owner")
        if idx != -1:
            section = text[idx:idx + 900]
            out["candidates"].extend(_extract_candidates_from_text(section, "yelp_owner", business_name))
            out["snippets"].append(f"[yelp_owner] {section}")

    for f_url in list(dict.fromkeys(fb_urls))[:1]:
        _, _, html = await _fetch_text(session, clean_url(f_url), timeout_s=8.0)
        if not html:
            continue
        soup = BeautifulSoup(html, "lxml")
        metas = []
        for prop in ("og:title", "og:description", "description"):
            tag = soup.find("meta", attrs={"property": prop}) or soup.find("meta", attrs={"name": prop})
            if tag and tag.get("content"):
                metas.append(str(tag["content"]))
        combined = " | ".join(metas)
        if combined:
            out["emails"].extend(extract_emails(combined))
            out["phones"].extend(extract_phones(combined))
            out["candidates"].extend(_extract_candidates_from_text(combined, "facebook_page", business_name))
            out["snippets"].append(f"[facebook_page] {combined[:800]}")

    return out


# ─── Layer 4: Search Engine OSINT Dorking (DuckDuckGo) ────────────────────────

def _unwrap_ddg_href(href: str) -> str:
    """Decode DuckDuckGo redirect links (`//duckduckgo.com/l/?uddg=...`)."""
    if "uddg=" in href:
        qs = parse_qs(urlparse(href).query)
        if "uddg" in qs and qs["uddg"]:
            return unquote(qs["uddg"][0])
    return href


async def _run_search_dorks(
    session: aiohttp.ClientSession,
    business_name: str,
    location: str,
) -> dict[str, Any]:
    """Run targeted DuckDuckGo HTML OSINT queries (graceful on blocks/captchas)."""
    out: dict[str, Any] = {
        "candidates": [],
        "linkedins": [],
        "yelps": [],
        "facebooks": [],
        "snippets": [],
    }
    if not business_name:
        return out

    city = (location or "").split(",")[0].strip()
    loc_part = f' "{city}"' if city else ""
    queries = [
        ("search_owner", f'"{business_name}"{loc_part} (owner OR founder OR CEO)'),
        ("search_linkedin", f'site:linkedin.com/in "{business_name}" (owner OR founder OR CEO)'),
        ("search_registry", f'"{business_name}"{loc_part} ("managing member" OR "registered agent" OR "incorporator" OR "Companies House")'),
    ]

    for tag, q in queries:
        url = f"https://html.duckduckgo.com/html/?q={quote_plus(q)}"
        status, _, html = await _fetch_text(session, url, timeout_s=8.0)
        if status != 200 or not html:
            continue
        low = html.lower()
        if "captcha" in low or "anomaly" in low or "challenge" in low:
            log.debug(f"DuckDuckGo anti-bot challenge encountered on {tag}; skipping")
            continue

        soup = BeautifulSoup(html, "lxml")
        for res in soup.select(".result")[:5]:
            title_el = res.select_one(".result__a")
            snip_el = res.select_one(".result__snippet")
            title = title_el.get_text(" ", strip=True) if title_el else ""
            snippet = snip_el.get_text(" ", strip=True) if snip_el else ""
            href = _unwrap_ddg_href(str(title_el.get("href") or "")) if title_el else ""

            if "linkedin.com/in/" in href.lower():
                out["linkedins"].append(href)
                m = _LINKEDIN_TITLE_RE.match(title)
                if m and _is_plausible_person_name(m.group(1), business_name):
                    out["candidates"].append({
                        "name": m.group(1).strip(),
                        "role": m.group(2).strip()[:60],
                        "linkedin": href,
                        "source": "linkedin_search",
                        "evidence": f"LinkedIn search result: '{title[:120]}'",
                    })
            elif "yelp.com/biz/" in href.lower():
                out["yelps"].append(href)
            elif "facebook.com/" in href.lower():
                out["facebooks"].append(href)

            combined = f"{title} — {snippet}".strip(" —")
            if combined:
                out["candidates"].extend(_extract_candidates_from_text(combined, tag, business_name))
                out["snippets"].append(f"[{tag}] {combined[:400]}")

        await asyncio.sleep(0.4)

    return out


# ─── Layer 5: RDAP / WHOIS Domain Registrant Lookup ───────────────────────────

async def _lookup_rdap(
    session: aiohttp.ClientSession,
    domain: str,
    business_name: str,
) -> dict[str, Any]:
    """Query public RDAP JSON for registrant name/email/phone when unmasked."""
    out: dict[str, Any] = {"candidates": [], "emails": [], "phones": [], "snippets": []}
    if not domain or domain in _FREE_EMAIL_DOMAINS:
        return out

    status, _, raw = await _fetch_text(session, f"https://rdap.org/domain/{domain}", timeout_s=7.0)
    if status != 200 or not raw:
        return out
    try:
        data = json.loads(raw)
    except Exception:
        return out

    def _walk_entities(entities: list[Any]) -> None:
        for ent in entities or []:
            if not isinstance(ent, dict):
                continue
            roles = [str(r).lower() for r in (ent.get("roles") or [])]
            if any(r in ("registrant", "administrative", "technical") for r in roles):
                vcard = ent.get("vcardArray")
                if isinstance(vcard, list) and len(vcard) == 2 and isinstance(vcard[1], list):
                    fn_val = ""
                    org_val = ""
                    email_val = ""
                    tel_val = ""
                    for prop in vcard[1]:
                        if not isinstance(prop, list) or len(prop) < 4:
                            continue
                        pname = str(prop[0]).lower()
                        pval = str(prop[3] or "").strip()
                        if not pval or _looks_like_privacy_proxy(pval):
                            continue
                        if pname == "fn":
                            fn_val = pval
                        elif pname == "org":
                            org_val = pval
                        elif pname == "email" and is_valid_email(pval):
                            email_val = pval
                        elif pname == "tel":
                            tel_val = pval.replace("tel:", "").strip()

                    if _is_plausible_person_name(fn_val, business_name):
                        out["candidates"].append({
                            "name": fn_val,
                            "role": "Domain Registrant / Owner",
                            "email": email_val,
                            "phone": tel_val,
                            "source": "rdap_whois",
                            "evidence": f"RDAP domain registrant ({domain}): {fn_val}" + (f" / {org_val}" if org_val else ""),
                        })
                    if email_val:
                        out["emails"].append(email_val)
                    if tel_val:
                        out["phones"].append(tel_val)
            if ent.get("entities"):
                _walk_entities(ent["entities"])

    _walk_entities(data.get("entities") or [])
    return out


# ─── Layer 6: Optional LLM Extraction (OpenRouter / DeepSeek) ─────────────────

async def _llm_extract_owner(
    session: aiohttp.ClientSession,
    business_name: str,
    location: str,
    website: str,
    snippets: list[str],
) -> dict[str, Any] | None:
    """Use configured OpenRouter/DeepSeek LLM to synthesize structured owner info."""
    api_key = os.getenv("OPENROUTER_API_KEY") or os.getenv("DEEPSEEK_API_KEY")
    if not api_key or not snippets:
        return None

    use_openrouter = bool(os.getenv("OPENROUTER_API_KEY"))
    base_url = (
        os.getenv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1")
        if use_openrouter
        else os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com/v1")
    ).rstrip("/")
    model = (
        os.getenv("OPENROUTER_MODEL", "openrouter/free")
        if use_openrouter
        else os.getenv("DEEPSEEK_FAST_MODEL", "deepseek-chat")
    )

    context_block = "\n\n".join(snippets)[:9000]
    prompt = (
        f"You are extracting the real human owner, founder, or primary decision-maker "
        f"for the business '{business_name}' (location: '{location or 'unknown'}', website: '{website or 'none'}').\n"
        f"ONLY use facts explicitly present in the evidence snippets below. NEVER guess or invent a name, email, phone, or handle.\n"
        f"Return strict JSON with keys: "
        f'{{ "name": string|null, "role": string|null, "email": string|null, "phone": string|null, '
        f'"instagram": string|null, "linkedin": string|null, "evidence": string|null, "confidence": int (0-100) }}.\n'
        f"If no human owner/founder is identifiable, return name: null and confidence: 0.\n\n"
        f"Evidence:\n{context_block}"
    )

    try:
        timeout = aiohttp.ClientTimeout(total=18.0)
        async with session.post(
            f"{base_url}/chat/completions",
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
            json={
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.1,
                "response_format": {"type": "json_object"},
            },
            timeout=timeout,
        ) as resp:
            if resp.status != 200:
                return None
            payload = await resp.json()
            content = (
                payload.get("choices", [{}])[0]
                .get("message", {})
                .get("content", "")
            )
            parsed = json.loads(content)
            if isinstance(parsed, dict):
                return parsed
    except Exception as exc:
        log.debug(f"LLM owner extraction skipped: {exc}")
    return None


# ─── Layer 7: Optional Paid Enrichment APIs (Apollo / Hunter) ─────────────────

async def _paid_api_fallback(
    session: aiohttp.ClientSession,
    domain: str,
    business_name: str,
) -> dict[str, Any] | None:
    """Query Apollo or Hunter if API keys are configured and free OSINT lacked email/name."""
    if not domain or domain in _FREE_EMAIL_DOMAINS:
        return None

    hunter_key = os.getenv("HUNTER_API_KEY")
    if hunter_key:
        url = f"https://api.hunter.io/v2/domain-search?domain={quote_plus(domain)}&api_key={quote_plus(hunter_key)}&limit=5"
        status, _, raw = await _fetch_text(session, url, timeout_s=8.0)
        if status == 200 and raw:
            try:
                emails = (json.loads(raw).get("data") or {}).get("emails") or []
                for entry in emails:
                    pos = str(entry.get("position") or "").lower()
                    fn = str(entry.get("first_name") or "").strip()
                    ln = str(entry.get("last_name") or "").strip()
                    full = f"{fn} {ln}".strip()
                    if full and any(k in pos for k in ("founder", "owner", "ceo", "director", "president", "partner")):
                        return {
                            "name": full,
                            "role": entry.get("position") or "Owner",
                            "email": entry.get("value") or "",
                            "linkedin": entry.get("linkedin") or "",
                            "phone": entry.get("phone_number") or "",
                            "source": "hunter_api",
                            "evidence": f"Hunter.io domain search ({domain}): {full} - {entry.get('position')}",
                        }
            except Exception:
                pass

    apollo_key = os.getenv("APOLLO_API_KEY")
    if apollo_key:
        try:
            timeout = aiohttp.ClientTimeout(total=10.0)
            async with session.post(
                "https://api.apollo.io/api/v1/mixed_people/search",
                headers={"x-api-key": apollo_key, "Content-Type": "application/json"},
                json={
                    "q_organization_domains": domain,
                    "person_titles": ["owner", "founder", "co-founder", "ceo", "managing partner"],
                    "page": 1,
                    "per_page": 3,
                },
                timeout=timeout,
            ) as resp:
                if resp.status == 200:
                    people = (await resp.json()).get("people") or []
                    if people:
                        p = people[0]
                        full = str(p.get("name") or "").strip()
                        if _is_plausible_person_name(full, business_name):
                            return {
                                "name": full,
                                "role": str(p.get("title") or "Owner"),
                                "email": str(p.get("email") or ""),
                                "linkedin": str(p.get("linkedin_url") or ""),
                                "source": "apollo_api",
                                "evidence": f"Apollo API ({domain}): {full} - {p.get('title')}",
                            }
        except Exception as exc:
            log.debug(f"Apollo fallback error: {exc}")

    return None


# ─── Layer 8: Email Permutation & DNS-over-HTTPS MX + SMTP Check ──────────────

def generate_email_permutations(first_name: str, last_name: str, domain: str) -> list[str]:
    """Generate ranked common business email patterns for an owner's name + domain."""
    f = re.sub(r"[^a-z]", "", (first_name or "").lower())
    l = re.sub(r"[^a-z]", "", (last_name or "").lower())
    dom = (domain or "").lower().strip()
    if not f or not dom or dom in _FREE_EMAIL_DOMAINS:
        return []
    candidates = [f"{f}@{dom}"]
    if l:
        candidates.extend([
            f"{f}.{l}@{dom}",
            f"{f}{l}@{dom}",
            f"{f[0]}.{l}@{dom}",
            f"{f[0]}{l}@{dom}",
        ])
    return list(dict.fromkeys(candidates))


async def _lookup_mx_records(session: aiohttp.ClientSession, domain: str) -> list[str]:
    """Resolve MX hostnames via Cloudflare DNS-over-HTTPS JSON API."""
    url = f"https://cloudflare-dns.com/dns-query?name={quote_plus(domain)}&type=MX"
    status, _, raw = await _fetch_text(
        session,
        url,
        timeout_s=5.0,
        headers={"Accept": "application/dns-json"},
    )
    if status != 200 or not raw:
        return []
    try:
        answers = json.loads(raw).get("Answer") or []
        mx_pairs: list[tuple[int, str]] = []
        for ans in answers:
            if ans.get("type") == 15 and ans.get("data"):
                parts = str(ans["data"]).split()
                if len(parts) >= 2:
                    prio = int(parts[0])
                    host = parts[1].rstrip(".")
                    mx_pairs.append((prio, host))
        mx_pairs.sort(key=lambda x: x[0])
        return [h for _, h in mx_pairs]
    except Exception:
        return []


def _smtp_probe_sync(mx_host: str, domain: str, candidates: list[str]) -> tuple[str, str]:
    """Synchronously probe SMTP RCPT TO with catch-all detection.

    Returns (best_email, status) where status is one of:
      'verified' | 'catch_all' | 'unverified'
    """
    if not candidates or not mx_host:
        return "", "missing"
    try:
        server = smtplib.SMTP(mx_host, 25, timeout=5)
        try:
            server.ehlo_or_helo_if_needed()
            server.mail("verify@mast-check.invalid")
            # Catch-all probe first
            probe_addr = f"mast-nonexistent-probe-94817@{domain}"
            probe_code, _ = server.rcpt(probe_addr)
            if probe_code == 250:
                return candidates[0], "catch_all"

            for cand in candidates:
                code, _ = server.rcpt(cand)
                if code == 250:
                    return cand, "verified"
            return "", "missing"
        finally:
            try:
                server.quit()
            except Exception:
                pass
    except (OSError, smtplib.SMTPException, socket.timeout):
        # Port 25 outbound is frequently blocked on cloud/residential networks;
        # surface top pattern explicitly tagged as unverified (since MX exists).
        return candidates[0], "unverified"


async def _resolve_direct_email(
    session: aiohttp.ClientSession,
    explicit_emails: list[str],
    first_name: str,
    last_name: str,
    domain: str,
) -> tuple[str, str]:
    """Choose best explicit personal email, or permute + MX/SMTP verify."""
    cleaned_explicit = [e.strip().lower() for e in explicit_emails if is_valid_email(e)]
    # 1. Explicit email containing owner's first or last name
    if first_name:
        f_low = first_name.lower()
        l_low = last_name.lower()
        for e in cleaned_explicit:
            local = e.split("@", 1)[0]
            if f_low in local or (l_low and len(l_low) > 2 and l_low in local):
                return e, "verified"

    # 2. Any non-generic explicit email on the business domain
    if domain:
        for e in cleaned_explicit:
            if _is_personal_email(e, domain) and e.endswith(f"@{domain.lower()}"):
                return e, "verified"

    # 3. Any explicit free-mail personal address found in bio/RDAP/about
    for e in cleaned_explicit:
        if _is_personal_email(e, domain):
            return e, "unverified"

    # 4. Permute + MX/SMTP check if we have name + real business domain
    perms = generate_email_permutations(first_name, last_name, domain)
    if perms:
        mx_hosts = await _lookup_mx_records(session, domain)
        if mx_hosts:
            email, status = await asyncio.to_thread(_smtp_probe_sync, mx_hosts[0], domain, perms)
            if email:
                return email, status

    return "", "missing"


# ─── Public Entrypoint ────────────────────────────────────────────────────────

async def find_business_owner(payload: dict[str, Any]) -> dict[str, Any]:
    """Run the full on-demand owner discovery pipeline for one business.

    Expected payload keys:
      business_name (str), website (str|None), location (str|None),
      instagram (str|None), ig_bio (str|None), phone (str|None),
      email (str|None), owner_reply_names (list[str]|None)
    """
    business_name = str(payload.get("business_name") or "").strip()
    website = str(payload.get("website") or "").strip()
    location = str(payload.get("location") or "").strip()
    ig_handle = _normalize_handle(str(payload.get("instagram") or ""))
    ig_bio = str(payload.get("ig_bio") or "").strip()
    external_url = str(payload.get("external_url") or "").strip()
    domain = domain_of(website) if website else ""

    all_candidates: list[dict[str, str]] = []
    all_emails: list[str] = []
    all_phones: list[str] = []
    all_instagrams: list[str] = []
    all_linkedins: list[str] = []
    all_snippets: list[str] = []
    sources_used: list[str] = []

    if payload.get("email") and is_valid_email(str(payload["email"])):
        all_emails.append(str(payload["email"]).strip().lower())

    for reply_name in payload.get("owner_reply_names") or []:
        if isinstance(reply_name, str) and _is_plausible_person_name(reply_name, business_name):
            all_candidates.append({
                "name": reply_name.strip(),
                "role": "Owner (Google Review Reply)",
                "source": "google_maps_reply",
                "evidence": f"Google Maps owner reply signed '{reply_name.strip()}'",
            })

    connector = aiohttp.TCPConnector(limit=12, ssl=False)
    async with aiohttp.ClientSession(connector=connector) as session:
        # Run Website crawl, IG/Bio-link inspection, DDG Search dorks, and RDAP in parallel
        web_task = _crawl_website_for_owner(session, website, business_name)
        ig_task = _inspect_ig_and_biolinks(session, ig_handle, ig_bio, external_url, business_name)
        search_task = _run_search_dorks(session, business_name, location)
        rdap_task = _lookup_rdap(session, domain, business_name)

        web_res, ig_res, search_res, rdap_res = await asyncio.gather(
            web_task, ig_task, search_task, rdap_task, return_exceptions=True
        )

        yelp_urls: list[str] = []
        fb_urls: list[str] = []

        for label, res in (
            ("website", web_res),
            ("instagram", ig_res),
            ("search", search_res),
            ("rdap", rdap_res),
        ):
            if isinstance(res, Exception) or not isinstance(res, dict):
                continue
            sources_used.append(label)
            all_candidates.extend(res.get("candidates") or [])
            all_emails.extend(res.get("emails") or [])
            all_phones.extend(res.get("phones") or [])
            all_instagrams.extend(res.get("instagrams") or [])
            all_linkedins.extend(res.get("linkedins") or [])
            all_snippets.extend(res.get("snippets") or [])
            yelp_urls.extend(res.get("yelps") or [])
            fb_urls.extend(res.get("facebooks") or [])

        # Follow discovered Yelp & Facebook pages
        if yelp_urls or fb_urls:
            social_res = await _inspect_yelp_and_facebook(session, yelp_urls, fb_urls, business_name)
            all_candidates.extend(social_res.get("candidates") or [])
            all_emails.extend(social_res.get("emails") or [])
            all_phones.extend(social_res.get("phones") or [])
            all_snippets.extend(social_res.get("snippets") or [])
            if social_res.get("candidates") or social_res.get("snippets"):
                sources_used.append("yelp_facebook")

        # LLM synthesis over collected evidence
        llm_res = await _llm_extract_owner(session, business_name, location, website, all_snippets)
        if llm_res and _is_plausible_person_name(str(llm_res.get("name") or ""), business_name):
            sources_used.append("llm_extractor")
            all_candidates.insert(0, {
                "name": str(llm_res["name"]).strip(),
                "role": str(llm_res.get("role") or "Owner").strip()[:60],
                "email": str(llm_res.get("email") or "").strip(),
                "phone": str(llm_res.get("phone") or "").strip(),
                "instagram": _normalize_handle(str(llm_res.get("instagram") or "")),
                "linkedin": str(llm_res.get("linkedin") or "").strip(),
                "source": "ai_extractor",
                "evidence": str(llm_res.get("evidence") or "Extracted from business pages"),
                "confidence": int(llm_res.get("confidence") or 75),
            })

        # Optional paid API fallback if still no candidate
        if not all_candidates:
            paid = await _paid_api_fallback(session, domain, business_name)
            if paid:
                sources_used.append(paid["source"])
                all_candidates.append(paid)

        # Pick winning candidate (score by source trustworthiness + completeness)
        _SOURCE_WEIGHT = {
            "schema_jsonld": 90,
            "hunter_api": 90,
            "apollo_api": 90,
            "yelp_owner": 86,
            "website_about": 85,
            "linkedin_search": 82,
            "ai_extractor": 80,
            "google_maps_reply": 78,
            "rdap_whois": 75,
            "instagram_bio": 74,
            "biolink_hub": 72,
            "wp_users": 70,
            "meta_author": 68,
            "facebook_page": 68,
            "website_legal": 65,
            "website_home": 62,
            "search_owner": 60,
            "search_registry": 64,
        }

        deduped: dict[str, dict[str, Any]] = {}
        for c in all_candidates:
            cname = re.sub(r"\s+", " ", str(c.get("name") or "").strip())
            if not _is_plausible_person_name(cname, business_name):
                continue
            key = cname.lower()
            src = str(c.get("source") or "website")
            base_score = int(c.get("confidence") or _SOURCE_WEIGHT.get(src, 60))
            if key not in deduped:
                deduped[key] = {
                    "name": cname,
                    "role": c.get("role") or "Owner",
                    "email": c.get("email") or "",
                    "phone": c.get("phone") or "",
                    "instagram": _normalize_handle(c.get("instagram") or ""),
                    "linkedin": c.get("linkedin") or "",
                    "source": src,
                    "sources": [src],
                    "evidence": [c["evidence"]] if c.get("evidence") else [],
                    "score": base_score,
                }
            else:
                existing = deduped[key]
                if src not in existing["sources"]:
                    existing["sources"].append(src)
                    existing["score"] = min(98, existing["score"] + 8)
                if c.get("evidence") and c["evidence"] not in existing["evidence"]:
                    existing["evidence"].append(c["evidence"])
                for field in ("email", "phone", "instagram", "linkedin"):
                    if not existing.get(field) and c.get(field):
                        existing[field] = c[field]

        ranked = sorted(deduped.values(), key=lambda x: x["score"], reverse=True)
        winner = ranked[0] if ranked else None

        first_name, last_name = _split_name(winner["name"]) if winner else ("", "")
        if winner and winner.get("email"):
            all_emails.insert(0, winner["email"])

        resolved_email, email_status = await _resolve_direct_email(
            session, all_emails, first_name, last_name, domain
        )

    # Personal phone (prefer candidate phone, else distinct from general business phone if different)
    biz_phone = str(payload.get("phone") or "").strip()
    cand_phones = [winner["phone"]] if (winner and winner.get("phone")) else []
    cand_phones.extend(all_phones)
    direct_phone = pick_best_phone(cand_phones)
    if direct_phone and biz_phone and direct_phone == biz_phone and not (winner and winner.get("phone")):
        direct_phone = ""

    # Personal Instagram (must differ from business IG handle)
    personal_ig = ""
    if winner and winner.get("instagram") and winner["instagram"] != ig_handle:
        personal_ig = winner["instagram"]
    else:
        for h in all_instagrams:
            nh = _normalize_handle(h)
            if nh and nh != ig_handle:
                personal_ig = nh
                break

    # Personal LinkedIn
    personal_linkedin = ""
    if winner and winner.get("linkedin"):
        personal_linkedin = winner["linkedin"]
    else:
        for li in all_linkedins:
            if "linkedin.com/in/" in str(li).lower():
                personal_linkedin = str(li).split("?")[0]
                break

    now_iso = datetime.now(timezone.utc).isoformat()
    if not winner:
        return {
            "status": "not_found",
            "name": None,
            "firstName": None,
            "lastName": None,
            "role": None,
            "email": resolved_email or None,
            "emailStatus": email_status,
            "phone": direct_phone or None,
            "instagram": personal_ig or None,
            "linkedin": personal_linkedin or None,
            "source": None,
            "sources": list(dict.fromkeys(sources_used)),
            "confidence": 0,
            "evidence": [],
            "candidates": [],
            "enrichedAt": now_iso,
        }

    return {
        "status": "found",
        "name": winner["name"],
        "firstName": first_name,
        "lastName": last_name,
        "role": winner["role"],
        "email": resolved_email or None,
        "emailStatus": email_status,
        "phone": direct_phone or None,
        "instagram": personal_ig or None,
        "linkedin": personal_linkedin or None,
        "source": winner["source"],
        "sources": winner["sources"],
        "confidence": int(winner["score"]),
        "evidence": winner["evidence"][:3],
        "candidates": [
            {"name": c["name"], "role": c["role"], "source": c["source"]}
            for c in ranked[1:4]
        ],
        "enrichedAt": now_iso,
    }
