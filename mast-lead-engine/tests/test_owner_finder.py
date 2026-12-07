"""Unit tests for mast-lead-engine/enrichment/owner_finder.py."""

from __future__ import annotations

import json
from unittest.mock import AsyncMock, patch

import pytest
from bs4 import BeautifulSoup

from enrichment.owner_finder import (
    _business_matches_text,
    _extract_candidates_from_text,
    _extract_city_state,
    _extract_jsonld_people,
    _extract_team_cards_from_soup,
    _extract_wp_users,
    _is_personal_email,
    _is_plausible_person_name,
    _looks_like_privacy_proxy,
    _parse_llm_json_response,
    find_business_owner,
    generate_email_permutations,
)


def test_person_name_validation_rejects_business_terms():
    assert _is_plausible_person_name("Sarah Jenkins", "Bloom Bakery") is True
    assert _is_plausible_person_name("Bloom Bakery", "Bloom Bakery") is False
    assert _is_plausible_person_name("Acme Studio LLC", "Acme") is False
    assert _is_plausible_person_name("Contact Us", "Acme") is False
    assert _is_plausible_person_name("Admin", "Acme") is False


def test_extract_jsonld_people():
    html = """
    <html><head>
      <script type="application/ld+json">
        {"@context": "https://schema.org", "@type": "LocalBusiness",
         "name": "Bloom Bakery",
         "founder": {"@type": "Person", "name": "Marcus Chen", "jobTitle": "Founder", "email": "mailto:marcus@bloombakery.com"}}
      </script>
    </head><body></body></html>
    """
    soup = BeautifulSoup(html, "lxml")
    people = _extract_jsonld_people(soup, "Bloom Bakery")
    assert len(people) == 1
    assert people[0]["name"] == "Marcus Chen"
    assert people[0]["email"] == "marcus@bloombakery.com"
    assert people[0]["source"] == "schema_jsonld"


def test_extract_wp_users_filters_generic():
    raw = json.dumps([
        {"id": 1, "name": "admin"},
        {"id": 2, "name": "Elena Vance"},
    ])
    users = _extract_wp_users(raw, "Vance Dental")
    assert len(users) == 1
    assert users[0]["name"] == "Elena Vance"
    assert users[0]["source"] == "wp_users"


def test_extract_candidates_from_text_patterns():
    text = "Our shop was founded by Clara Oswald in 2024. © 2025 Clara Oswald."
    cands = _extract_candidates_from_text(text, "website_about", "Clara's Florist")
    names = [c["name"] for c in cands]
    assert "Clara Oswald" in names


def test_privacy_proxy_filter():
    assert _looks_like_privacy_proxy("REDACTED FOR PRIVACY") is True
    assert _looks_like_privacy_proxy("Domains By Proxy, LLC") is True
    assert _looks_like_privacy_proxy("David Morales") is False


def test_generate_email_permutations():
    perms = generate_email_permutations("Sarah", "Jenkins", "bloombakery.com")
    assert perms[0] == "sarah@bloombakery.com"
    assert "sarah.jenkins@bloombakery.com" in perms
    assert "s.jenkins@bloombakery.com" in perms
    assert generate_email_permutations("Sarah", "Jenkins", "gmail.com") == []


@pytest.mark.asyncio
async def test_find_business_owner_end_to_end_mocked():
    about_html = """
    <html><head><title>About - Oak &amp; Pine</title></head>
    <body>
      <h1>About Us</h1>
      <p>Oak &amp; Pine Coffee was founded by Daniel Brooks in Austin.</p>
      <a href="mailto:daniel@oakandpine.com">Email Daniel</a>
      <a href="https://linkedin.com/in/danielbrooks-coffee">LinkedIn</a>
    </body></html>
    """

    async def fake_fetch(session, url, **kwargs):
        if "oakandpine.com" in url and "/wp-json" not in url:
            return 200, "https://oakandpine.com/about", about_html
        return 404, url, ""

    with patch("enrichment.owner_finder._fetch_text", side_effect=fake_fetch):
        res = await find_business_owner({
            "business_name": "Oak & Pine Coffee",
            "website": "https://oakandpine.com",
            "location": "Austin, TX",
            "instagram": "@oakandpine",
            "ig_bio": "Specialty coffee in Austin. Owner @daniel_b_atx",
        })

    assert res["status"] == "found"
    assert res["name"] == "Daniel Brooks"
    assert res["firstName"] == "Daniel"
    assert res["lastName"] == "Brooks"
    assert res["email"] == "daniel@oakandpine.com"
    assert res["emailStatus"] == "verified"
    assert res["instagram"] == "daniel_b_atx"
    assert res["linkedin"] == "https://www.linkedin.com/in/danielbrooks-coffee/"
    assert res["confidence"] >= 70


