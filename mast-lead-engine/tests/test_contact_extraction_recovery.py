"""Behavioral regression tests for contact extraction recovery, host-block
fast-fail, Instagram handle TLD safety, and Coffee Shop niche exclusions.
"""

from __future__ import annotations

import os
import sys
import urllib.error

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from engine.contracts import WebsiteIntel
from opportunity_qualification.niche_relevance import evaluate_niche_relevance
from utils.parsing import (
    clean_ig_url,
    extract_script_business_emails,
    find_secondary_contact_link,
    is_valid_email,
    is_valid_ig_handle,
)
from workers.contact_worker import ContactWorker


def test_script_business_emails_recovers_shopify_and_squarespace_without_vendor_leaks():
    shopify_html = """
    <html><body>
      <script>
        window.__patrolShopContact = {
          "name": "Partners Coffee",
          "email": "support@partnerscoffee.com",
          "privacyPolicyUrl": "\\/policies\\/privacy-policy"
        };
        const sdk = { author: "dev@some-random-lib.io", sentry: "alerts@sentry.io" };
      </script>
    </body></html>
    """
    assert extract_script_business_emails(shopify_html, "https://www.partnerscoffee.com") == [
        "support@partnerscoffee.com"
    ]

    squarespace_html = r"""
    <html><body>
      <script>
        Static.SQUARESPACE_CONTEXT = {
          "banner": "By email: marketing@beardpapas.com or placeholder usuario@dominio.com"
        };
      </script>
    </body></html>
    """
    assert extract_script_business_emails(squarespace_html, "https://www.beardpapas.com/") == [
        "marketing@beardpapas.com"
    ]


def test_spanish_and_european_placeholder_emails_rejected():
    assert is_valid_email("usuario@dominio.com") is False
    assert is_valid_email("hola@ejemplo.com") is False
    assert is_valid_email("info@beispiel.de") is False
    assert is_valid_email("contact@exemple.fr") is False
    assert is_valid_email("support@partnerscoffee.com") is True
    assert is_valid_email("marketing@beardpapas.com") is True


def test_ig_handle_accepts_regional_and_industry_dot_handles_while_rejecting_domains():
    # Real business handles previously falsely rejected (e.g. Odd One Out Tea)
    assert is_valid_ig_handle("oootea.us") is True
    assert clean_ig_url("https://www.instagram.com/oootea.us/") == "https://www.instagram.com/oootea.us/"
    assert is_valid_ig_handle("bluebottle.nyc") is True
    assert is_valid_ig_handle("maru.coffee") is True
    assert is_valid_ig_handle("dayglow.la") is True
    assert is_valid_ig_handle("pastry.cafe") is True

    # Real domain-as-handle & file-like garbage must still be rejected
    assert is_valid_ig_handle("loopcoffeechicago.com") is False
    assert clean_ig_url("https://www.instagram.com/loopcoffeechicago.com/") == ""
    assert is_valid_ig_handle("embed.js") is False
    assert is_valid_ig_handle("sharer.php") is False
    assert is_valid_ig_handle("pages") is False


def test_find_secondary_contact_link_handles_w_prefixed_domains_and_shopify_pages():
    html = """
    <html><body>
      <a href="https://shop.well-cafe.com/pages/contact-us">Contact Us</a>
      <a href="/pages/wholesale">Wholesale</a>
    </body></html>
    """
    url1, cat1 = find_secondary_contact_link(
        [(html, "https://www.well-cafe.com/")],
        "https://www.well-cafe.com/",
        {"https://www.well-cafe.com/"},
    )
    assert url1 == "https://shop.well-cafe.com/pages/contact-us"
    assert cat1 == "contact"

    url2, cat2 = find_secondary_contact_link(
        [(html, "https://www.well-cafe.com/")],
        "https://www.well-cafe.com/",
        {"https://www.well-cafe.com/", "https://shop.well-cafe.com/pages/contact-us"},
    )
    assert url2 == "https://www.well-cafe.com/pages/wholesale"
    assert cat2 == "wholesale"


def test_contact_worker_exhausts_discovered_links_before_guessing_404_paths():
    fetched: list[str] = []
    pages = {
        "https://shop.coffee/pages/about": "<html><body><p>Our story</p></body></html>",
        "https://shop.coffee/pages/contact-us": "<html><body><form><input name='msg'/></form></body></html>",
        "https://shop.coffee/pages/wholesale": "<html><body><a href='mailto:wholesale@shop.coffee'>Email</a></body></html>",
    }
    homepage = """
    <html><body>
      <a href="/pages/about">About</a>
      <a href="/pages/contact-us">Contact</a>
      <a href="/pages/wholesale">Wholesale</a>
      <a href="https://www.instagram.com/shop.nyc/">IG</a>
    </body></html>
    """

    cw = ContactWorker(required_channels=("email", "instagram"))

    def fake_fetch(url: str, timeout_override=None):
        fetched.append(url)
        if url in pages:
            return pages[url], url, 0.05
        raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)

    cw._fetch = fake_fetch  # type: ignore[method-assign]

    intel = cw.process(
        WebsiteIntel(
            pipeline_id="p-disc",
            final_url="https://shop.coffee/",
            contact_page="https://shop.coffee/pages/about",
            homepage_html=homepage,
            website_reachable=True,
            http_status=200,
        )
    )
    assert intel.emails == ("wholesale@shop.coffee",)
    assert intel.instagram_url == "https://www.instagram.com/shop.nyc/"
    assert "https://shop.coffee/contact" not in fetched
    assert fetched == [
        "https://shop.coffee/pages/about",
        "https://shop.coffee/pages/contact-us",
        "https://shop.coffee/pages/wholesale",
    ]


