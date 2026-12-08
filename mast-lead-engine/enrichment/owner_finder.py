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

from enrichment.owner_registries import (
    fetch_cms_json_pages,
    is_healthcare_business,
    lookup_npi_registry,
    lookup_propublica_nonprofit,
    lookup_sec_form_d,
    lookup_whois_port43,
    lookup_wikidata_owner,
)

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
    "/about-me",
    "/our-story",
    "/story",
    "/team",
    "/our-team",
    "/the-team",
    "/meet-the-team",
    "/meet-us",
    "/meet-the-owner",
    "/meet-the-founder",
    "/leadership",
    "/founders",
    "/our-founder",
    "/our-founders",
    "/people",
    "/staff",
    "/company",
    "/our-company",
    "/executive-team",
    "/management-team",
    "/doctors",
    "/meet-the-doctor",
    "/providers",
    "/attorneys",
    "/stylists",
    "/brokers",
    "/barbers",
    "/chef",
    "/chefs",
    "/who-we-are",
    "/history",
    "/bio",
    "/press",
    "/news",
    "/media",
    "/management",
    "/hospitality",
    "/contact",
    "/contact-us",
    "/impressum",
    "/privacy",
    "/privacy-policy",
    "/terms",
    "/legal",
)

_OWNER_LINK_KEYWORDS = (
    "about",
    "story",
    "team",
    "chef",
    "founder",
    "owner",
    "people",
    "leadership",
    "company",
    "doctor",
    "attorney",
    "stylist",
    "broker",
    "provider",
    "meet",
    "who we are",
    "who-we-are",
    "history",
    "press",
    "media",
    "bio",
    "hospitality",
    "management",
    "contact",
    "impressum",
    "privacy",
    "terms",
    "legal",
)

_SKIP_EXTENSIONS = (
    ".pdf",
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".webp",
    ".svg",
    ".ico",
    ".mp4",
    ".mov",
    ".webm",
    ".mp3",
    ".zip",
    ".rar",
    ".doc",
    ".docx",
    ".xls",
    ".xlsx",
    ".ppt",
    ".pptx",
    ".css",
    ".js",
    ".json",
    ".xml",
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
    "services",
    "reception",
    "frontdesk",
    "mail",
    "webmaster",
    "events",
    "privateevents",
    "catering",
    "dining",
    "reservations",
    "reservation",
    "guest",
    "guests",
    "guestservices",
    "guestservice",
    "concierge",
    "inquiries",
    "inquiry",
    "mediainquiries",
    "general",
    "feedback",
    "hr",
    "pr",
    "group",
    "groups",
    "store",
    "shop",
    "customerservice",
    "customercare",
    "care",
    "helpdesk",
    "hospitality",
    "newsletter",
    "members",
    "membership",
    "partnerships",
    "downtown",
    "uptown",
    "midtown",
    "arcadia",
    "phoenix",
    "houston",
    "austin",
    "dallas",
    "denver",
    "chicago",
    "miami",
    "nyc",
})

_GENERIC_EMAIL_SUBSTRINGS = (
    "guestservice",
    "inquir",
    "reserv",
    "privateevent",
    "cater",
    "noreply",
    "donotreply",
    "customerservice",
    "support",
    "helpdesk",
    "webmaster",
)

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
    "hospitality",
    "enterprises",
    "holdings",
    "ventures",
    "management",
    "projects",
    "collective",
    "partners",
    "associates",
    "salon",
    "spa",
    "bakery",
    "cafe",
    "coffee",
    "restaurant",
    "restaurants",
    "steakhouse",
    "bistro",
    "eatery",
    "tavern",
    "lounge",
    "bar",
    "grill",
    "kitchen",
    "dining",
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
    "magazine",
    "chronicle",
    "journal",
    "journals",
    "times",
    "press",
    "eater",
    "news",
    "weekly",
    "monthly",
    "daily",
    "herald",
    "observer",
    "tribune",
    "post",
    "menus",
    "menu",
    "reservations",
    "locations",
    "events",
    "private",
    "gift",
    "card",
    "cards",
    "holiday",
    "bonus",
    "dinner",
    "lunch",
    "brunch",
    "breakfast",
    "happy",
    "hour",
    "hours",
    "wine",
    "cocktails",
    "guide",
    "review",
    "reviews",
    "award",
    "awards",
    "festival",
    "annual",
    "season",
    "downtown",
    "uptown",
    "midtown",
    "phoenix",
    "houston",
    "dallas",
    "austin",
    "denver",
    "chicago",
    "miami",
    "seattle",
    "boston",
    "atlanta",
    "charlotte",
    "scottsdale",
    "arcadia",
    "york",
    "texas",
    "arizona",
    "california",
    "florida",
    "colorado",
    "american",
    "mexican",
    "italian",
    "asian",
    "french",
    "latin",
    "seafood",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
    "skip",
    "content",
    "discover",
    "journey",
    "read",
    "more",
    "click",
    "here",
    "view",
    "featured",
    "popular",
    "openings",
    "closings",
    "story",
    "visit",
    "the",
    "and",
    "for",
    "with",
    "from",
    "our",
    "your",
    "this",
    "that",
    "how",
    "why",
    "who",
    "what",
    "when",
    "where",
    "his",
    "her",
    "their",
    "new",
    "top",
    "star",
    "chef",
    "chefs",
    "restaurateur",
    "restaurateurs",
    "culinary",
    "premier",
    "modern",
    "urban",
    "valley",
    "creek",
    "river",
    "lake",
    "hills",
    "heights",
    "ridge",
    "springs",
    "meadow",
    "meadows",
    "oaks",
    "pines",
    "grove",
    "groves",
    "woods",
    "plaza",
    "square",
    "center",
    "centre",
    "tower",
    "towers",
    "commons",
    "village",
    "point",
    "pointe",
    "harbor",
    "bay",
    "beach",
    "island",
    "canyon",
    "ranch",
    "estates",
    "manor",
    "court",
    "terrace",
    "avenue",
    "boulevard",
    "street",
    "road",
    "drive",
    "crossing",
    "station",
    "district",
    "market",
    "gardens",
    "garden",
    "club",
    "resort",
    "hotel",
    "inn",
    "suites",
    "county",
    "city",
    "town",
    "state",
    "memorial",
    "society",
    "sets",
    "honored",
    "awarded",
    "named",
    "wins",
    "celebrates",
    "announces",
    "joins",
    "returns",
    "debuts",
    "unveils",
    "expands",
    "brings",
    "shares",
    "talks",
    "tips",
    "opens",
    "closes",
    "driven",
    "operated",
    "owned",
    "crafted",
    "inspired",
    "focused",
    "led",
    "williamsburg",
    "brooklyn",
    "manhattan",
    "queens",
    "bronx",
    "montrose",
    "cuts",
    "creative",
    "bento",
    "bentobox",
    "spothopper",
    "popmenu",
    "toast",
    "squarespace",
    "wix",
    "facebook",
    "instagram",
    "linkedin",
    "twitter",
    "youtube",
    "tiktok",
    "pinterest",
    "yelp",
    "resy",
    "opentable",
    "alum",
    "alumni",
    "former",
    "sed",
    "lorem",
    "ipsum",
    "chief",
    "executive",
    "officer",
    "president",
    "vice",
    "director",
    "partner",
    "managing",
    "general",
    "founders",
    "cofounder",
    "owners",
    "coowner",
    "proprietor",
    "principal",
    "broker",
    "attorney",
    "counsel",
    "practice",
    "medical",
    "clinical",
    "artistic",
    "operations",
    "financial",
    "revenue",
    "technology",
    "operating",
    "senior",
    "assistant",
    "associate",
    "lead",
    "head",
    "master",
    "chair",
    "chairman",
    "chairwoman",
    "board",
    "committee",
    "council",
    "doctor",
    "dentist",
    "stylist",
    "plumbing",
    "electric",
    "electrical",
    "roofing",
    "heating",
    "cooling",
    "conditioning",
    "best",
    "original",
    "signature",
    "favorite",
    "favourite",
    "newest",
    "latest",
    "first",
    "second",
    "third",
    "fourth",
    "fifth",
    "grand",
    "special",
    "classic",
    "official",
    "ultimate",
    "perfect",
    "big",
    "little",
    "small",
    "great",
    "good",
    "fine",
    "fresh",
    "main",
    "central",
    "north",
    "south",
    "east",
    "west",
    "upper",
    "lower",
    "roaster",
    "coffee",
    "drinks",
    "championship",
    "awards",
    "meet",
    "ask",
    "call",
    "join",
    "follow",
    "behind",
    "introducing",
    "welcome",
    "hello",
    "dear",
    "sincerely",
    "cheers",
    "thank",
    "thanks",
    "congrats",
    "congratulations",
})

_PLACEHOLDER_NAMES = frozenset({
    "john doe",
    "jane doe",
    "john smith",
    "jane smith",
    "test user",
    "sample user",
    "first last",
})

_ROLE_WORDS_RE = (
    r"(?i:co[-\s]?founders?|co[-\s]?owners?|founders?|owners?|owner[/&\s]+operator|"
    r"proprietors?|ceo|chief executive(?: officer)?|"
    r"managing partners?|managing directors?|managing members?|general managers?|"
    r"practice owners?|medical directors?|clinical directors?|creative directors?|artistic directors?|"
    r"broker[-\s]?owners?|brokers?|president|principals?|directors?|partners?|"
    r"chef[-\s]?owners?|chef[-\s]?patrons?|executive chefs?|restaurateurs?|chefs?|master barbers?|head stylists?)"
)
_ROLE_PHRASE_RE = rf"(?:{_ROLE_WORDS_RE}(?:\s*(?:&|/|and)\s*{_ROLE_WORDS_RE})*)"

_NAME_TOKEN = r"[A-Z\u00C0-\u00DE][a-zA-Z\u00C0-\u024F'\-]{1,20}"
_OPT_HONORIFIC_RE = r"(?:(?:Dr|Mr|Ms|Mrs|Chef)\.?\s+)?"
_OPT_CREDENTIAL_RE = r"(?:,\s*(?:DDS|DMD|MD|DO|DC|DVM|PhD|Esq\.?|CPA|AIA|PE))?"
_FULL_NAME = rf"(?:{_OPT_HONORIFIC_RE}({_NAME_TOKEN}\s+{_NAME_TOKEN}(?:\s+{_NAME_TOKEN})?){_OPT_CREDENTIAL_RE})"

