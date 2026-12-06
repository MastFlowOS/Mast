"""Unit tests for mast-lead-engine/enrichment/owner_finder.py."""

from __future__ import annotations

import json
from unittest.mock import AsyncMock, patch

import pytest
from bs4 import BeautifulSoup

from enrichment.owner_finder import (
    _extract_candidates_from_text,
    _extract_jsonld_people,
    _extract_wp_users,
    _is_plausible_person_name,
    _looks_like_privacy_proxy,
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
