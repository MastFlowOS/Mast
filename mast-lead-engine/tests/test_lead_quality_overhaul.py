"""
Regression tests for Lead Quality Investigation & Validation Overhaul (Python engine).

Reproduces production issues observed in iteration2_v1_0_59_leads.csv:
- Off-niche categories: Laundry service, Asian household goods store, Wine store, Adult entertainment club
- Email leaks: feels@home.bold, 000@wakefern.com, support@powerfulform.com
- Press/media/agency email deprioritization & page-context annotation
- Business-identity Instagram ranking (prefers matching handle over unrelated template/photographer handle)
- Website address extraction (JSON-LD PostalAddress + visible US street/ZIP)
"""

from __future__ import annotations

from engine.contracts import WebsiteIntel
from opportunity_qualification.niche_relevance import evaluate_niche_relevance
from utils.parsing import (
    detect_email_page_context,
    extract_addresses_from_html,
    is_valid_email,
    pick_best_email,
    rank_ig_candidates_for_business,
)
from workers.contact_worker import ContactWorker


def test_niche_relevance_rejects_csv_off_niche_businesses():
    for cat, name in (
        ("Laundry service", "Laundry Bar"),
        ("Asian household goods store", "Daiso - Japanese Household Goods"),
        ("Discount store", "Discount Depot"),
        ("Wine store", "Highland Park Wine"),
        ("Adult entertainment club", "Plan B Gentlemen's Club"),
        ("French restaurant", "Amélie Upper West Side Bistro & Wine Bar"),
        ("Diner", "The Viand"),
    ):
        status, reason = evaluate_niche_relevance("Coffee Shop", cat, name)
        assert status == "mismatch", f"Expected mismatch for {name} ({cat}), got {status}:{reason}"


def test_niche_relevance_accepts_coffee_shops_and_website_context():
    for cat, name in (
        ("Coffee shop", "Saint Coffee Shop"),
        ("Bakery", "Loba Pastry + Coffee"),
        ("Cafe", "Gnarwhal Coffee Co."),
        ("Coffee roasters", "Irving Farm Coffee Roasters"),
    ):
        status, _ = evaluate_niche_relevance("Coffee Shop", cat, name)
        assert status == "match"

    status, _ = evaluate_niche_relevance(
        "Coffee Shop",
        "Establishment",
        "Corner Goods",
        website_title="Corner Goods — Specialty Coffee & Espresso Bar",
    )
    assert status == "match"


def test_email_validation_rejects_csv_leaks():
    assert is_valid_email("feels@home.bold") is False
    assert is_valid_email("000@wakefern.com") is False
    assert is_valid_email("support@powerfulform.com") is False
    assert is_valid_email("info@saintcoffeeshop.com") is True
    assert is_valid_email("ourmutualcity@gmail.com") is True


def test_pick_best_email_deprioritizes_press_and_accessibility():
    picked = pick_best_email(
        ["press@mycafe.com", "accessibility@mycafe.com", "hello@mycafe.com"],
        preferred_domain="mycafe.com",
    )
    assert picked == "hello@mycafe.com"


def test_detect_email_page_context_flags_press_and_agency():
    press_html = "<div>For press inquiries contact <a href='mailto:mark@altstrategies.com'>mark@altstrategies.com</a></div>"
    assert detect_email_page_context(press_html, "mark@altstrategies.com") == "press_or_media"

    agency_html = "<footer>Website designed by <a href='mailto:info@marketingdiferente.com'>info@marketingdiferente.com</a></footer>"
    assert detect_email_page_context(agency_html, "info@marketingdiferente.com") == "agency_or_developer"

    normal_html = "<footer>Email us: <a href='mailto:hello@saintcoffeeshop.com'>hello@saintcoffeeshop.com</a></footer>"
    assert detect_email_page_context(normal_html, "hello@saintcoffeeshop.com") is None


def test_contact_worker_ranks_business_ig_above_unrelated_handle_and_extracts_addresses():
    html = """
    <html>
      <head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "CafeOrCoffeeShop",
            "name": "Charlotte Cafe",
            "address": {
              "@type": "PostalAddress",
              "streetAddress": "605 2nd Ave",
              "addressLocality": "New York",
              "addressRegion": "NY",
              "postalCode": "10016"
            }
          }
        </script>
      </head>
      <body>
        <p>Photo by <a href="https://www.instagram.com/jordbans/">@jordbans</a></p>
        <p>For press inquiries: <a href="mailto:press@charlottecafe.com">press@charlottecafe.com</a></p>
        <footer>
          <a href="mailto:info@charlottecafe.com">Email us</a>
          <a href="https://www.instagram.com/charlottecafenyc/">Instagram</a>
          <a href="tel:+13473187107">(347) 318-7107</a>
        </footer>
      </body>
    </html>
    """
    web = WebsiteIntel(
        pipeline_id="test-charlotte",
        website_reachable=True,
        https=True,
        final_url="https://www.charlottecafe.com/",
        http_status=200,
        homepage_html=html,
        region_hint="US",
        business_name="Charlotte Cafe",
    )
    intel = ContactWorker(required_channels=("email", "phone", "instagram")).process(web)
    assert intel.instagram_url == "https://www.instagram.com/charlottecafenyc/"
    assert intel.emails is not None and intel.emails[0] == "info@charlottecafe.com"
    assert intel.email_context_roles is not None
    assert dict(intel.email_context_roles).get("press@charlottecafe.com") == "press_or_media"
    assert intel.website_addresses is not None
    assert any("10016" in a for a in intel.website_addresses)


def test_rank_ig_candidates_and_visible_address_extraction():
    ranked = rank_ig_candidates_for_business(
        [
            ("https://www.instagram.com/oceanosofficial/", "anchor_href"),
            ("https://www.instagram.com/manolysbakery/", "footer"),
        ],
        business_name="MANOLY'S BAKERY & CAFE",
        website_url="https://www.manolysbakeryandcafe.com",
    )
    assert ranked[0][0] == "https://www.instagram.com/manolysbakery/"

    addrs = extract_addresses_from_html(
        "<footer>Visit us at 11706 Moorpark St, Studio City, CA 91604 daily!</footer>"
    )
    assert any("11706 Moorpark St" in a and "91604" in a for a in addrs)