_FOUNDED_BY_RE = re.compile(
    rf"(?i:founded|started|established|owned(?:\s+(?:&|and)\s+(?:operated|managed|run))?|"
    rf"opened|built|helmed|launched|led|brought\s+to\s+you)"
    rf"(?:\s+in\s+\d{{4}})?\s+(?i:by)\s+{_FULL_NAME}"
    rf"|(?i:brainchild\s+of|vision\s+of)\s+{_FULL_NAME}",
)
_SHARED_SURNAME_PAIR_RE = re.compile(
    rf"(?:{_ROLE_WORDS_RE}|(?i:brothers|sisters|siblings|founders|co[-\s]?founders|owners|co[-\s]?owners|husband[- ]and[- ]wife(?:\s+team)?))"
    rf"(?:[,\s]+(?:(?i:and|chefs?|brothers?|sisters?|siblings?|partners?|owners?|founders?)))*[,\s]+"
    rf"({_NAME_TOKEN})\s+(?:and|&)\s+({_NAME_TOKEN})\s+({_NAME_TOKEN})",
)
# Require whitespace or explicit delimiter (never hyphenated compounds like "Chef-Driven" or "Owner-Operated")
_ROLE_NAME_RE = re.compile(
    rf"\b({_ROLE_PHRASE_RE})(?:\s*[:–—,]\s*|\s+){_FULL_NAME}",
)
_NAME_ROLE_RE = re.compile(
    rf"{_FULL_NAME}\s*[,\-–—|•]\s*(?:(?i:the|our|a)\s+)?({_ROLE_PHRASE_RE})\b",
)
_MEET_OWNER_RE = re.compile(
    rf"(?i:meet\s+(?:the\s+)?(?:owner|founder|chef)|hi,?\s+i['’]?m|my\s+name\s+is)\s+{_FULL_NAME}",
)
_MEET_OF_RE = re.compile(
    rf"\b(?i:meet|q&a\s+with|interview\s+with|chat\s+with)\s+({_NAME_TOKEN}\s+{_NAME_TOKEN})\s+(?i:of|from|behind)\s+",
)
_MEET_PAIR_OF_RE = re.compile(
    rf"\b(?:(?i:meet|q&a\s+with|interview\s+with|behind)\s+)?({_NAME_TOKEN})\s+(?:and|&)\s+({_NAME_TOKEN})\s+({_NAME_TOKEN})\s+(?i:of|from|at|behind)\s+",
)
_PRIVACY_CONTACT_RE = re.compile(
    rf"\b(?i:attention|attn|managing member|registered agent|data protection officer|privacy officer)\s*[:\-–]\s*{_FULL_NAME}",
)
_NAMED_AFTER_RE = re.compile(
    rf"(?i:named\s+after)\s+(?:(?i:chef|founder|owner)\s+)?({_NAME_TOKEN}\s+{_NAME_TOKEN})",
)
_ACTION_OWNER_RE = re.compile(
    rf"({_NAME_TOKEN}\s+{_NAME_TOKEN})\s+(?i:founded|owns|co[-\s]?founded|co[-\s]?owns)\s+",
)
_IG_FOUNDER_MENTION_RE = re.compile(
    r"(?:founded|owned|by|founder|owner|ceo)\s*(?::|by)?\s*@([a-zA-Z0-9_.]{2,30})",
    re.IGNORECASE,
)
_LINKEDIN_TITLE_RE = re.compile(
    rf"^{_FULL_NAME}\s*[-–|]\s*([^|\n]{{2,80}})",
)


# ─── Name & Entity Helpers ────────────────────────────────────────────────────

def _extract_city_state(location: str) -> tuple[str, str]:
    """Extract (city, state_or_region) from full street addresses or 'City, ST' strings.

    Examples:
      '4231 E Indian School Rd, Phoenix, AZ 85018' -> ('Phoenix', 'AZ')
      '2704 Polk St A, Houston, TX 77003'          -> ('Houston', 'TX')
      'Austin, TX'                                 -> ('Austin', 'TX')
      'Phoenix'                                    -> ('Phoenix', '')
    """
    raw = (location or "").strip()
    if not raw:
        return "", ""
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    if not parts:
        return "", ""

    # Strip trailing country token like 'USA', 'United States', 'UK'
    if len(parts) >= 2 and parts[-1].lower() in ("usa", "us", "united states", "uk", "united kingdom", "canada"):
        parts = parts[:-1]

    if len(parts) == 1:
        seg = parts[0]
        if re.match(r"^\d+\s+", seg):
            return "", ""
        return seg, ""

    # Detect US/CA 'ST 12345' or 'ST' in last segment -> city is the segment before it
    last = parts[-1]
    st_match = re.match(r"^([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?|\s+[A-Z]\d[A-Z]\s*\d[A-Z]\d)?$", last)
    if st_match and len(parts) >= 2:
        city = parts[-2]
        # Avoid returning a street line if location was '123 Main St, AZ 85018'
        if re.match(r"^\d+\s+", city):
            return "", st_match.group(1)
        return city, st_match.group(1)

    # Otherwise skip leading street address (starts with digits)
    for idx, seg in enumerate(parts):
        if not re.match(r"^\d+\s+", seg):
            state = parts[idx + 1] if idx + 1 < len(parts) else ""
            return seg, state
    return "", ""


def _clean_search_business_name(business_name: str, city: str = "") -> str:
    """Return a cleaner brand name for news/search queries (strip city or neighborhood suffix when redundant)."""
    name = re.sub(r"\s+", " ", (business_name or "").strip())
    if not name:
        return ""
    # Strip trailing ' - City' or ' | City'
    name = re.split(r"\s+[\-|–—]\s+", name, maxsplit=1)[0].strip()
    if city:
        c_esc = re.escape(city.strip())
        stripped = re.sub(rf"\s+(?:in\s+|of\s+)?{c_esc}$", "", name, flags=re.IGNORECASE).strip()
        if len(stripped) >= 4:
            name = stripped
    return name