def test_extract_city_state_from_full_street_address():
    assert _extract_city_state("4231 E Indian School Rd, Phoenix, AZ 85018") == ("Phoenix", "AZ")
    assert _extract_city_state("2704 Polk St A, Houston, TX 77003") == ("Houston", "TX")
    assert _extract_city_state("Austin, TX") == ("Austin", "TX")
    assert _extract_city_state("433 Amsterdam Ave, New York, NY 10024") == ("New York", "NY")


def test_extract_candidates_hospitality_and_rejects_places():
    cands = _extract_candidates_from_text(
        "Since 2014, restaurateurs Jeffery and Michael Mastro built Steak 44. "
        "Named after Chef Troy Guard's daughter. "
        "Meet Frank Vairo of Nook Kitchen. "
        "Q&A with Bob Lynn of LGO Hospitality. "
        "Chambers Creek opens a new resort.",
        "website_about",
        "Steak 44",
    )
    names = {c["name"] for c in cands}
    assert "Jeffery Mastro" in names
    assert "Michael Mastro" in names
    assert "Troy Guard" in names
    assert "Frank Vairo" in names
    assert "Bob Lynn" in names
    assert "Chambers Creek" not in names


def test_extract_candidates_blocks_hyphenated_adjectives_and_agency_copyrights():
    cands = _extract_candidates_from_text(
        "Sungold Is the Newest Chef-Driven Williamsburg Hotel Restaurant. "
        "© 2026 Noble Cuts. Founders, chefs and brothers, Giacomo and Gennaro Alaio opened Patrizia's. "
        "CEO, Sheila Duke Honored for hospitality.",
        "google_news",
        "Sungold",
    )
    names = {c["name"] for c in cands}
    roles = {c["name"]: c["role"] for c in cands}
    assert "Driven Williamsburg" not in names
    assert "Noble Cuts" not in names
    assert "Giacomo Alaio" in names
    assert "Gennaro Alaio" in names
    assert roles.get("Sheila Duke") == "CEO"
    assert _is_plausible_person_name("Owners Facebook", "Patrizia's") is False
    assert _is_plausible_person_name("John Doe Sed", "Meraki") is False
    assert _is_plausible_person_name("Feather Alum", "Birds of a Feather") is False
    footer_cands = _extract_candidates_from_text(
        "Created by Diego Cristi. Birds of a Feather Alum Opening Soon.",
        "website_home",
        "The Grand Feast",
    )
    assert footer_cands == []


def test_extract_wp_users_rejects_uncorroborated_blog_authors():
    steak_users = json.dumps([
        {"id": 1, "name": "Babs Stucker", "description": ""},
        {"id": 2, "name": "Camille Roubik", "description": ""},
        {"id": 3, "name": "Ryan Dobbs", "description": ""},
        {"id": 4, "name": "Simran Talreja", "description": ""},
    ])
    assert _extract_wp_users(steak_users, "Steak 44") == []

    chelsea_users = json.dumps([
        {"id": 2, "name": "chel0856", "description": ""},
        {"id": 8, "name": "Nate Russell", "description": ""},
    ])
    assert _extract_wp_users(chelsea_users, "Chelsea's Kitchen", known_emails=["chelseasgroup@lgohospitality.com"]) == []


def test_generic_hospitality_emails_not_treated_as_personal():
    assert _is_personal_email("events@pigandkhao.com", "pigandkhao.com") is False
    assert _is_personal_email("guestservices@steak44.com", "steak44.com") is False
    assert _is_personal_email("arcadia@postino.com", "postino.com") is False
    assert _is_personal_email("chelseasgroup@lgohospitality.com", "lgohospitality.com") is False
    assert _is_personal_email("nicholas@nookkitchen.com", "nookkitchen.com") is True


