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
        ("Cafe", "Gnarwhal Coffee Co."),
        ("Coffee roasters", "Irving Farm Coffee Roasters"),
        ("Coffee stand", "Street Corner Brew"),
        ("Espresso bar", "La Cabra"),
    ):
        status, _ = evaluate_niche_relevance("Coffee Shop", cat, name)
        assert status == "match"

    # Strict purity: non-coffee food/event/retail categories are rejected even with Cafe in name
    for cat, name in (
        ("Bakery", "Loba Pastry + Coffee"),
        ("Breakfast restaurant", "Big Bad Breakfast"),
        ("Botanical garden", "Greater Des Moines Botanical Garden"),
        ("Distillery", "Rock Town Distillery"),
        ("Dinner theater", "Watson's Mystery Cafe"),
        ("Natural goods store", "Gateway Market - Specialty Grocery with Café"),
        ("Caterer", "Two Sisters Uptown"),
        ("Bagel shop", "Blue Sky Bagels"),
        ("Donut shop", "Mojo Donuts"),
        ("Bubble tea store", "Boba Lab"),
        ("Tea house", "Cha Cha Matcha"),
    ):
        status, reason = evaluate_niche_relevance("Coffee Shop", cat, name)
        assert status == "mismatch", f"Expected mismatch for {name} ({cat}), got {status}:{reason}"

    status, _ = evaluate_niche_relevance(
        "Coffee Shop",
        "Establishment",
        "Corner Goods",
        website_title="Corner Goods — Specialty Coffee & Espresso Bar",
    )
    assert status == "match"


def test_universal_niche_purity_and_pre_click_pruning():
    # Pure Dentist allowlist & anti-matches
    for cat in ("Dentist", "Cosmetic dentist", "Pediatric dentist", "Dental clinic", "Orthodontist", "Endodontist"):
        assert evaluate_niche_relevance("Dentist", cat, "Smile Clinic")[0] == "match"
    for cat in ("Dental laboratory", "Dental supply store", "Dental school", "Optometrist", "Medical clinic", "Teeth whitening service"):
        assert evaluate_niche_relevance("Dentist", cat, "Dental Lab")[0] == "mismatch"

    # Pure Hair Salon / Nail Salon / Chiropractic / Plumbing / Bar & Lounge
    assert evaluate_niche_relevance("Hair Salon", "Hair salon", "Studio")[0] == "match"
    assert evaluate_niche_relevance("Hair Salon", "Nail salon", "Studio")[0] == "mismatch"
    assert evaluate_niche_relevance("Hair Salon", "Laser hair removal service", "Studio")[0] == "mismatch"
    assert evaluate_niche_relevance("Chiropractic Clinic", "Chiropractor", "Spine")[0] == "match"
    assert evaluate_niche_relevance("Chiropractic Clinic", "Physical therapist", "PT")[0] == "mismatch"
    assert evaluate_niche_relevance("Bar & Lounge", "Cocktail bar", "Speakeasy")[0] == "match"
    assert evaluate_niche_relevance("Bar & Lounge", "Espresso bar", "Cafe")[0] == "mismatch"
    assert evaluate_niche_relevance("Plumbing", "Plumber", "Pipe Pro")[0] == "match"
    assert evaluate_niche_relevance("Plumbing", "Plumbing supply store", "Supply")[0] == "mismatch"

    # Typo TLD .comv rejected
    assert is_valid_email("info@goodearthcoffee.comv") is False
    assert is_valid_email("info@goodearthcoffee.com") is True

    # Pre-click pruning in MapsScraper skips off-niche & explicit "No reviews" cards at 0ms
    from scraper.maps_scraper import _evaluate_card_pre_click_filter

    skip_cat, reason_cat, bucket_cat = _evaluate_card_pre_click_filter(
        {"name": "Watson's Mystery Cafe", "category": "Dinner theater", "rating": 4.8, "review_count_observed": 200},
        niche="Coffee Shop",
    )
    assert skip_cat is True and bucket_cat == "category"

    skip_zero, reason_zero, bucket_zero = _evaluate_card_pre_click_filter(
        {"name": "Brand New Coffee", "category": "Coffee shop", "rating": None, "review_count_observed": None, "confirmed_zero_reviews": True},
        niche="Coffee Shop",
        min_reviews=20,
    )
    assert skip_zero is True and bucket_zero == "reviews"

    # Unknown review count (not confirmed zero) must NOT be skipped pre-click
    skip_unk, _, _ = _evaluate_card_pre_click_filter(
        {"name": "Good Coffee", "category": "Coffee shop", "rating": 4.7, "review_count_observed": None, "confirmed_zero_reviews": False},
        niche="Coffee Shop",
        min_reviews=20,
    )
    assert skip_unk is False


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


def test_address_extraction_does_not_glue_adjacent_phone_digits_or_year():
    html = (
        '<footer>'
        '<a href="tel:6468597048">(646) 859-7048</a>'
        '<span>2791 W 5th St, Brooklyn, NY 11224</span>'
        '<p>© 1995 Dentist Lincoln Park</p>'
        '<div>1170 W Armitage Ave, Chicago, IL 60614</div>'
        '</footer>'
    )
    addrs = extract_addresses_from_html(html)
    assert "2791 W 5th St, Brooklyn, NY 11224" in addrs
    assert "1170 W Armitage Ave, Chicago, IL 60614" in addrs
    assert all(not a.startswith("7048 ") for a in addrs), f"Phone tail bled into address: {addrs}"
    assert all(not a.startswith("1995 ") for a in addrs), f"Year bled into address: {addrs}"


def test_website_worker_does_not_false_match_magento_on_image_and_detects_dental_booking():
    from workers.website_worker import WebsiteWorker

    html_plain = '<html><body><img class="hero-image" src="/images/office.jpg" alt="Dental image"></body></html>'
    stack_plain = WebsiteWorker._extract_tech_stack(html_plain)
    assert "magento" not in (stack_plain.get("raw") or {}), f"Bogus magento match on 'image': {stack_plain}"
    assert stack_plain.get("ecom") != "magento"

    html_dental = (
        '<html><body>'
        '<a href="https://app.nexhealth.com/appt/demo">Book Online</a>'
        '<a href="https://book.modento.io/c/123/-booknow">Modento</a>'
        '<a href="https://schedule.jarvisanalytics.com/frame?eoid=1">Jarvis</a>'
        '</body></html>'
    )
    stack_dental = WebsiteWorker._extract_tech_stack(html_dental)
    assert stack_dental.get("booking") is not None, f"Expected dental booking detected: {stack_dental}"
    raw = stack_dental.get("raw") or {}
    assert raw.get("nexhealth") is True
    assert raw.get("modento") is True
    assert raw.get("jarvisanalytics") is True