def _is_plausible_person_name(name: str, business_name: str = "") -> bool:
    """Validate that a candidate string looks like a real 2-3 word human name."""
    if not name:
        return False
    cleaned = re.sub(r"\s+", " ", name.strip())
    # Strip trailing possessive "'s" / "’s"
    cleaned = re.sub(r"['’]s$", "", cleaned).strip()
    parts = cleaned.split(" ")
    if not (2 <= len(parts) <= 3):
        return False
    biz_lower = (business_name or "").lower().strip()
    low_cleaned = cleaned.lower()
    if low_cleaned in _PLACEHOLDER_NAMES or any(ph in low_cleaned for ph in ("john doe", "jane doe", "lorem ipsum")):
        return False
    if biz_lower and low_cleaned == biz_lower:
        return False
    # Reject strings that are mostly identical to business name tokens (e.g. "Guard Grace" for "Guard and Grace")
    if biz_lower:
        biz_tokens = {re.sub(r"[^a-z]", "", w) for w in biz_lower.split() if len(w) > 2}
        name_tokens = {re.sub(r"[^a-z]", "", w.lower()) for w in parts}
        if name_tokens and name_tokens.issubset(biz_tokens):
            return False
    for part in parts:
        alpha = re.sub(r"[^a-zA-Z\u00C0-\u024F]", "", part)
        if len(alpha) < 2 or len(alpha) > 20:
            return False
        if not part[0].isupper():
            return False
        # Reject ALL CAPS words like "LGO" or "NYC"
        if len(alpha) >= 2 and alpha.isupper():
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
    if any(sub in local for sub in _GENERIC_EMAIL_SUBSTRINGS):
        return False
    if local.endswith("group") or local.endswith("events") or local.endswith("team"):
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
    max_bytes: int = 650_000,
) -> tuple[int, str, str]:
    """Fetch URL returning (status, final_url, text). Never raises on network errors.

    Uses `iter_chunked` instead of `resp.content.read(max_bytes)` because aiohttp's
    `StreamReader.read(n)` returns after the first TCP chunk (~2-8 KB), which
    otherwise truncates HTML pages right after `<head><title>`.
    """
    low_path = urlparse(url).path.lower()
    if any(low_path.endswith(ext) for ext in _SKIP_EXTENSIONS if ext not in (".xml", ".json")):
        return 0, url, ""

    req_headers = {
        "User-Agent": random_ua(),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8",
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
            if ctype and not any(t in ctype for t in ("text/", "json", "xml", "xhtml", "rss", "atom")):
                return resp.status, str(resp.url), ""
            chunks: list[bytes] = []
            total = 0
            async for chunk in resp.content.iter_chunked(32_768):
                chunks.append(chunk)
                total += len(chunk)
                if total >= max_bytes:
                    break
            text = b"".join(chunks).decode("utf-8", errors="ignore")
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

        for key in ("founder", "founders", "owner", "owners", "director", "creator", "author", "employee", "employees", "member", "mainEntity", "@graph"):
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


def _clean_extracted_name(raw: str) -> str:
    """Normalize whitespace, strip trailing possessives ('s / ’s), and trim non-person trailing headline words."""
    cleaned = re.sub(r"\s+", " ", (raw or "").strip())
    cleaned = re.sub(r"['’]s$", "", cleaned).strip(" ,.;:-–—")
    parts = cleaned.split(" ")
    if len(parts) == 3:
        third_alpha = re.sub(r"[^a-zA-Z\u00C0-\u024F]", "", parts[2]).lower()
        if third_alpha in _NON_PERSON_WORDS:
            cleaned = f"{parts[0]} {parts[1]}"
    return cleaned


def _format_role(raw_role: str) -> str:
    """Format role preserving uppercase acronyms like CEO."""
    r = re.sub(r"\s+", " ", (raw_role or "").strip()).title()
    return re.sub(r"\bCeo\b", "CEO", r)


def _extract_candidates_from_text(
    text: str,
    source_tag: str,
    business_name: str,
) -> list[dict[str, str]]:
    """Run deterministic pattern extractors over visible page or snippet text."""
    found: list[dict[str, str]] = []
    if not text:
        return found

    # 1. Shared-surname pairs: "restaurateurs Jeffery and Michael Mastro", "Founders, chefs and brothers, Giacomo and Gennaro Alaio"
    for m in _SHARED_SURNAME_PAIR_RE.finditer(text):
        f1 = _clean_extracted_name(m.group(1))
        f2 = _clean_extracted_name(m.group(2))
        surname = _clean_extracted_name(m.group(3))
        snippet = re.sub(r"\s+", " ", m.group(0).strip())[:140]
        for first in (f1, f2):
            full = f"{first} {surname}"
            if _is_plausible_person_name(full, business_name):
                found.append({
                    "name": full,
                    "role": "Co-Founder / Owner",
                    "source": source_tag,
                    "evidence": f"{source_tag}: '{snippet}'",
                })

    # 2. Explicit role before name: "Chef Troy Guard", "Founder Sarah Jenkins", "CEO: John Doe"
    for m in _ROLE_NAME_RE.finditer(text):
        role = _format_role(m.group(1))
        name = _clean_extracted_name(m.group(2))
        if _is_plausible_person_name(name, business_name):
            snippet = re.sub(r"\s+", " ", m.group(0).strip())[:140]
            found.append({
                "name": name,
                "role": role,
                "source": source_tag,
                "evidence": f"{source_tag}: '{snippet}'",
            })

    # 2b. Meet/interview couple pairs: "Meet Brad and Sarah Casebier of Radiant Plumbing"
    for m in _MEET_PAIR_OF_RE.finditer(text):
        f1 = _clean_extracted_name(m.group(1))
        f2 = _clean_extracted_name(m.group(2))
        surname = _clean_extracted_name(m.group(3))
        snippet = re.sub(r"\s+", " ", m.group(0).strip())[:140]
        for first in (f1, f2):
            full = f"{first} {surname}"
            if _is_plausible_person_name(full, business_name):
                found.append({
                    "name": full,
                    "role": "Co-Founder / Owner",
                    "source": source_tag,
                    "evidence": f"{source_tag}: '{snippet}'",
                })

    # 3. Single-capture ownership/interview patterns (copyright omitted to avoid agency/vendor footer FPs)
    patterns = (
        (_FOUNDED_BY_RE, "Founder"),
        (_MEET_OWNER_RE, "Owner"),
        (_MEET_OF_RE, "Owner / Founder"),
        (_NAMED_AFTER_RE, "Founder / Owner"),
        (_ACTION_OWNER_RE, "Founder / Owner"),
        (_PRIVACY_CONTACT_RE, "Owner / Managing Contact"),
    )
    for regex, default_role in patterns:
        for m in regex.finditer(text):
            raw_name = next((g for g in m.groups() if g), "")
            name = _clean_extracted_name(raw_name)
            if _is_plausible_person_name(name, business_name):
                snippet = re.sub(r"\s+", " ", m.group(0).strip())[:140]
                found.append({
                    "name": name,
                    "role": default_role,
                    "source": source_tag,
                    "evidence": f"{source_tag}: '{snippet}'",
                })

    # 4. Name followed by role: "Sarah Jenkins, Founder"
    for m in _NAME_ROLE_RE.finditer(text):
        name = _clean_extracted_name(m.group(1))
        role = _format_role(m.group(2))
        if _is_plausible_person_name(name, business_name):
            snippet = re.sub(r"\s+", " ", m.group(0).strip())[:140]
            found.append({
                "name": name,
                "role": role,
                "source": source_tag,
                "evidence": f"{source_tag}: '{snippet}'",
            })

    # 5. Business possessive mention: "Houndstooth's Sean Henry" or "Bianco's Chris Bianco"
    if business_name:
        clean_brand = _clean_search_business_name(business_name)
        brand_tokens = [clean_brand]
        words = clean_brand.split()
        if len(words) >= 2:
            brand_tokens.append(words[0])
        for tok in dict.fromkeys(brand_tokens):
            if len(tok) < 5:
                continue
            poss_re = re.compile(rf"\b{re.escape(tok)}['’]s\s+{_FULL_NAME}")
            for m in poss_re.finditer(text):
                name = _clean_extracted_name(m.group(1))
                if _is_plausible_person_name(name, business_name):
                    snippet = re.sub(r"\s+", " ", m.group(0).strip())[:140]
                    found.append({
                        "name": name,
                        "role": "Owner / Principal",
                        "source": source_tag,
                        "evidence": f"{source_tag}: '{snippet}'",
                    })

    return found


_ROLE_ONLY_LINE_RE = re.compile(rf"^{_ROLE_PHRASE_RE}$")


def _strip_title_affixes(raw: str) -> str:
    """Remove leading honorifics and trailing degrees/credentials before person-name validation."""
    s = re.sub(r"\s+", " ", (raw or "").strip())
    s = re.sub(r"^(?:Dr|Mr|Ms|Mrs|Chef)\.?\s+", "", s)
    s = re.sub(r",?\s*\b(?:DDS|DMD|MD|DO|DC|DVM|PhD|Esq\.?|CPA|AIA|PE)\b\.?$", "", s)
    return _clean_extracted_name(s)


def _extract_team_cards_from_soup(
    soup: BeautifulSoup,
    source_tag: str,
    business_name: str,
) -> list[dict[str, str]]:
    """Extract name+role pairs split across adjacent HTML tags (e.g. <h3>Jane Doe</h3><p>Founder & CEO</p>)."""
    found: list[dict[str, str]] = []
    seen_names: set[str] = set()

    for heading in soup.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "strong", "b"]):
        raw_head = re.sub(r"\s+", " ", heading.get_text(" ", strip=True)).strip()
        if not raw_head or len(raw_head) > 90:
            continue

        # Gather adjacent sibling text or immediate parent card subtitle text (short tags only)
        neighbor_texts: list[str] = []
        sib = heading.find_next_sibling(["p", "span", "div", "h2", "h3", "h4", "h5", "h6", "small", "em"])
        if sib:
            stxt = re.sub(r"\s+", " ", sib.get_text(" ", strip=True)).strip()
            if 2 <= len(stxt) <= 140:
                neighbor_texts.append(stxt)
        parent = heading.parent
        if parent and parent.name in ("div", "li", "article", "section", "figcaption"):
            for child in parent.find_all(["p", "span", "small", "h3", "h4", "h5", "h6"], limit=4):
                if child is heading:
                    continue
                ctxt = re.sub(r"\s+", " ", child.get_text(" ", strip=True)).strip()
                if 2 <= len(ctxt) <= 140 and ctxt != raw_head and ctxt not in neighbor_texts:
                    neighbor_texts.append(ctxt)

        if not neighbor_texts:
            continue

        # Case A: Heading is Person Name (or "First Last Role") -> neighbor/inline states leadership role
        cand_name = _strip_title_affixes(raw_head)
        if not _is_plausible_person_name(cand_name, business_name):
            # Handle combined heading like "Lee Newman Chief Executive Officer"
            inline_m = re.match(rf"^(?P<person>{_NAME_TOKEN}\s+{_NAME_TOKEN})\s+(?P<role>{_ROLE_PHRASE_RE})$", _strip_title_affixes(raw_head))
            if inline_m and _is_plausible_person_name(inline_m.group("person"), business_name):
                pname = _clean_extracted_name(inline_m.group("person"))
                key = pname.lower()
                if key not in seen_names:
                    seen_names.add(key)
                    found.append({
                        "name": pname,
                        "role": _format_role(inline_m.group("role")),
                        "source": source_tag,
                        "evidence": f"{source_tag} team card: '{raw_head[:80]}'",
                    })
                continue

        if _is_plausible_person_name(cand_name, business_name):
            for ntxt in neighbor_texts:
                rm = re.search(rf"\b({_ROLE_PHRASE_RE})\b", ntxt)
                if rm and (_ROLE_ONLY_LINE_RE.match(ntxt) or len(ntxt) <= 80):
                    key = cand_name.lower()
                    if key not in seen_names:
                        seen_names.add(key)
                        found.append({
                            "name": cand_name,
                            "role": _format_role(rm.group(1)),
                            "source": source_tag,
                            "evidence": f"{source_tag} team card: '{cand_name} — {ntxt[:80]}'",
                        })
                    break
            continue

        # Case B: Heading is Role ("Founder & Owner") -> neighbor is Person Name
        rm_head = re.search(rf"\b({_ROLE_PHRASE_RE})\b", raw_head)
        if rm_head and len(raw_head) <= 50:
            for ntxt in neighbor_texts:
                cand2 = _strip_title_affixes(ntxt)
                if _is_plausible_person_name(cand2, business_name):
                    key = cand2.lower()
                    if key not in seen_names:
                        seen_names.add(key)
                        found.append({
                            "name": cand2,
                            "role": _format_role(rm_head.group(1)),
                            "source": source_tag,
                            "evidence": f"{source_tag} team card: '{raw_head} — {cand2}'",
                        })
                    break

    return found


_WP_LEADERSHIP_RE = re.compile(
    r"\b(owner|co-owner|founder|co-founder|ceo|president|proprietor|chef|partner|director|principal)\b",
    re.IGNORECASE,
)


def _extract_wp_users(
    raw_json: str,
    business_name: str,
    known_emails: list[str] | None = None,
) -> list[dict[str, str]]:
    """Parse WordPress `/wp-json/wp/v2/users` strictly to avoid agency/blogger false positives.

    Only returns a WP user when corroborated by:
      - an owner/founder/chef/leadership keyword in their WP bio `description`, OR
      - their surname appearing in `business_name` (e.g. Elena Vance -> Vance Dental), OR
      - their first/last name matching a known personal email on the domain.
    Multi-author blog/agency sites (3+ uncorroborated users) are skipped completely.
    """
    try:
        data = json.loads(raw_json)
    except Exception:
        return []
    if not isinstance(data, list):
        return []

    biz_low = (business_name or "").lower()
    email_locals = {
        e.split("@", 1)[0].lower()
        for e in (known_emails or [])
        if isinstance(e, str) and "@" in e
    }

    out: list[dict[str, str]] = []
    for user in data[:8]:
        if not isinstance(user, dict):
            continue
        name = _clean_extracted_name(str(user.get("name") or ""))
        if not _is_plausible_person_name(name, business_name):
            continue
        desc = str(user.get("description") or "").strip()
        first, last = _split_name(name)
        first_l, last_l = first.lower(), last.lower()

        has_role_bio = bool(desc and _WP_LEADERSHIP_RE.search(desc))
        surname_in_biz = bool(len(last_l) >= 4 and last_l in biz_low)
        matches_email = any(
            (len(first_l) >= 3 and first_l in loc) or (len(last_l) >= 4 and last_l in loc)
            for loc in email_locals
        )

        if has_role_bio or surname_in_biz or matches_email:
            role = "Owner / Author" if has_role_bio else "Site Owner / Author"
            out.append({
                "name": name,
                "role": role,
                "source": "wp_users",
                "evidence": (
                    f"WordPress author bio: '{name} — {desc[:100]}'"
                    if has_role_bio
                    else f"WordPress author profile corroborated by business/email: '{name}'"
                ),
            })
    return out


# ─── Layer 1: Website Deep Crawl ──────────────────────────────────────────────