def test_parse_llm_json_response_handles_think_and_fences():
    raw = '<think>Let me check the snippet.</think>\n```json\n{"name": "Leah Cohen", "role": "Chef-Owner", "confidence": 92}\n```'
    parsed = _parse_llm_json_response(raw)
    assert parsed is not None
    assert parsed["name"] == "Leah Cohen"
    assert parsed["confidence"] == 92


def test_extract_team_cards_and_joined_roles():
    html = """
    <section>
      <div class="team-card">
        <h3>Sarah Jenkins</h3>
        <p>Founder &amp; CEO</p>
      </div>
      <div class="team-card">
        <h4>Practice Owner</h4>
        <span>Dr. Elena Vance, DDS</span>
      </div>
    </section>
    """
    soup = BeautifulSoup(html, "lxml")
    cands = _extract_team_cards_from_soup(soup, "website_about", "Vance Dental")
    names = {c["name"]: c["role"] for c in cands}
    assert "Sarah Jenkins" in names
    assert "Elena Vance" in names

    prose = (
        "Glow Studio is owned and operated by Priya Nair. "
        "Opened in 2019 by Chef Marco Rossi. "
        "Brainchild of Dana Brooks. "
        "Behind the Wall: Meet Brad and Sarah Casebier of Radiant Plumbing. "
        "President & Chief Executive Officer Lee Newman leads GSD&M."
    )
    prose_names = {c["name"] for c in _extract_candidates_from_text(prose, "website_about", "Radiant Plumbing")}
    assert {"Priya Nair", "Marco Rossi", "Dana Brooks", "Brad Casebier", "Sarah Casebier", "Lee Newman"}.issubset(prose_names)
    assert "Chief Executive Officer" not in prose_names
    assert _is_plausible_person_name("Chief Executive Officer", "GSD&M") is False
    assert _is_plausible_person_name("Meet Frank", "Nook Kitchen") is False
    ht_names = {c["name"] for c in _extract_candidates_from_text("Houndstooth's Sean Henry opened another cafe.", "website_about", "Houndstooth Coffee")}
    assert "Sean Henry" in ht_names
    assert _business_matches_text("Postino WineCafe", "Meet the founders of Postino in Phoenix") is True


@pytest.mark.asyncio
async def test_include_snippets_returned_for_desktop_ai_synthesis_when_not_found():
    with (
        patch("enrichment.owner_finder._crawl_website_for_owner", new=AsyncMock(return_value={
            "candidates": [], "emails": ["team@acme.com"], "phones": [], "linkedins": [],
            "instagrams": [], "facebooks": [], "yelps": [],
            "snippets": ["[website_about https://acme.com/about] After ten years in Austin, Jordan Hale launched Acme."],
        })),
        patch("enrichment.owner_finder._inspect_ig_and_biolinks", new=AsyncMock(return_value={"candidates": [], "instagrams": [], "emails": [], "phones": [], "linkedins": [], "snippets": []})),
        patch("enrichment.owner_finder._run_search_dorks", new=AsyncMock(return_value={"candidates": [], "linkedins": [], "yelps": [], "facebooks": [], "snippets": []})),
        patch("enrichment.owner_finder._lookup_rdap", new=AsyncMock(return_value={"candidates": [], "emails": [], "phones": [], "snippets": []})),
        patch("enrichment.owner_finder._llm_extract_owner", new=AsyncMock(return_value=None)),
        patch("enrichment.owner_finder._paid_api_fallback", new=AsyncMock(return_value=None)),
        patch("enrichment.owner_finder._resolve_direct_email", new=AsyncMock(return_value=("", "missing"))),
    ):
        result = await find_business_owner({
            "business_name": "Acme",
            "website": "https://acme.com",
            "location": "Austin, TX",
            "include_snippets": True,
        })
    assert result["status"] == "not_found"
    ctx = result.get("_desktopContext")
    assert ctx is not None
    assert ctx["businessName"] == "Acme"
    assert len(ctx["snippets"]) == 1
