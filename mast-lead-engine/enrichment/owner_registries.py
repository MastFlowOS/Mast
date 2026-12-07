"""
Authoritative public registry, corporate filing, WHOIS port-43, and CMS JSON
extractors supporting `enrichment.owner_finder` without external API keys.
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any, Callable
from urllib.parse import quote_plus

import aiohttp
from bs4 import BeautifulSoup

_GOV_UA = "MastOS-OwnerResearch/1.0 (+https://mast-flow.com; support@mast-flow.com)"

_HEALTHCARE_HINTS = (
    "dental",
    "dentist",
    "dds",
    "dmd",
    "ortho",
    "endodont",
    "periodont",
    "pediatric",
    "medical",
    "clinic",
    "medspa",
    "med spa",
    "chiropract",
    "chiro",
    "optometr",
    "vision",
    "eye care",
    "eyecare",
    "physical therapy",
    "therapy",
    "therapist",
    "counseling",
    "psych",
    "dermatolog",
    "podiatr",
    "urgent care",
    "health",
    "wellness",
    "cardio",
    "orthopedic",
    "surgery",
    "aesthetics",
)

_NONPROFIT_HINTS = (
    "foundation",
    "charity",
    "nonprofit",
    "non-profit",
    "institute",
    "society",
    "association",
    "museum",
    "center",
    "alliance",
    "council",
    "community",
    "ministry",
    "church",
)

_US_STATES = frozenset({
    "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL", "IN",
    "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV",
    "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN",
    "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "DC",
})

_NON_ORG_ENTITY_SUFFIX_RE = re.compile(
    r"\b(?:llc|l\.l\.c\.|inc\.?|corp\.?|co\.?|pllc|pc|pa|lp|ltd\.?)\b",
    re.IGNORECASE,
)


def _normalize_org_tokens(name: str) -> set[str]:
    cleaned = _NON_ORG_ENTITY_SUFFIX_RE.sub(" ", (name or "").lower())
    return {
        tok
        for tok in re.findall(r"[a-z0-9]{2,}", cleaned)
        if tok not in ("the", "and", "of", "for", "at", "in", "group", "services")
    }


def _org_names_match(target_business: str, registry_org: str) -> bool:
    t_tokens = _normalize_org_tokens(target_business)
    r_tokens = _normalize_org_tokens(registry_org)
    if not t_tokens or not r_tokens:
        return False
    overlap = t_tokens & r_tokens
    if not overlap:
        return False
    return len(overlap) >= max(1, min(len(t_tokens), len(r_tokens))) or (
        len(overlap) / len(t_tokens) >= 0.65
    )


def _title_case_person(raw: str) -> str:
    parts = [p for p in re.sub(r"\s+", " ", (raw or "").strip()).split(" ") if p]
    return " ".join(p.capitalize() if p.isupper() or p.islower() else p for p in parts)


def _norm_state(state: str) -> str:
    s = (state or "").strip().upper()
    return s if s in _US_STATES else ""


def is_healthcare_business(business_name: str, website: str = "") -> bool:
    low = f"{business_name} {website}".lower()
    return any(h in low for h in _HEALTHCARE_HINTS)


async def lookup_npi_registry(
    session: aiohttp.ClientSession,
    business_name: str,
    city: str,
    state: str,
    is_valid_name_fn: Callable[[str, str], bool],
) -> dict[str, Any]:
    """Query US NPPES NPI Registry v2.1 API for healthcare/dental authorized officials."""
    out: dict[str, Any] = {"candidates": [], "phones": [], "snippets": []}
    if not business_name:
        return out

    st = _norm_state(state)
    clean_org = re.sub(r"\s+", " ", re.split(r"\s+[-–|]\s+", business_name)[0]).strip()
    if not clean_org:
        return out

    url = (
        "https://npiregistry.cms.hhs.gov/api/?version=2.1"
        f"&enumeration_type=NPI-2&organization_name={quote_plus(clean_org)}"
        + (f"&state={quote_plus(st)}" if st else "")
        + "&limit=5"
    )
    data = None
    for _attempt in range(2):
        try:
            async with session.get(
                url,
                headers={"User-Agent": _GOV_UA, "Accept": "application/json"},
                timeout=aiohttp.ClientTimeout(total=11.0),
            ) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    break
        except Exception:
            await asyncio.sleep(0.3)
    if not isinstance(data, dict):
        return out

    city_low = (city or "").strip().lower()
    for item in (data.get("results") or [])[:5]:
        basic = item.get("basic") or {}
        org_name = str(basic.get("organization_name") or "").strip()
        if not _org_names_match(clean_org, org_name):
            continue

        # Check city match when multiple locations exist (prefer matching city if available)
        addrs = item.get("addresses") or []
        city_match = True
        if city_low and addrs:
            city_match = any(
                city_low in str(a.get("city") or "").lower()
                for a in addrs
                if isinstance(a, dict)
            )

        fn = _title_case_person(str(basic.get("authorized_official_first_name") or ""))
        ln = _title_case_person(str(basic.get("authorized_official_last_name") or ""))
        title = str(basic.get("authorized_official_title_or_position") or "Owner / Official").strip()
        phone = str(basic.get("authorized_official_telephone_number") or "").strip()
        full = f"{fn} {ln}".strip()
        if not is_valid_name_fn(full, business_name):
            continue

        confidence = 93 if city_match else 86
        out["candidates"].append({
            "name": full,
            "role": title[:60] or "Owner / Official",
            "phone": phone,
            "source": "npi_registry",
            "confidence": confidence,
            "evidence": f"US NPI Registry ({org_name}): {full} — {title}",
        })
        if phone:
            out["phones"].append(phone)
        out["snippets"].append(
            f"[npi_registry] Organization '{org_name}' authorized official: {full} ({title})"
        )
        break

    return out


async def lookup_sec_form_d(
    session: aiohttp.ClientSession,
    business_name: str,
    legal_name: str,
    city: str,
    state: str,
    is_valid_name_fn: Callable[[str, str], bool],
) -> dict[str, Any]:
    """Query free SEC EDGAR EFTS Form D filings for executive officers / directors."""
    out: dict[str, Any] = {"candidates": [], "snippets": []}
    query_name = (legal_name or business_name or "").strip()
    if len(query_name) < 4:
        return out

    st = _norm_state(state)
    city_low = (city or "").strip().lower()
    headers = {"User-Agent": _GOV_UA, "Accept": "application/json"}
    search_url = f"https://efts.sec.gov/LATEST/search-index?q={quote_plus('\"' + query_name + '\"')}&forms=D"

    try:
        async with session.get(search_url, headers=headers, timeout=aiohttp.ClientTimeout(total=6.0)) as resp:
            if resp.status != 200:
                return out
            hits = ((await resp.json()).get("hits") or {}).get("hits") or []
    except Exception:
        return out

    for hit in hits[:3]:
        src = hit.get("_source") or {}
        biz_states = [str(x).upper() for x in (src.get("biz_states") or [])]
        biz_locs = " ".join(str(x).lower() for x in (src.get("biz_locations") or []))
        if st and biz_states and st not in biz_states:
            continue
        if city_low and biz_locs and city_low not in biz_locs and st not in biz_states:
            continue

        ciks = src.get("ciks") or []
        adsh = str(src.get("adsh") or "")
        doc_id = str(hit.get("_id") or "")
        filename = doc_id.split(":", 1)[1] if ":" in doc_id else "primary_doc.xml"
        if not ciks or not adsh or not filename.lower().endswith(".xml"):
            continue

        cik_num = str(int(str(ciks[0])))
        xml_url = f"https://www.sec.gov/Archives/edgar/data/{cik_num}/{adsh.replace('-', '')}/{filename}"
        try:
            async with session.get(xml_url, headers=headers, timeout=aiohttp.ClientTimeout(total=6.0)) as r_xml:
                if r_xml.status != 200:
                    continue
                xml_txt = await r_xml.text(errors="ignore")
        except Exception:
            continue

        soup = BeautifulSoup(xml_txt, "xml")
        entity_name = (soup.find("entityName").get_text(strip=True) if soup.find("entityName") else query_name)
        for person in soup.find_all("relatedPersonInfo")[:4]:
            pn = person.find("relatedPersonName")
            if not pn:
                continue
            fn = _title_case_person(pn.find("firstName").get_text(strip=True) if pn.find("firstName") else "")
            ln = _title_case_person(pn.find("lastName").get_text(strip=True) if pn.find("lastName") else "")
            full = f"{fn} {ln}".strip()
            if not is_valid_name_fn(full, business_name):
                continue
            rels = [r.get_text(strip=True) for r in person.find_all("relationship") if r.get_text(strip=True)]
            role = " / ".join(rels)[:60] if rels else "Executive Officer / Founder"
            out["candidates"].append({
                "name": full,
                "role": role,
                "source": "sec_edgar",
                "confidence": 92,
                "evidence": f"SEC Form D ({entity_name}): {full} ({role})",
            })
            out["snippets"].append(f"[sec_edgar] Form D {entity_name}: {full} ({role})")
        if out["candidates"]:
            break

    return out


async def lookup_propublica_nonprofit(
    session: aiohttp.ClientSession,
    business_name: str,
    state: str,
    is_valid_name_fn: Callable[[str, str], bool],
) -> dict[str, Any]:
    """Query ProPublica Nonprofit Explorer API for 501(c) founders/officers when relevant."""
    out: dict[str, Any] = {"candidates": [], "snippets": []}
    low = (business_name or "").lower()
    if not any(h in low for h in _NONPROFIT_HINTS):
        return out

    st = _norm_state(state)
    q_url = (
        "https://projects.propublica.org/nonprofits/api/v2/search.json"
        f"?q={quote_plus(business_name)}"
        + (f"&state%5Bid%5D={quote_plus(st)}" if st else "")
    )
    try:
        async with session.get(q_url, timeout=aiohttp.ClientTimeout(total=6.0)) as resp:
            if resp.status != 200:
                return out
            orgs = (await resp.json()).get("organizations") or []
    except Exception:
        return out

    for org in orgs[:2]:
        org_name = str(org.get("name") or "")
        ein = org.get("ein")
        if not ein or not _org_names_match(business_name, org_name):
            continue
        try:
            async with session.get(
                f"https://projects.propublica.org/nonprofits/api/v2/organizations/{ein}.json",
                timeout=aiohttp.ClientTimeout(total=6.0),
            ) as r_org:
                if r_org.status != 200:
                    continue
                org_data = await r_org.json()
        except Exception:
            continue
        careof = _title_case_person(str(((org_data.get("organization") or {}).get("careofname")) or "").lstrip("% "))
        if is_valid_name_fn(careof, business_name):
            out["candidates"].append({
                "name": careof,
                "role": "Executive Officer / Trustee",
                "source": "propublica_990",
                "confidence": 86,
                "evidence": f"IRS 990 / ProPublica ({org_name}): c/o {careof}",
            })
            break

    return out


async def lookup_wikidata_owner(
    session: aiohttp.ClientSession,
    business_name: str,
    is_valid_name_fn: Callable[[str, str], bool],
) -> dict[str, Any]:
    """Query Wikidata entity graph for P112 (founder), P169 (CEO), and P127 (owned by)."""
    out: dict[str, Any] = {"candidates": [], "snippets": []}
    if not business_name or len(business_name.strip()) < 4:
        return out

    headers = {"User-Agent": _GOV_UA, "Accept": "application/json"}
    search_url = (
        "https://www.wikidata.org/w/api.php?action=wbsearchentities"
        f"&search={quote_plus(business_name)}&language=en&format=json&limit=3"
    )
    try:
        async with session.get(search_url, headers=headers, timeout=aiohttp.ClientTimeout(total=5.0)) as resp:
            if resp.status != 200:
                return out
            hits = (await resp.json()).get("search") or []
    except Exception:
        return out

    matched_qid = None
    matched_label = ""
    for hit in hits:
        lbl = str(hit.get("label") or "")
        desc = str(hit.get("description") or "").lower()
        if _org_names_match(business_name, lbl) and any(
            k in desc
            for k in ("company", "restaurant", "chain", "business", "firm", "clinic", "hospitality", "brand", "bakery", "coffee", "salon", "agency")
        ):
            matched_qid = hit.get("id")
            matched_label = lbl
            break
    if not matched_qid:
        return out

    ent_url = (
        "https://www.wikidata.org/w/api.php?action=wbgetentities"
        f"&ids={quote_plus(str(matched_qid))}&props=claims&format=json"
    )
    try:
        async with session.get(ent_url, headers=headers, timeout=aiohttp.ClientTimeout(total=5.0)) as r_ent:
            if r_ent.status != 200:
                return out
            claims = (((await r_ent.json()).get("entities") or {}).get(matched_qid) or {}).get("claims") or {}
    except Exception:
        return out

    prop_roles = (("P112", "Founder"), ("P169", "CEO"), ("P127", "Owner"))
    qids_to_resolve: list[tuple[str, str]] = []
    for prop, role in prop_roles:
        for st in (claims.get(prop) or [])[:2]:
            qid = (((st.get("mainsnak") or {}).get("datavalue") or {}).get("value") or {}).get("id")
            if isinstance(qid, str) and qid.startswith("Q"):
                qids_to_resolve.append((qid, role))

    if not qids_to_resolve:
        return out

    ids_param = "|".join(q for q, _ in qids_to_resolve[:5])
    lbl_url = (
        "https://www.wikidata.org/w/api.php?action=wbgetentities"
        f"&ids={quote_plus(ids_param)}&props=labels&languages=en&format=json"
    )
    try:
        async with session.get(lbl_url, headers=headers, timeout=aiohttp.ClientTimeout(total=5.0)) as r_lbl:
            if r_lbl.status != 200:
                return out
            ents = (await r_lbl.json()).get("entities") or {}
    except Exception:
        return out

    for qid, role in qids_to_resolve:
        person_lbl = str((((ents.get(qid) or {}).get("labels") or {}).get("en") or {}).get("value") or "").strip()
        if is_valid_name_fn(person_lbl, business_name):
            out["candidates"].append({
                "name": person_lbl,
                "role": role,
                "source": "wikidata",
                "confidence": 85,
                "evidence": f"Wikidata ({matched_label}): {person_lbl} ({role})",
            })
            out["snippets"].append(f"[wikidata] {matched_label}: {person_lbl} ({role})")

    return out


async def _query_whois_server(host: str, query: str, timeout_s: float = 4.0) -> str:
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, 43), timeout=timeout_s)
        try:
            writer.write((query + "\r\n").encode("utf-8"))
            await asyncio.wait_for(writer.drain(), timeout=timeout_s)
            data = await asyncio.wait_for(reader.read(32_768), timeout=timeout_s)
            return data.decode("utf-8", errors="ignore")
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
    except Exception:
        return ""


async def lookup_whois_port43(
    domain: str,
    business_name: str,
    is_valid_name_fn: Callable[[str, str], bool],
    is_valid_email_fn: Callable[[str], bool],
    is_privacy_proxy_fn: Callable[[str], bool],
) -> dict[str, Any]:
    """Query authoritative port-43 WHOIS as a fallback when RDAP omits registrant details."""
    out: dict[str, Any] = {"candidates": [], "emails": [], "phones": [], "legal_orgs": []}
    if not domain or "." not in domain:
        return out

    tld = domain.rsplit(".", 1)[-1].lower()
    registry_host = "whois.verisign-grs.com" if tld in ("com", "net") else f"whois.nic.{tld}"
    raw = await _query_whois_server(registry_host, f"domain {domain}" if tld in ("com", "net") else domain)
    if not raw:
        return out

    # Follow registrar WHOIS server referral when present (e.g. GoDaddy, Namecheap, Tucows)
    ref_match = re.search(r"Registrar WHOIS Server:\s*([a-zA-Z0-9.\-]+)", raw, re.IGNORECASE)
    if ref_match:
        ref_host = ref_match.group(1).strip()
        if ref_host and ref_host.lower() != registry_host:
            detailed = await _query_whois_server(ref_host, domain)
            if detailed:
                raw = detailed

    reg_name = ""
    reg_org = ""
    for line in raw.splitlines():
        if ":" not in line:
            continue
        k, v = [p.strip() for p in line.split(":", 1)]
        kl = k.lower()
        if not v or is_privacy_proxy_fn(v):
            continue
        if kl in ("registrant name", "admin name") and not reg_name:
            reg_name = v
        elif kl in ("registrant organization", "admin organization") and not reg_org:
            reg_org = v
        elif kl in ("registrant email", "admin email") and is_valid_email_fn(v):
            out["emails"].append(v.lower())
        elif kl in ("registrant phone", "admin phone") and len(v) >= 7:
            out["phones"].append(v)

    if reg_name and is_valid_name_fn(reg_name, business_name):
        out["candidates"].append({
            "name": reg_name,
            "role": "Domain Registrant / Owner",
            "source": "rdap_whois",
            "evidence": f"WHOIS registrant ({domain}): {reg_name}" + (f" / {reg_org}" if reg_org else ""),
        })
    if reg_org and len(reg_org) >= 4:
        out["legal_orgs"].append(reg_org)

    return out


async def fetch_cms_json_pages(
    session: aiohttp.ClientSession,
    orig: str,
    home_html: str,
    fetch_text_fn: Any,
) -> list[tuple[str, str]]:
    """Fetch WordPress REST pages JSON and Squarespace `?format=json` for clean SSR-independent text."""
    extra_pages: list[tuple[str, str]] = []
    low_html = (home_html or "").lower()

    tasks: list[Any] = []
    is_wp = "wp-content" in low_html or "wp-json" in low_html or "wordpress" in low_html
    is_sqsp = "squarespace" in low_html or "static1.squarespace.com" in low_html

    if is_wp or not home_html:
        wp_pages_url = (
            f"{orig}/wp-json/wp/v2/pages?"
            "slug=about,about-us,our-story,team,meet-the-team,leadership,founders,meet-the-owner"
            "&_fields=link,title,content"
        )
        tasks.append(("wp_pages", fetch_text_fn(session, wp_pages_url, timeout_s=7.0, max_bytes=400_000)))
        tasks.append(("wp_all_pages", fetch_text_fn(session, f"{orig}/wp-json/wp/v2/pages?per_page=8&_fields=link,slug,title,content", timeout_s=7.0, max_bytes=450_000)))

    if is_sqsp:
        tasks.append(("sqsp_about", fetch_text_fn(session, f"{orig}/about?format=json", timeout_s=6.0, max_bytes=300_000)))
        tasks.append(("sqsp_home", fetch_text_fn(session, f"{orig}/?format=json", timeout_s=6.0, max_bytes=300_000)))

    if not tasks:
        return extra_pages

    responses = await asyncio.gather(*[t[1] for t in tasks], return_exceptions=True)
    for (kind, _), res in zip(tasks, responses):
        if not isinstance(res, tuple) or res[0] != 200 or not res[2]:
            continue
        raw = res[2]
        try:
            data = json.loads(raw)
        except Exception:
            continue

        if kind in ("wp_pages", "wp_all_pages") and isinstance(data, list):
            for pg in data[:6]:
                if not isinstance(pg, dict):
                    continue
                link = str(pg.get("link") or f"{orig}/about")
                title_html = str(((pg.get("title") or {}).get("rendered")) or "")
                body_html = str(((pg.get("content") or {}).get("rendered")) or "")
                if body_html:
                    extra_pages.append((link, f"<html><body><h1>{title_html}</h1>{body_html}</body></html>"))
        elif kind.startswith("sqsp_") and isinstance(data, dict):
            parts: list[str] = []
            website_obj = data.get("website") or {}
            if website_obj.get("siteDescription"):
                parts.append(str(website_obj["siteDescription"]))
            main_content = data.get("mainContent")
            if isinstance(main_content, str):
                parts.append(main_content)
            for item in (data.get("items") or [])[:6]:
                if isinstance(item, dict):
                    author = (item.get("author") or {}).get("displayName")
                    if author:
                        parts.append(f"<meta name='author' content='{author}'/>")
                    if item.get("body"):
                        parts.append(str(item["body"]))
            if parts:
                extra_pages.append((f"{orig}/about", "<html><body>" + "\n".join(parts) + "</body></html>"))

    return extra_pages
