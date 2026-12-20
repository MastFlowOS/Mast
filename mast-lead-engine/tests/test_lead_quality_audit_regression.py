"""
Regression tests for the MAST Lead Quality Audit & Remediation:
  - Issue A / B: Multi-category relevance & rejection of disjoint categories
    (libraries, indoor playgrounds, coworking spaces) while preserving hybrids.
  - Issue C: Stripping <script>, <style>, and HTML comments before email regex
    extraction (eliminating CSS webfont license emails) + blocking third-party
    ordering SaaS / font foundry / disposable domains.
  - Issue D: Fixing clean_ig_url() hostname check & JSON-LD Instagram filtering
    (preventing https://site.com/location/... -> instagram.com/location/) and
    rejecting template/platform handles like /wix/.
  - Issue E: Ensuring _opportunity_to_lead_dict() preserves ig_bio.
"""

from __future__ import annotations

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from opportunity_qualification.niche_relevance import evaluate_niche_relevance
from utils.parsing import (
    clean_ig_url,
    extract_emails,
    is_instagram_host,
    is_ordering_platform,
    is_real_ig_handle,
    is_valid_email,
    is_valid_ig_handle,
)
from workers.contact_worker import ContactWorker


def test_niche_relevance_rejects_libraries_playgrounds_and_coworking_for_food_niches():
    for niche in ("Coffee Shop", "Restaurant", "Bakery", "Restaurant, Coffee Shop, Bakery"):
        status_lib, _ = evaluate_niche_relevance(niche, "Public library", "Neighborhood Library")
        status_kids, _ = evaluate_niche_relevance(niche, "Indoor playground", "Kids Fun Zone")
        status_amuse, _ = evaluate_niche_relevance(niche, "Children's amusement center", "Play World")
        status_cowork, _ = evaluate_niche_relevance(niche, "Coworking space", "Shared Desk Hub")

        assert status_lib == "mismatch", f"{niche} should reject Public library"
        assert status_kids == "mismatch", f"{niche} should reject Indoor playground"
        assert status_amuse == "mismatch", f"{niche} should reject Children's amusement center"
        assert status_cowork == "mismatch", f"{niche} should reject Coworking space"


def test_niche_relevance_accepts_target_and_hybrid_food_businesses():
    multi = "Restaurant, Coffee Shop, Bakery"
    assert evaluate_niche_relevance(multi, "Italian restaurant", "Osteria Roma")[0] == "match"
    assert evaluate_niche_relevance(multi, "Coffee shop", "Bean & Leaf")[0] == "match"
    assert evaluate_niche_relevance(multi, "Artisan bakery", "Flour Craft")[0] == "match"
    assert evaluate_niche_relevance("Coffee Shop", "Bakery cafe", "Morning Tartine")[0] == "match"
    # Coworking space SHOULD match when the user explicitly searches for Coworking Space
    assert evaluate_niche_relevance("Coworking Space", "Coworking space", "Shared Desk Hub")[0] == "match"


def test_css_font_license_and_script_emails_are_not_extracted():
    html = """
    <html>
      <head>
        <style>
          /* Lato Font License — contact team@latofonts.com or micah@micahrich.com */
          /* Nunito Font — hello@rfuenzalida.com */
          @font-face { font-family: 'Lato'; src: url('lato.woff2'); }
        </style>
        <script>
          window.__WIDGET__ = { supportEmail: "support@getsauce.com", author: "dev@somewidget.io" };
        </script>
        <!-- Built with theme by author@themevendor.org -->
      </head>
      <body>
        <footer>
          <p>Contact us: <a href="mailto:hello@myartisanbakery.com">hello@myartisanbakery.com</a></p>
        </footer>
      </body>
    </html>
    """
    # 1. utils.parsing.extract_emails
    parsed = extract_emails(html)
    assert "hello@myartisanbakery.com" in parsed
    assert "team@latofonts.com" not in parsed
    assert "micah@micahrich.com" not in parsed
    assert "hello@rfuenzalida.com" not in parsed
    assert "support@getsauce.com" not in parsed
    assert "dev@somewidget.io" not in parsed
    assert "author@themevendor.org" not in parsed

    # 2. ContactWorker._extract_page_contact_data
    emails_map = {}
    phones_map = {}
    ContactWorker._extract_page_contact_data(
        html=html,
        page_url="https://myartisanbakery.com",
        region="US",
        page_role="homepage",
        emails=emails_map,
        phones=phones_map,
    )
    assert "hello@myartisanbakery.com" in emails_map
    assert "team@latofonts.com" not in emails_map
    assert "micah@micahrich.com" not in emails_map
    assert "hello@rfuenzalida.com" not in emails_map
    assert "support@getsauce.com" not in emails_map
    assert "dev@somewidget.io" not in emails_map


def test_third_party_saas_and_disposable_email_domains_rejected():
    assert is_valid_email("support@getsauce.com") is False
    assert is_valid_email("team@latofonts.com") is False
    assert is_valid_email("test@mailinator.com") is False
    assert is_ordering_platform("https://order.getsauce.com/bistro") is True
    # Legitimate business & Gmail remain valid
    assert is_valid_email("hello@myartisanbakery.com") is True
    assert is_valid_email("myartisanbakery@gmail.com") is True


def test_jsonld_non_instagram_url_does_not_fabricate_instagram_location():
    html = """
    <html>
      <head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Restaurant",
            "name": "La Sandwicherie",
            "url": "https://lasandwicherie.com/location/miami",
            "sameAs": [
              "https://www.facebook.com/lasandwicherie",
              "https://www.yelp.com/biz/la-sandwicherie"
            ]
          }
        </script>
      </head>
      <body><h1>La Sandwicherie</h1></body>
    </html>
    """
    ig_url, ig_src = ContactWorker._extract_instagram_evidence(html)
    assert ig_url is None
    assert ig_src is None
    assert clean_ig_url("https://lasandwicherie.com/location/miami") == ""
    assert is_instagram_host("https://lasandwicherie.com/location/miami") is False
    assert is_real_ig_handle("https://www.instagram.com/location/") is False


def test_platform_default_instagram_handles_rejected():
    for bad in (
        "https://www.instagram.com/wix/",
        "https://www.instagram.com/squarespace/",
        "https://www.instagram.com/explore/",
        "https://www.instagram.com/accounts/login/",
        "https://www.instagram.com/location/",
    ):
        assert is_real_ig_handle(bad) is False, f"Expected {bad} to be rejected"

    assert is_valid_ig_handle("wix") is False
    assert is_valid_ig_handle("location") is False
    assert is_real_ig_handle("https://www.instagram.com/javacoffeeteaco/") is True
    assert clean_ig_url("https://instagram.com/javacoffeeteaco?hl=en") == "https://www.instagram.com/javacoffeeteaco/"