def _extract_hydration_strings(soup: BeautifulSoup, max_chars: int = 2400) -> str:
    """Pull readable copy fragments from Next.js __NEXT_DATA__ or JSON scripts when SSR body is sparse."""
    chunks: list[str] = []
    total = 0
    for script in soup.find_all("script"):
        sid = str(script.get("id") or "")
        stype = str(script.get("type") or "").lower()
        if sid != "__NEXT_DATA__" and "application/json" not in stype:
            continue
        raw = (script.string or script.get_text() or "").strip()
        if not raw or len(raw) > 250_000:
            continue
        # Extract JSON string leaf values containing spaces (natural prose/titles)
        for val in re.findall(r'"([^"\\]{12,500})"', raw):
            if " " not in val or val.startswith(("http://", "https://", "/", "data:")):
                continue
            if "{" in val or "function(" in val or "webpack" in val:
                continue
            cleaned = re.sub(r"\s+", " ", val.replace("\\n", " ")).strip()
            if len(cleaned) >= 12:
                chunks.append(cleaned)
                total += len(cleaned) + 1
                if total >= max_chars:
                    return " ".join(chunks)[:max_chars]
    return " ".join(chunks)[:max_chars]


def _extract_main_and_footer_text(html: str) -> tuple[str, str]:
    """Return (main_visible_text, footer_text) with nav/header/script chrome stripped."""
    soup = BeautifulSoup(html, "lxml")
    hydration_hint = ""
    footer_chunks: list[str] = []
    for f in soup.find_all("footer"):
        ft = re.sub(r"\s+", " ", f.get_text(separator=" ")).strip()
        if ft:
            footer_chunks.append(ft)
    footer_text = " ".join(footer_chunks)[:800]

    for tag in soup(["script", "style", "noscript", "svg", "nav", "header", "footer"]):
        tag.decompose()
    main_el = soup.find("main") or soup.find("article") or soup.body or soup
    main_text = re.sub(r"\s+", " ", main_el.get_text(separator=" ")).strip()

    # Fallback if aggressive nav/header stripping left too little text
    if len(main_text) < 120:
        soup_fb = BeautifulSoup(html, "lxml")
        hydration_hint = _extract_hydration_strings(soup_fb)
        for tag in soup_fb(["script", "style", "noscript", "svg"]):
            tag.decompose()
        main_text = re.sub(r"\s+", " ", soup_fb.get_text(separator=" ")).strip()
    elif len(main_text) < 400:
        hydration_hint = _extract_hydration_strings(BeautifulSoup(html, "lxml"))

    if hydration_hint and hydration_hint[:60] not in main_text:
        main_text = f"{main_text} {hydration_hint}".strip()

    return main_text, footer_text


async def _discover_sitemap_owner_urls(
    session: aiohttp.ClientSession,
    orig: str,
) -> list[str]:
    """Fetch `/sitemap.xml` (lightweight) to uncover `/about`, `/team`, `/press`, `/story` URLs."""
    found: list[str] = []
    orig_domain = domain_of(orig)
    for path in ("/sitemap.xml", "/page-sitemap.xml"):
        st, _, xml_txt = await _fetch_text(session, urljoin(orig, path), timeout_s=5.0, max_bytes=180_000)
        if st != 200 or not xml_txt or "<loc>" not in xml_txt.lower():
            continue
        locs = re.findall(r"<loc>\s*([^<]+?)\s*</loc>", xml_txt, flags=re.IGNORECASE)
        for u in locs:
            low = u.lower()
            if domain_of(u) != orig_domain:
                continue
            if any(low.endswith(ext) for ext in _SKIP_EXTENSIONS):
                continue
            if any(k in low for k in ("about", "story", "team", "chef", "founder", "owner", "people", "leadership", "press", "who-we-are", "bio", "contact")):
                found.append(u.strip())
        if found:
            break
    return list(dict.fromkeys(found))[:8]


_REPUTABLE_PRESS_DOMAINS = (
    "eater.com",
    "nytimes.com",
    "washingtonian.com",
    "timeout.com",
    "culturemap.com",
    "chron.com",
    "houstonchronicle.com",
    "phoenixnewtimes.com",
    "azcentral.com",
    "resy.com",
    "bonappetit.com",
    "foodandwine.com",
    "infatuation.com",
    "grubstreet.com",
    "newyorker.com",
    "papercitymag.com",
    "texasmonthly.com",
)

_PARENT_GROUP_DOMAIN_HINTS = (
    "hospitality",
    "restaurantgroup",
    "dininggroup",
    "projects",
    "pappas.com",
    "starr-restaurants",
    "unionSquare",
)


def _score_owner_url(u: str) -> int:
    low = (u or "").lower()
    if any(k in low for k in ("/about", "/our-story", "/who-we-are", "/founder", "/owner", "/leadership")):
        return 100
    if any(k in low for k in ("/team", "/people", "/doctors", "/attorneys", "/providers", "/brokers")):
        return 80
    if any(k in low for k in ("/press", "/story", "/bio", "/company", "/management", "/history")):
        return 60
    if "/contact" in low:
        return 35
    if any(k in low for k in ("privacy", "terms", "legal")):
        return 20
    return 10


def _retry_www_variant(url: str) -> str:
    parsed = urlparse(url)
    host = parsed.netloc
    if not host:
        return ""
    alt_host = host[4:] if host.lower().startswith("www.") else f"www.{host}"
    return parsed._replace(netloc=alt_host).geturl()


_SPA_RENDER_SEM: asyncio.Semaphore | None = None


async def _render_csr_spa_if_empty(url: str) -> str:
    """When HTTP 200 returned an empty JS CSR shell (<220 chars), render cleanly via Chromium if available."""
    global _SPA_RENDER_SEM
    if _SPA_RENDER_SEM is None:
        _SPA_RENDER_SEM = asyncio.Semaphore(1)
    try:
        from playwright.async_api import async_playwright
    except Exception:
        return ""

    async def _run_render() -> str:
        async with async_playwright() as p:
            browser = await p.chromium.launch(headless=True, args=["--no-sandbox"])
            try:
                page = await browser.new_page()
                await page.goto(url, wait_until="domcontentloaded", timeout=4500)
                await page.wait_for_timeout(600)
                html = await page.content()
                low = (html or "").lower()
                if any(tok in low for tok in ("captcha", "turnstile", "verify you are human", "cf-challenge")):
                    return ""
                return html or ""
            finally:
                await browser.close()

    async with _SPA_RENDER_SEM:
        try:
            return await asyncio.wait_for(_run_render(), timeout=8.5)
        except Exception:
            return ""