def test_contact_worker_ordering_subdomain_recovers_parent_brand_root_and_skips_third_party():
    # First-party ordering subdomain -> parent brand root included
    pages = ContactWorker._pages_to_fetch(
        WebsiteIntel(
            pipeline_id="p-ord",
            final_url="https://order.eggtuck.com/?olonwp=abc",
            website_reachable=False,
            http_status=403,
        )
    )
    urls = [u for _, u in pages]
    assert "https://eggtuck.com/" in urls

    # Third-party ordering portal -> NEVER adds toasttab.com as brand root
    portal_pages = ContactWorker._pages_to_fetch(
        WebsiteIntel(
            pipeline_id="p-toast",
            final_url="https://order.toasttab.com/online/some-cafe",
            website_reachable=True,
            http_status=200,
        )
    )
    portal_urls = [u for _, u in portal_pages]
    assert "https://toasttab.com/" not in portal_urls


def test_contact_worker_fast_fails_host_after_repeated_403_blocks():
    fetched: list[str] = []
    cw = ContactWorker(required_channels=("email", "instagram"))

    def fake_fetch(url: str, timeout_override=None):
        fetched.append(url)
        raise urllib.error.HTTPError(url, 403, "Forbidden", {}, None)

    cw._fetch = fake_fetch  # type: ignore[method-assign]

    intel = cw.process(
        WebsiteIntel(
            pipeline_id="p-403-fast",
            final_url="https://blockedcafe.example/north-7th-st",
            website_reachable=False,
            http_status=403,
            homepage_html=None,
        )
    )
    assert intel.early_exit_reason == "host_blocked_fast_fail"
    # Should NOT hammer guessed /contact, /contact-us, /pages/contact after host already blocked
    assert not any("/contact" in u for u in fetched)


def test_python_niche_relevance_rejects_new_coffee_exclusions_and_keeps_coffee_bars():
    for name, cat in [
        ("Silver Light Tavern", "Bar"),
        ("Old Oak", "Tavern"),
        ("Quimby's Bookstore NYC", "Book store"),
        ("Boo's Philly Cheesesteaks", "Sandwich shop"),
        ("Santee Studios", "Photography studio"),
        ("Fluffy McCloud's", "Ice cream shop"),
        ("The Brown Elephant - Andersonville", "Thrift store"),
        ("On the Rocks Gems Jewelry & More", "Rock shop"),
        ("Lassens Natural Foods & Vitamins", "Health food store"),
        # Disjoint-domain businesses with "Cafe" in name must NEVER override their real Maps category
        ("Optometric Cafe", "Optometrist"),
        ("The Laundry Cafe - Evanston", "Laundromat"),
        ("Rosecrans Florist & Café", "Florist"),
        ("Cafe Wha?", "Live music venue"),
        ("Evanston Games & Cafe", "Game store"),
        ("Artem Pop Up Gallery", "Art gallery"),
        ("Gibbs - Morrison Cultural Center", "Cultural center"),
        ("Sketchbook Brewing Co", "Brewery"),
        ("Sarpino's Pizzeria", "Pizza delivery"),
        ("The Cheese Store", "Cheese shop"),
        ("Evanston Farmers' Market", "Farmers' market"),
        ("Conservatory", "Food court"),
    ]:
        status, _ = evaluate_niche_relevance("Coffee Shop", cat, name)
        assert status == "mismatch", f"Expected mismatch for {name} ({cat}), got {status}"

    for name, cat in [
        ("La Cabra", "Espresso bar"),
        ("Dayglow", "Coffee bar"),
        ("Devocion", "Coffee roasters"),
        ("Everybody's Coffee", "كافيه"),
        ("Spoken Cafe", "مقهى"),
    ]:
        status, _ = evaluate_niche_relevance("Coffee Shop", cat, name)
        assert status == "match", f"Expected match for {name} ({cat}), got {status}"

    for name, cat in [
        ("Cha Cha Matcha", "Tea house"),
        ("Bien Cuit", "Bakery"),
    ]:
        status, _ = evaluate_niche_relevance("Coffee Shop", cat, name)
        assert status == "mismatch", f"Expected mismatch for {name} ({cat}), got {status}"


def test_unicode_escaped_script_email_decoded_and_raw_u003c_rejected():
    from utils.parsing import is_valid_phone

    html = r"""
    <html><body>
      <script>
        window.__cfg = {"note": "Email us at \u003cfundraising@jenis.com\u003e today"};
      </script>
    </body></html>
    """
    assert extract_script_business_emails(html, "https://jenis.com/") == ["fundraising@jenis.com"]
    assert is_valid_email("u003cfundraising@jenis.com") is False
    assert is_valid_email("fundraising@jenis.com") is True

    # Sequential placeholder phone observed on Fluffy McCloud's
    assert is_valid_phone("+1 (234) 567-8925") is False
    assert is_valid_phone("+1 (312) 783-8373") is True