async def _crawl_website_for_owner(
    session: aiohttp.ClientSession,
    website: str,
    business_name: str,
    known_emails: list[str] | None = None,
) -> dict[str, Any]:
    """Crawl homepage, prioritized about/team/story pages, CMS JSON, press links, parent domain, and WP users."""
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

    status, final_url, home_html = await _fetch_text(session, base, timeout_s=10.0, max_bytes=1_800_000)
    if status == 0 and not home_html:
        alt = _retry_www_variant(base)
        if alt:
            status, final_url, home_html = await _fetch_text(session, alt, timeout_s=8.0, max_bytes=1_800_000)
            if final_url:
                orig = origin_of(final_url) or orig

    if status == 200 and home_html:
        vis_text, _ = _extract_main_and_footer_text(home_html)
        if len(vis_text) < 220:
            rendered = await _render_csr_spa_if_empty(final_url or base)
            if rendered and len(rendered) > len(home_html):
                home_html = rendered

    orig_domain = domain_of(orig)
    urls_to_visit: list[tuple[str, str]] = []
    press_external_urls: list[str] = []
    parent_group_urls: list[str] = []

    def _collect_links(html_doc: str, page_orig: str) -> list[str]:
        s_doc = BeautifulSoup(html_doc, "lxml")
        found_local: list[str] = []
        for a in s_doc.find_all("a", href=True):
            href = (a.get("href") or "").strip()
            if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
                continue
            low_href = href.lower()
            link_text = a.get_text(" ", strip=True).lower()
            if "facebook.com/" in low_href and "sharer" not in low_href:
                result["facebooks"].append(href)
            elif "yelp.com/biz/" in low_href:
                result["yelps"].append(href)
            elif any(low_href.split("?")[0].endswith(ext) for ext in _SKIP_EXTENSIONS):
                continue
            else:
                full = urljoin(page_orig, href)
                full_dom = domain_of(full)
                if full_dom == orig_domain:
                    if any(k in low_href or k in link_text for k in _OWNER_LINK_KEYWORDS):
                        found_local.append(full)
                elif any(pdom in full_dom for pdom in _REPUTABLE_PRESS_DOMAINS):
                    # Prefer specific restaurant/restaurateur/owner articles over generic city "best-" maps
                    if "/maps/" not in low_href and "best-" not in low_href:
                        press_external_urls.append(full)
                elif any(gh in full_dom.lower() for gh in _PARENT_GROUP_DOMAIN_HINTS):
                    parent_group_urls.append(origin_of(full))
        return found_local

    if home_html:
        urls_to_visit.append((final_url or base, home_html))
        result["sources_checked"].append("website_home")
        discovered_links = _collect_links(home_html, orig)

        # If homepage yielded < 3 owner/about links (common on location subpages or JS menus), check sitemap.xml
        if len(discovered_links) < 3:
            sitemap_links = await _discover_sitemap_owner_urls(session, orig)
            discovered_links.extend(sitemap_links)

        # Also visit root origin if `base` was a nested location path (e.g. /locations/postino-arcadia or /uws)
        if urlparse(base).path not in ("", "/"):
            discovered_links.append(orig + "/")

        # Prioritize discovered links + high-value standard paths
        seen_urls = {base.rstrip("/"), (final_url or "").rstrip("/")}
        candidate_urls: list[str] = []
        for u in discovered_links + [urljoin(orig, p) for p in _OWNER_PATHS]:
            norm = u.split("#")[0].rstrip("/")
            low_norm = norm.lower()
            if any(low_norm.split("?")[0].endswith(ext) for ext in _SKIP_EXTENSIONS):
                continue
            if norm not in seen_urls:
                seen_urls.add(norm)
                candidate_urls.append(norm)

        # Prioritize high-signal owner pages (/about, /our-story, /leadership) ahead of location rosters/legal
        candidate_urls.sort(key=_score_owner_url, reverse=True)

        # Fetch up to 6 key subpages + CMS REST/JSON pages concurrently
        subpages_task = asyncio.gather(
            *[_fetch_text(session, u, timeout_s=7.0, max_bytes=1_200_000) for u in candidate_urls[:6]],
            return_exceptions=True,
        )
        cms_task = fetch_cms_json_pages(session, orig, home_html, _fetch_text)
        subpages, cms_pages = await asyncio.gather(subpages_task, cms_task, return_exceptions=True)

        if isinstance(subpages, list):
            for item in subpages:
                if isinstance(item, tuple) and item[2]:
                    urls_to_visit.append((item[1], item[2]))
                    if "press" in (item[1] or "").lower():
                        _collect_links(item[2], orig)
        if isinstance(cms_pages, list):
            urls_to_visit.extend(cms_pages)

    # Follow parent corporate/hospitality domain from known lead email or external hospitality link
    parent_origins_to_fetch: list[str] = [p for p in dict.fromkeys(parent_group_urls) if p and domain_of(p) != orig_domain][:1]
    for em in (known_emails or []):
        if not isinstance(em, str) or "@" not in em:
            continue
        em_dom = em.split("@", 1)[1].lower().strip()
        if em_dom and em_dom not in _FREE_EMAIL_DOMAINS and em_dom != orig_domain:
            cand_orig = f"https://{em_dom}"
            if cand_orig not in parent_origins_to_fetch:
                parent_origins_to_fetch.append(cand_orig)
            break

    for parent_orig in parent_origins_to_fetch[:1]:
        p_dom = domain_of(parent_orig)
        st_p, fin_p, p_home_html = await _fetch_text(session, parent_orig, timeout_s=6.0)
        p_targets: list[str] = [f"{parent_orig}/about", f"{parent_orig}/team", f"{parent_orig}/our-company", f"{parent_orig}/leadership"]
        if p_home_html:
            urls_to_visit.append((fin_p or parent_orig, p_home_html))
            psoup = BeautifulSoup(p_home_html, "lxml")
            for a in psoup.find_all("a", href=True):
                href = (a.get("href") or "").strip()
                if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
                    continue
                full_p = urljoin(parent_orig, href).split("#")[0].rstrip("/")
                if domain_of(full_p) == p_dom and any(k in full_p.lower() or k in a.get_text(" ", strip=True).lower() for k in _OWNER_LINK_KEYWORDS):
                    if full_p not in p_targets and full_p != parent_orig.rstrip("/"):
                        p_targets.insert(0, full_p)
        parent_pages = await asyncio.gather(
            *[_fetch_text(session, u, timeout_s=6.0) for u in list(dict.fromkeys(p_targets))[:4]],
            return_exceptions=True,
        )
        for item in parent_pages:
            if isinstance(item, tuple) and item[2]:
                urls_to_visit.append((item[1], item[2]))

    # Parse highest-signal pages (/about, /team, /leadership, parent) first and stop early once a strong owner is found
    urls_to_visit.sort(key=lambda pair: _score_owner_url(pair[0]), reverse=True)
    for page_idx, (page_url, html) in enumerate(urls_to_visit):
        path = urlparse(page_url).path.lower() or "/"
        is_parent = domain_of(page_url) != orig_domain
        if is_parent:
            source_tag = "parent_company"
        elif any(k in path for k in ("about", "story", "team", "founder", "leadership", "people", "chef", "press", "bio", "who-we-are")):
            source_tag = "website_about"
        elif any(k in path for k in ("privacy", "terms", "impressum", "legal")):
            source_tag = "website_legal"
        else:
            source_tag = "website_home"

        soup = BeautifulSoup(html, "lxml")

        # JSON-LD, Team Cards & Meta author & Meta description
        result["candidates"].extend(_extract_jsonld_people(soup, business_name))
        result["candidates"].extend(_extract_team_cards_from_soup(soup, source_tag, business_name))
        meta_author = soup.find("meta", attrs={"name": re.compile(r"^author$", re.I)})
        if meta_author and meta_author.get("content"):
            author_val = _clean_extracted_name(str(meta_author["content"]))
            if _is_plausible_person_name(author_val, business_name):
                result["candidates"].append({
                    "name": author_val,
                    "role": "Author / Owner",
                    "source": "meta_author",
                    "evidence": f"HTML meta author: '{author_val}'",
                })

        meta_desc = ""
        md_tag = soup.find("meta", attrs={"property": "og:description"}) or soup.find("meta", attrs={"name": "description"})
        if md_tag and md_tag.get("content"):
            meta_desc = re.sub(r"\s+", " ", str(md_tag["content"])).strip()

        # Clean visible body text (nav/header/footer stripped so footer web-designer credits never pollute regexes)
        main_text, footer_text = _extract_main_and_footer_text(html)
        combined_for_regex = f"{main_text} {meta_desc}".strip()

        result["candidates"].extend(_extract_candidates_from_text(combined_for_regex, source_tag, business_name))
        result["emails"].extend(extract_emails(html))
        result["phones"].extend(extract_phones(html))
        result["linkedins"].extend(extract_linkedin_urls(html))
        result["instagrams"].extend(extract_ig_urls(html))

        if (main_text or meta_desc) and (source_tag in ("website_about", "website_legal", "parent_company") or len(result["snippets"]) < 2):
            snippet_body = main_text[:2800] if main_text else meta_desc[:600]
            if meta_desc and meta_desc[:80] not in snippet_body:
                snippet_body = f"Description: {meta_desc[:350]} | {snippet_body}"
            if footer_text:
                snippet_body = f"{snippet_body} | Footer: {footer_text[:300]}"
            result["snippets"].append(f"[{source_tag} {page_url}] {snippet_body}")

        if page_idx >= 1 and any(
            c.get("source") in ("schema_jsonld", "website_about", "parent_company", "team_card")
            and any(
                k in (c.get("role") or "").lower()
                for k in ("owner", "founder", "co-founder", "ceo", "president", "principal", "partner", "managing", "director", "chef", "proprietor")
            )
            for c in result["candidates"]
        ):
            break

    # Follow up to 2 curated press links discovered on `/press` when website itself has no strong owner yet
    if not result["candidates"] and press_external_urls:
        top_press = list(dict.fromkeys(press_external_urls))[:2]
        press_pages = await asyncio.gather(
            *[_fetch_text(session, pu, timeout_s=7.0, max_bytes=250_000) for pu in top_press],
            return_exceptions=True,
        )
        for item in press_pages:
            if not (isinstance(item, tuple) and item[2]):
                continue
            p_url, p_html = item[1], item[2]
            p_soup = BeautifulSoup(p_html, "lxml")
            p_title = p_soup.title.get_text(" ", strip=True) if p_soup.title else ""
            p_main, _ = _extract_main_and_footer_text(p_html)
            p_sample = f"{p_title}. {p_main[:1800]}".strip()
            # Only extract regex candidates if the article headline/URL itself is directly about this business
            # (prevents roundup articles mentioning another restaurant's owner like La Fisheria -> Rebecca Masson)
            if _business_matches_text(business_name, p_title) or _business_matches_text(business_name, p_url.replace("-", " ")):
                result["candidates"].extend(_extract_candidates_from_text(p_sample, "website_about", business_name))
                result["snippets"].append(f"[press_article {p_url}] {p_sample[:1400]}")

    # WordPress `/wp-json/wp/v2/users` check (strictly corroborated)
    wp_status, _, wp_text = await _fetch_text(session, urljoin(orig, "/wp-json/wp/v2/users"), timeout_s=6.0)
    if wp_status == 200 and wp_text:
        combined_emails = list(known_emails or []) + result["emails"]
        wp_users = _extract_wp_users(wp_text, business_name, known_emails=combined_emails)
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


_GENERIC_BIZ_SUFFIXES = (
    "winecafe",
    "wine bar",
    "steakhouse",
    "restaurant",
    "kitchen",
    "bistro",
    "eatery",
    "cafe",
    "coffee",
    "salon",
    "studio",
    "medspa",
    "dental",
    "clinic",
    "roofing",
    "plumbing",
    "hvac",
    "llc",
    "inc",
    "corp",
)


def _business_matches_text(business_name: str, text: str) -> bool:
    """Verify a press/search result actually refers to the target business (avoids unrelated news)."""
    if not business_name or not text:
        return False
    low_text = text.lower()
    clean_biz = _clean_search_business_name(business_name).lower()
    if clean_biz and clean_biz in low_text:
        return True
    # Also allow punctuation-normalized match (e.g. "Nancy's Hustle" vs "Nancy’s Hustle", "Pig & Khao" vs "Pig and Khao")
    norm_text = re.sub(r"[’'`&]", " ", low_text)
    norm_text = re.sub(r"\band\b", " ", norm_text)
    norm_text = re.sub(r"\s+", " ", norm_text)
    norm_biz = re.sub(r"[’'`&]", " ", clean_biz)
    norm_biz = re.sub(r"\band\b", " ", norm_biz)
    norm_biz = re.sub(r"\s+", " ", norm_biz).strip()
    if len(norm_biz) >= 4 and norm_biz in norm_text:
        return True
    # Try dropping trailing generic category word(s) ("Postino WineCafe" -> "Postino") when >= 5 chars
    for suf in _GENERIC_BIZ_SUFFIXES:
        if norm_biz.endswith(" " + suf):
            brand_root = norm_biz[: -(len(suf) + 1)].strip()
            if len(brand_root) >= 5 and brand_root in norm_text:
                return True
    # Try dropping trailing 1-word neighborhood suffix (e.g. "Nook Kitchen Arcadia" -> "Nook Kitchen")
    words = [w for w in norm_biz.split() if w not in ("the", "a", "an")]
    if len(words) >= 3:
        prefix = " ".join(words[:-1])
        if len(prefix) >= 5 and prefix in norm_text:
            return True
    return False


def _strip_news_publisher(title: str) -> str:
    """Strip trailing ' - Publisher Name' from Google News RSS titles."""
    return re.sub(r"\s+[-–—]\s+[^\-–—]{2,60}$", "", (title or "").strip()).strip()


async def _query_google_news_rss(
    session: aiohttp.ClientSession,
    business_name: str,
    city: str,
    state: str = "",
) -> dict[str, Any]:
    """Query Google News RSS (free, no API key, reliable HTTP 200) for owner/founder/chef/interview coverage."""
    out: dict[str, Any] = {"candidates": [], "snippets": []}
    clean_biz = _clean_search_business_name(business_name, city)
    if not clean_biz:
        return out

    # Also prepare a shorter variant if business_name has a trailing neighborhood (e.g. "Nook Kitchen Arcadia" -> "Nook Kitchen")
    words = clean_biz.split()
    short_biz = " ".join(words[:-1]) if len(words) >= 3 else clean_biz
    is_single_word_brand = len(short_biz.split()) == 1

    # Expand NYC boroughs so local press mentioning "NYC" / "New York" still matches
    city_terms: list[str] = []
    if city:
        city_terms.append(city.lower())
        if city.lower() in ("brooklyn", "manhattan", "queens", "bronx", "williamsburg"):
            city_terms.extend(["new york", "nyc", "brooklyn", "williamsburg", "manhattan"])

    if city_terms and is_single_word_brand:
        # Single-word brands (e.g. "Sweetwater", "Sungold") MUST include city context in the query
        loc_part = f' ("{city}" OR "NYC")' if city.lower() in ("brooklyn", "manhattan", "queens", "bronx") else f' "{city}"'
    elif city:
        loc_part = f' "{city}"'
    else:
        loc_part = ""

    queries = [
        f'"{short_biz}"{loc_part} (owner OR founder OR "co-owner" OR chef OR restaurateur OR CEO OR president OR partner)',
        f'"{short_biz}"{loc_part} ("Meet" OR "Q&A" OR "founded by" OR "co-founder" OR "managing partner" OR "opened by")',
    ]
    relaxed_queries: list[str] = []
    if city:
        relaxed_queries.append(f'"{short_biz}" {city} (owner OR founder OR CEO OR president)')
    if state and not is_single_word_brand:
        relaxed_queries.append(f'"{short_biz}" {state} (owner OR founder OR CEO)')
    if not is_single_word_brand:
        relaxed_queries.append(f'"{short_biz}" ("founded by" OR "co-founder" OR "owner" OR "CEO")')
    elif not city:
        relaxed_queries.append(f'"{short_biz}" (owner OR founder OR CEO OR "founded by")')

    seen_titles: set[str] = set()
    rss_headers = {
        "User-Agent": "MastOS-OwnerResearch/1.0 (+https://mast-flow.com)",
        "Accept": "application/rss+xml, application/xml, text/xml, */*",
    }

    async def _run_rss_query(q: str) -> None:
        url = f"https://news.google.com/rss/search?q={quote_plus(q)}&hl=en-US&gl=US&ceid=US:en"
        status, _, xml_txt = await _fetch_text(session, url, timeout_s=8.0, headers=rss_headers, max_bytes=250_000)
        if status != 200 or not xml_txt or "<item>" not in xml_txt.lower():
            return
        soup = BeautifulSoup(xml_txt, "xml")
        for item in soup.find_all("item")[:8]:
            raw_title = (item.title.text if item.title else "").strip()
            if not raw_title or raw_title in seen_titles:
                continue
            seen_titles.add(raw_title)
            headline = _strip_news_publisher(raw_title)
            if not _business_matches_text(business_name, headline):
                continue

            desc_raw = item.description.text if item.description else ""
            desc_clean = re.sub(r"\s+", " ", BeautifulSoup(desc_raw, "lxml").get_text(" ", strip=True)) if desc_raw else ""
            full_text_low = f"{headline} {desc_clean}".lower()

            # Single-word names like "Sweetwater" or "Aska" must show city/hospitality context in the result to avoid homonyms
            if is_single_word_brand and city_terms:
                if not any(ct in full_text_low for ct in city_terms) and not any(
                    kw in full_text_low for kw in ("restaurant", "chef", "bistro", "bar", "hotel", "eater", "resy", "dining", "hospitality")
                ):
                    continue

            out["candidates"].extend(_extract_candidates_from_text(headline, "google_news", business_name))
            out["snippets"].append(f"[google_news] {raw_title[:240]}")

    for q in queries:
        await _run_rss_query(q)
    if len(out["snippets"]) < 2:
        for rq in relaxed_queries:
            await _run_rss_query(rq)

    return out


async def _query_wikipedia_api(
    session: aiohttp.ClientSession,
    business_name: str,
    city: str,
) -> dict[str, Any]:
    """Query Wikimedia OpenSearch / Search API with a compliant User-Agent for notable businesses."""
    out: dict[str, Any] = {"candidates": [], "snippets": []}
    clean_biz = _clean_search_business_name(business_name, city)
    if not clean_biz:
        return out
    q = f"{clean_biz} {city}".strip()
    url = (
        "https://en.wikipedia.org/w/api.php?"
        f"action=query&list=search&srsearch={quote_plus(q)}&format=json&srlimit=2"
    )
    headers = {"User-Agent": "MastOS/1.0 (https://mast-flow.com; support@mast-flow.com)"}
    status, _, raw = await _fetch_text(session, url, timeout_s=6.0, headers=headers, max_bytes=120_000)
    if status != 200 or not raw:
        return out
    try:
        hits = ((json.loads(raw).get("query") or {}).get("search")) or []
    except Exception:
        return out

    for hit in hits[:2]:
        pageid = hit.get("pageid")
        title = str(hit.get("title") or "")
        snippet = re.sub(r"<[^>]+>", " ", str(hit.get("snippet") or ""))
        snippet = re.sub(r"\s+", " ", snippet).strip()
        if not _business_matches_text(business_name, f"{title} {snippet}"):
            continue

        extract_text = ""
        if pageid:
            ex_url = (
                "https://en.wikipedia.org/w/api.php?"
                f"action=query&prop=extracts&explaintext=true&exchars=4000&pageids={pageid}&format=json"
            )
            st2, _, raw2 = await _fetch_text(session, ex_url, timeout_s=6.0, headers=headers, max_bytes=120_000)
            if st2 == 200 and raw2:
                try:
                    pages = (json.loads(raw2).get("query") or {}).get("pages") or {}
                    extract_text = str((pages.get(str(pageid)) or {}).get("extract") or "").strip()
                except Exception:
                    extract_text = ""

        combined = f"{title}: {extract_text or snippet}".strip()
        if not _business_matches_text(business_name, combined):
            continue
        out["candidates"].extend(_extract_candidates_from_text(combined[:3000], "wikipedia", business_name))
        out["snippets"].append(f"[wikipedia] {combined[:1600]}")
    return out


async def _query_official_search_apis(
    session: aiohttp.ClientSession,
    business_name: str,
    city: str,
    state: str,
) -> dict[str, Any]:
    """Query Serper.dev, Brave Search API, or Tavily API when configured via env vars."""
    out: dict[str, Any] = {
        "candidates": [],
        "linkedins": [],
        "yelps": [],
        "facebooks": [],
        "snippets": [],
        "used_api": False,
    }
    clean_biz = _clean_search_business_name(business_name, city)
    loc_part = f' "{city}"' if city else ""
    queries = [
        ("search_owner", f'"{clean_biz}"{loc_part} (owner OR founder OR "co-owner" OR CEO OR chef)'),
        ("search_linkedin", f'site:linkedin.com/in "{clean_biz}"{loc_part} (owner OR founder OR CEO OR partner)'),
    ]

    def _ingest_result(tag: str, title: str, snippet: str, href: str) -> None:
        if "linkedin.com/in/" in href.lower():
            out["linkedins"].append(href)
            m = _LINKEDIN_TITLE_RE.match(title)
            if m and _is_plausible_person_name(m.group(1), business_name):
                out["candidates"].append({
                    "name": _clean_extracted_name(m.group(1)),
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
            out["snippets"].append(f"[{tag}] {combined[:450]}")

    serper_key = os.getenv("SERPER_API_KEY")
    if serper_key:
        out["used_api"] = True
        for tag, q in queries:
            try:
                async with session.post(
                    "https://google.serper.dev/search",
                    headers={"X-API-KEY": serper_key, "Content-Type": "application/json"},
                    json={"q": q, "num": 6},
                    timeout=aiohttp.ClientTimeout(total=8.0),
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        for item in (data.get("organic") or [])[:6]:
                            _ingest_result(
                                tag,
                                str(item.get("title") or ""),
                                str(item.get("snippet") or ""),
                                str(item.get("link") or ""),
                            )
            except Exception as exc:
                log.debug(f"Serper query failed ({tag}): {exc}")
        return out

    brave_key = os.getenv("BRAVE_API_KEY")
    if brave_key:
        out["used_api"] = True
        for tag, q in queries:
            try:
                async with session.get(
                    f"https://api.search.brave.com/res/v1/web/search?q={quote_plus(q)}&count=6",
                    headers={"X-Subscription-Token": brave_key, "Accept": "application/json"},
                    timeout=aiohttp.ClientTimeout(total=8.0),
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        for item in ((data.get("web") or {}).get("results") or [])[:6]:
                            _ingest_result(
                                tag,
                                str(item.get("title") or ""),
                                str(item.get("description") or ""),
                                str(item.get("url") or ""),
                            )
            except Exception as exc:
                log.debug(f"Brave Search query failed ({tag}): {exc}")
        return out

    tavily_key = os.getenv("TAVILY_API_KEY")
    if tavily_key:
        out["used_api"] = True
        for tag, q in queries:
            try:
                async with session.post(
                    "https://api.tavily.com/search",
                    headers={"Content-Type": "application/json"},
                    json={"api_key": tavily_key, "query": q, "max_results": 5, "search_depth": "basic"},
                    timeout=aiohttp.ClientTimeout(total=10.0),
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        for item in (data.get("results") or [])[:5]:
                            _ingest_result(
                                tag,
                                str(item.get("title") or ""),
                                str(item.get("content") or ""),
                                str(item.get("url") or ""),
                            )
            except Exception as exc:
                log.debug(f"Tavily query failed ({tag}): {exc}")
        return out

    return out


_DDG_SEARCH_SEM: asyncio.Semaphore | None = None
_ddg_blocked_until: float = 0.0


async def _run_search_dorks(
    session: aiohttp.ClientSession,
    business_name: str,
    location: str,
) -> dict[str, Any]:
    """Run multi-source search OSINT: Official Search APIs (if keyed) + Google News RSS + Wikipedia + DDG fallback."""
    out: dict[str, Any] = {
        "candidates": [],
        "linkedins": [],
        "yelps": [],
        "facebooks": [],
        "snippets": [],
    }
    if not business_name:
        return out

    city, state = _extract_city_state(location)

    api_task = _query_official_search_apis(session, business_name, city, state)
    gnews_task = _query_google_news_rss(session, business_name, city, state)
    wiki_task = _query_wikipedia_api(session, business_name, city)
    api_res, gnews_res, wiki_res = await asyncio.gather(
        api_task, gnews_task, wiki_task, return_exceptions=True
    )

    used_official_api = False
    for res in (api_res, gnews_res, wiki_res):
        if isinstance(res, Exception) or not isinstance(res, dict):
            continue
        if res.get("used_api"):
            used_official_api = True
        out["candidates"].extend(res.get("candidates") or [])
        out["linkedins"].extend(res.get("linkedins") or [])
        out["yelps"].extend(res.get("yelps") or [])
        out["facebooks"].extend(res.get("facebooks") or [])
        out["snippets"].extend(res.get("snippets") or [])

    # Lightweight serialized DuckDuckGo HTML fallback with circuit breaker so batch runs don't hammer challenges
    global _DDG_SEARCH_SEM, _ddg_blocked_until
    import time as _time
    if not used_official_api and _time.monotonic() >= _ddg_blocked_until:
        if _DDG_SEARCH_SEM is None:
            _DDG_SEARCH_SEM = asyncio.Semaphore(1)
        clean_biz = _clean_search_business_name(business_name, city)
        loc_part = f' "{city}"' if city else ""
        ddg_queries = [
            ("search_owner", f'"{clean_biz}"{loc_part} (owner OR founder OR CEO)'),
            ("search_linkedin", f'site:linkedin.com/in "{clean_biz}" (owner OR founder OR CEO)'),
        ]
        async with _DDG_SEARCH_SEM:
            for tag, q in ddg_queries:
                if _time.monotonic() < _ddg_blocked_until:
                    break
                url = f"https://html.duckduckgo.com/html/?q={quote_plus(q)}"
                status, _, html = await _fetch_text(session, url, timeout_s=3.5)
                if status in (0, 202, 403, 429) or not html:
                    _ddg_blocked_until = _time.monotonic() + 300.0
                    break
                low = html.lower()
                if "captcha" in low or "anomaly" in low or "challenge" in low:
                    log.debug(f"DuckDuckGo challenge encountered on {tag}; pausing DDG fallback for 300s")
                    _ddg_blocked_until = _time.monotonic() + 300.0
                    break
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
                                "name": _clean_extracted_name(m.group(1)),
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
                await asyncio.sleep(0.5)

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

def _parse_llm_json_response(raw_content: str) -> dict[str, Any] | None:
    """Safely extract a JSON object from LLM output (handles <think> blocks & markdown fences)."""
    if not raw_content:
        return None
    cleaned = re.sub(r"<think>[\s\S]*?</think>", "", raw_content, flags=re.IGNORECASE).strip()
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s*```$", "", cleaned).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    m = re.search(r"\{[\s\S]*\}", cleaned)
    if m:
        try:
            parsed = json.loads(m.group(0))
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
    return None


async def _llm_extract_owner(
    session: aiohttp.ClientSession,
    business_name: str,
    location: str,
    website: str,
    snippets: list[str],
    known_emails: list[str] | None = None,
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

    context_block = "\n\n".join(snippets)[:12_000]
    email_hint = ", ".join(known_emails[:3]) if known_emails else "none"
    prompt = (
        f"You are extracting the real human owner, founder, co-founder, chef-owner, CEO, or managing partner "
        f"for the business '{business_name}' (location: '{location or 'unknown'}', website: '{website or 'none'}', "
        f"known business email(s): '{email_hint}').\n"
        f"RULES:\n"
        f"1. ONLY use facts explicitly present in the evidence snippets below. NEVER invent or guess a name, email, phone, or handle.\n"
        f"2. NEVER pick a journalist, interviewer, food critic, newsletter columnist, or WordPress web developer/blog author.\n"
        f"3. If a known email (e.g. nicholas@domain.com) matches a real owner/chef in the evidence (e.g. Nick LaRosa), include that email.\n"
        f"4. Return ONLY a single raw JSON object (no markdown fences, no commentary) with keys:\n"
        f'{{ "name": string|null, "role": string|null, "email": string|null, "phone": string|null, '
        f'"instagram": string|null, "linkedin": string|null, "evidence": string|null, "confidence": int (0-100) }}.\n'
        f"5. If no real human owner/founder/decision-maker is identifiable from the evidence, return name: null and confidence: 0.\n\n"
        f"Evidence:\n{context_block}"
    )

    req_headers = {
        "Authorization": f"Bearer {api_key.strip()}",
        "Content-Type": "application/json",
    }
    if use_openrouter:
        req_headers["HTTP-Referer"] = "https://mast.ai"
        req_headers["X-Title"] = "MAST OS"

    body: dict[str, Any] = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.1,
    }
    # Do NOT send response_format to openrouter/free (many free upstream models reject it with 400)
    if not use_openrouter:
        body["response_format"] = {"type": "json_object"}

    for attempt in range(2):
        try:
            timeout = aiohttp.ClientTimeout(total=20.0)
            async with session.post(
                f"{base_url}/chat/completions",
                headers=req_headers,
                json=body,
                timeout=timeout,
            ) as resp:
                if resp.status in (429, 502, 503) and attempt == 0:
                    await asyncio.sleep(1.2)
                    continue
                if resp.status != 200:
                    err_preview = (await resp.text(errors="ignore"))[:180]
                    log.warning(f"LLM owner extraction HTTP {resp.status} ({model}): {err_preview}")
                    return None
                payload = await resp.json()
                content = (
                    payload.get("choices", [{}])[0]
                    .get("message", {})
                    .get("content", "")
                )
                parsed = _parse_llm_json_response(str(content or ""))
                if parsed:
                    return parsed
        except Exception as exc:
            log.warning(f"LLM owner extraction failed (attempt {attempt + 1}): {exc}")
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


_smtp_port25_blocked_until: float = 0.0


def _smtp_probe_sync(mx_host: str, domain: str, candidates: list[str]) -> tuple[str, str]:
    """Synchronously probe SMTP RCPT TO with catch-all detection and port-25 circuit breaker.

    Returns (best_email, status) where status is one of:
      'verified' | 'catch_all' | 'unverified'
    """
    import time as _time

    global _smtp_port25_blocked_until
    if not candidates or not mx_host:
        return "", "missing"
    if _time.monotonic() < _smtp_port25_blocked_until:
        return candidates[0], "unverified"
    try:
        server = smtplib.SMTP(mx_host, 25, timeout=2.0)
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
        # short-circuit subsequent probes for 5 minutes so batches do not stall 2-5s per lead.
        _smtp_port25_blocked_until = _time.monotonic() + 300.0
        return candidates[0], "unverified"


def _name_matches_email_local(first_name: str, last_name: str, email: str) -> bool:
    """Return True if an email local part matches the candidate's first/last name (incl. Nick <-> nicholas)."""
    if not email or "@" not in email:
        return False
    local = re.sub(r"[^a-z]", "", email.split("@", 1)[0].lower())
    if not local or local in _GENERIC_LOCAL_PARTS:
        return False
    f_low = re.sub(r"[^a-z]", "", (first_name or "").lower())
    l_low = re.sub(r"[^a-z]", "", (last_name or "").lower())
    if f_low and len(f_low) >= 3:
        if f_low in local or (len(local) >= 4 and local.startswith(f_low[:4])) or (len(f_low) >= 4 and f_low.startswith(local[:4])):
            return True
    if l_low and len(l_low) >= 3 and l_low in local:
        return True
    return False


async def _resolve_direct_email(
    session: aiohttp.ClientSession,
    explicit_emails: list[str],
    first_name: str,
    last_name: str,
    domain: str,
) -> tuple[str, str]:
    """Choose best explicit personal email, or permute + MX/SMTP verify."""
    cleaned_explicit = [e.strip().lower() for e in explicit_emails if is_valid_email(e)]
    # 1. Explicit email matching owner's first or last name (e.g. Nick LaRosa <-> nicholas@nookkitchen.com)
    if first_name:
        for e in cleaned_explicit:
            if _name_matches_email_local(first_name, last_name, e):
                return e, "verified"

    # 2. If we have an owner name + real business domain, permute + MX/SMTP check BEFORE falling back to unrelated emails
    perms = generate_email_permutations(first_name, last_name, domain)
    if perms:
        mx_hosts = await _lookup_mx_records(session, domain)
        if mx_hosts:
            email, status = await asyncio.to_thread(_smtp_probe_sync, mx_hosts[0], domain, perms)
            if email:
                return email, status

    # 3. Any non-generic explicit personal email on the business domain
    if domain:
        for e in cleaned_explicit:
            if _is_personal_email(e, domain) and e.endswith(f"@{domain.lower()}"):
                return e, "verified"

    # 4. Any explicit free-mail personal address found in bio/RDAP/about
    for e in cleaned_explicit:
        if _is_personal_email(e, domain):
            return e, "unverified"

    return "", "missing"


def _reverse_match_emails_against_texts(
    emails: list[str],
    domain: str,
    texts: list[str],
    business_name: str,
) -> list[dict[str, str]]:
    """Infer or corroborate an owner candidate from personal domain emails matched against scraped text."""
    found: list[dict[str, str]] = []
    if not emails:
        return found

    joined_text = "\n".join(texts or [])
    proper_names = list(dict.fromkeys(re.findall(rf"\b({_NAME_TOKEN}\s+{_NAME_TOKEN})\b", joined_text)))

    for em in emails:
        if not is_valid_email(em) or "@" not in em:
            continue
        local, em_dom = em.lower().split("@", 1)
        if not _is_personal_email(em, domain):
            continue
        if domain and em_dom != domain.lower() and "." not in local:
            continue

        matched_text_name = False
        for pname in proper_names:
            if not _is_plausible_person_name(pname, business_name):
                continue
            fn, ln = _split_name(pname)
            if _name_matches_email_local(fn, ln, em):
                found.append({
                    "name": pname,
                    "role": "Owner / Decision Maker",
                    "email": em,
                    "source": "email_corroborated",
                    "evidence": f"Personal domain email '{em}' corroborated by mention '{pname}'",
                })
                matched_text_name = True
                break

        # Direct first.last@businessdomain.com parsing when business domain owns the mailbox
        if not matched_text_name and domain and em_dom == domain.lower() and re.match(r"^[a-z]{2,15}[._][a-z]{2,18}$", local):
            p1, p2 = re.split(r"[._]", local, maxsplit=1)
            candidate = f"{p1.capitalize()} {p2.capitalize()}"
            if _is_plausible_person_name(candidate, business_name):
                found.append({
                    "name": candidate,
                    "role": "Team / Owner Email",
                    "email": em,
                    "source": "email_corroborated",
                    "evidence": f"Named mailbox on business domain: {em}",
                })

    return found


def _extract_copyright_legal_org(snippets: list[str]) -> str:
    """Pull LLC/Inc entity name from website legal/footer copyright strings for SEC Form D queries."""
    joined = "\n".join(snippets or [])
    m = re.search(
        r"(?:©|copyright)\s*(?:\d{4}(?:\s*[-–]\s*\d{4})?\s+)?([A-Z][A-Za-z0-9&'.,\- ]{3,50}\b(?:LLC|Inc|Corp|LLP|PC|PA|PLLC))",
        joined,
        re.IGNORECASE,
    )
    return m.group(1).strip(" .,") if m else ""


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

    city_hint, state_hint = _extract_city_state(location)

    connector = aiohttp.TCPConnector(limit=16, ssl=False)
    async with aiohttp.ClientSession(connector=connector) as session:
        # Run Website crawl, IG/Bio-link, Multi-source Search, RDAP, Healthcare NPI, Wikidata & Nonprofit 990 in parallel
        web_task = _crawl_website_for_owner(session, website, business_name, known_emails=list(all_emails))
        ig_task = _inspect_ig_and_biolinks(session, ig_handle, ig_bio, external_url, business_name)
        search_task = _run_search_dorks(session, business_name, location)
        rdap_task = _lookup_rdap(session, domain, business_name)
        wiki_ent_task = lookup_wikidata_owner(session, business_name, _is_plausible_person_name)
        nonprofit_task = lookup_propublica_nonprofit(session, business_name, state_hint, _is_plausible_person_name)
        npi_task = (
            lookup_npi_registry(session, business_name, city_hint, state_hint, _is_plausible_person_name)
            if is_healthcare_business(business_name, website)
            else None
        )

        gather_tasks = [web_task, ig_task, search_task, rdap_task, wiki_ent_task, nonprofit_task]
        if npi_task is not None:
            gather_tasks.append(npi_task)

        gathered = await asyncio.gather(*gather_tasks, return_exceptions=True)
        web_res, ig_res, search_res, rdap_res, wiki_ent_res, nonprofit_res = gathered[:6]
        npi_res = gathered[6] if len(gathered) > 6 else None

        yelp_urls: list[str] = []
        fb_urls: list[str] = []
        personal_ig_candidates: list[str] = []

        for label, res in (
            ("website", web_res),
            ("instagram", ig_res),
            ("search", search_res),
            ("rdap", rdap_res),
            ("wikidata", wiki_ent_res),
            ("propublica_990", nonprofit_res),
            ("npi_registry", npi_res),
        ):
            if isinstance(res, Exception) or not isinstance(res, dict):
                continue
            if res.get("candidates") or res.get("snippets") or label in ("website", "search", "rdap", "instagram"):
                sources_used.append(label)
            all_candidates.extend(res.get("candidates") or [])
            all_emails.extend(res.get("emails") or [])
            all_phones.extend(res.get("phones") or [])
            if label == "instagram":
                personal_ig_candidates.extend(res.get("instagrams") or [])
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

        # Port-43 WHOIS + SEC Form D + broad NPI fallback when primary layers still found no person candidate
        if not all_candidates:
            legal_org = _extract_copyright_legal_org(all_snippets)
            extra_tasks: list[tuple[str, Any]] = [
                ("sec_edgar", lookup_sec_form_d(session, business_name, legal_org, city_hint, state_hint, _is_plausible_person_name)),
            ]
            if domain and domain not in _FREE_EMAIL_DOMAINS:
                extra_tasks.append((
                    "rdap",
                    lookup_whois_port43(domain, business_name, _is_plausible_person_name, is_valid_email, _looks_like_privacy_proxy),
                ))
            # Check NPI broadly if website/snippets hint at medical/dental/wellness even when brand name didn't
            snippet_blob = " ".join(all_snippets).lower()
            if npi_res is None and is_healthcare_business(business_name, snippet_blob):
                extra_tasks.append((
                    "npi_registry",
                    lookup_npi_registry(session, business_name, city_hint, state_hint, _is_plausible_person_name),
                ))

            extra_results = await asyncio.gather(*[t[1] for t in extra_tasks], return_exceptions=True)
            for (elabel, _), eres in zip(extra_tasks, extra_results):
                if isinstance(eres, Exception) or not isinstance(eres, dict):
                    continue
                if eres.get("candidates") or eres.get("snippets"):
                    sources_used.append(elabel)
                all_candidates.extend(eres.get("candidates") or [])
                all_emails.extend(eres.get("emails") or [])
                all_phones.extend(eres.get("phones") or [])
                all_snippets.extend(eres.get("snippets") or [])

        # Reverse match discovered personal domain emails against scraped page/news names
        all_candidates.extend(
            _reverse_match_emails_against_texts(all_emails, domain, all_snippets, business_name)
        )

        # If no person candidate yet, check whether snippets mention a parent hospitality/restaurant group
        # (e.g. "LGO Hospitality", "Upward Projects", "Schiller Del Grande Restaurant Group") and look up its founder/CEO
        if not all_candidates and all_snippets:
            joined_snips = "\n".join(all_snippets)
            grp_match = re.search(
                r"\b([A-Z][A-Za-z0-9&']+(?:\s+[A-Z][A-Za-z0-9&']+){0,2}\s+"
                r"(?:Hospitality(?:\s+Group)?|Restaurant\s+Group|Dining\s+Group|Projects))\b",
                joined_snips,
            )
            if grp_match:
                parent_group = grp_match.group(1).strip()
                if parent_group.lower() != business_name.lower():
                    grp_res = await _query_google_news_rss(session, parent_group, city_hint, state_hint)
                    for c in grp_res.get("candidates") or []:
                        c["source"] = "parent_company"
                        c["evidence"] = f"Parent group ({parent_group}): {c.get('evidence', '')}"[:160]
                        all_candidates.append(c)
                    all_snippets.extend(grp_res.get("snippets") or [])

        # LLM synthesis over collected evidence (website + Google News + Wikipedia + parent company + IG)
        llm_res = await _llm_extract_owner(
            session,
            business_name,
            location,
            website,
            all_snippets,
            known_emails=list(dict.fromkeys(all_emails)),
        )
        if llm_res and _is_plausible_person_name(str(llm_res.get("name") or ""), business_name):
            sources_used.append("llm_extractor")
            all_candidates.insert(0, {
                "name": _clean_extracted_name(str(llm_res["name"])),
                "role": str(llm_res.get("role") or "Owner").strip()[:60],
                "email": str(llm_res.get("email") or "").strip(),
                "phone": str(llm_res.get("phone") or "").strip(),
                "instagram": _normalize_handle(str(llm_res.get("instagram") or "")),
                "linkedin": str(llm_res.get("linkedin") or "").strip(),
                "source": "ai_extractor",
                "evidence": str(llm_res.get("evidence") or "Extracted from business pages"),
                "confidence": int(llm_res.get("confidence") or 78),
            })

        # Optional paid API fallback if still no candidate
        if not all_candidates:
            paid = await _paid_api_fallback(session, domain, business_name)
            if paid:
                sources_used.append(paid["source"])
                all_candidates.append(paid)

        # Pick winning candidate (score by source trustworthiness + multi-signal corroboration)
        _SOURCE_WEIGHT = {
            "npi_registry": 93,
            "sec_edgar": 92,
            "schema_jsonld": 91,
            "hunter_api": 90,
            "apollo_api": 90,
            "email_corroborated": 89,
            "yelp_owner": 88,
            "website_about": 88,
            "parent_company": 86,
            "propublica_990": 86,
            "wikidata": 85,
            "ai_extractor": 84,
            "linkedin_search": 84,
            "google_news": 83,
            "wikipedia": 83,
            "google_maps_reply": 80,
            "rdap_whois": 78,
            "instagram_bio": 76,
            "biolink_hub": 74,
            "facebook_page": 70,
            "website_legal": 68,
            "search_registry": 66,
            "website_home": 65,
            "search_owner": 65,
            "meta_author": 58,
            "wp_users": 55,
        }

        deduped: dict[str, dict[str, Any]] = {}
        unique_emails = list(dict.fromkeys(e.strip().lower() for e in all_emails if is_valid_email(e)))
        biz_name_tokens = {
            re.sub(r"[^a-z]", "", w.lower())
            for w in (business_name or "").split()
            if len(re.sub(r"[^a-z]", "", w)) >= 4
        }
        for c in all_candidates:
            cname = _clean_extracted_name(str(c.get("name") or ""))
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
                else:
                    existing["score"] = min(98, existing["score"] + 4)
                if base_score > existing["score"]:
                    existing["score"] = base_score
                    existing["source"] = src
                if c.get("evidence") and c["evidence"] not in existing["evidence"]:
                    existing["evidence"].append(c["evidence"])
                for field in ("email", "phone", "instagram", "linkedin"):
                    if not existing.get(field) and c.get(field):
                        existing[field] = c[field]

        # Boost candidates corroborated by email match or owner surname in business name
        for cand in deduped.values():
            fn, ln = _split_name(cand["name"])
            ln_clean = re.sub(r"[^a-z]", "", ln.lower())
            if ln_clean and ln_clean in biz_name_tokens:
                cand["score"] = min(98, cand["score"] + 8)
            for em in unique_emails:
                if _name_matches_email_local(fn, ln, em):
                    cand["score"] = min(98, cand["score"] + 12)
                    if not cand.get("email"):
                        cand["email"] = em
                    break

        ranked = sorted(deduped.values(), key=lambda x: x["score"], reverse=True)
        winner = ranked[0] if ranked else None

        first_name, last_name = _split_name(winner["name"]) if winner else ("", "")
        if winner and winner.get("email"):
            all_emails.insert(0, winner["email"])

        if winner:
            resolved_email, email_status = await _resolve_direct_email(
                session, all_emails, first_name, last_name, domain
            )
            if email_status == "verified" and _name_matches_email_local(first_name, last_name, resolved_email):
                winner["score"] = min(98, int(winner["score"]) + 6)
        else:
            resolved_email, email_status = "", "missing"

    # Personal phone: ONLY use an owner-attributed phone (never grab random website location footers)
    direct_phone = pick_best_phone([winner["phone"]]) if (winner and winner.get("phone")) else ""

    # Personal Instagram: ONLY from owner-attributed sources (winner or IG bio/biolink), never business footer icon
    personal_ig = ""
    if winner and winner.get("instagram") and winner["instagram"] != ig_handle:
        personal_ig = winner["instagram"]
    else:
        for h in personal_ig_candidates:
            nh = _normalize_handle(h)
            if nh and nh != ig_handle:
                personal_ig = nh
                break

    # Personal LinkedIn
    personal_linkedin = ""
    if winner and winner.get("linkedin"):
        personal_linkedin = winner["linkedin"]
    elif winner:
        for li in all_linkedins:
            if "linkedin.com/in/" in str(li).lower():
                personal_linkedin = str(li).split("?")[0]
                break

    now_iso = datetime.now(timezone.utc).isoformat()
    if not winner:
        not_found_out: dict[str, Any] = {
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
        if payload.get("include_snippets") and all_snippets:
            compact_snips: list[str] = []
            total_chars = 0
            for sn in dict.fromkeys(all_snippets):
                s = str(sn).strip()[:700]
                if not s:
                    continue
                compact_snips.append(s)
                total_chars += len(s)
                if len(compact_snips) >= 8 or total_chars >= 4500:
                    break
            not_found_out["_desktopContext"] = {
                "businessName": business_name,
                "location": location,
                "website": website,
                "knownEmails": unique_emails[:5],
                "snippets": compact_snips,
            }
        return not_found_out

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
