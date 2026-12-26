"""
MAST — Phase 2: Universal Niche Purity Hardening (Python + Cross-Runtime Parity Suite)

Verifies:
  1. All 7 required Coffee Shop rejections + TownHall non-acceptance in Python.
  2. All 10 required legitimate specialty/hybrid Coffee Shop preservations in Python.
  3. Missing website/secondary evidence never invents a mismatch.
  4. Secondary Google Maps categories (`pl[13]`) propagate from `_parse_tbm_map_places`
     -> `RawPlace.categories` -> `_evaluate_xhr_candidate` -> `normalize_candidate_for_ingest`.
  5. Exact 1:1 TypeScript <-> Python parity across all 22 benchmark cases.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
ENGINE_DIR = REPO_ROOT / "mast-lead-engine"
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from desktop_worker import normalize_candidate_for_ingest
from opportunity_qualification.niche_relevance import evaluate_niche_relevance
from scraper.maps_scraper import RawPlace, _evaluate_card_pre_click_filter, _parse_tbm_map_places


PARITY_MATRIX = [
    # --- 7 Required Rejections ---
    {
        "id": "montgomery_street_cafe",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "Montgomery Street Cafe",
        "website_title": "Montgomery Street Cafe",
        "website_description": "Consistently excellent country-style cooking and huge breakfasts are served in this down-home diner, where the folks wearing cowboy hats are actual cowboys.",
        "secondary_categories": [],
        "expected": "mismatch",
    },
    {
        "id": "vickery_cafe",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "Vickery Cafe",
        "website_title": "Vickery Cafe 2421 West 7th Street Ste 109, Fort Worth, TX 76107, USA American,Breakfast Restaurant",
        "website_description": "American,Breakfast Restaurant",
        "secondary_categories": [],
        "expected": "mismatch",
    },
    {
        "id": "trailhead_clearfork",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "The Trailhead at Clearfork",
        "website_title": "Shopping + Dining | Discover Clearfork | Fort Worth",
        "website_description": "Discover Fort Worth",
        "secondary_categories": [],
        "expected": "mismatch",
    },
    {
        "id": "kennedys_kakes",
        "niche": "Coffee Shop",
        "category": "Coffee shop",
        "name": "Kennedy's Kakes",
        "website_title": "Kennedy's Kakes | Custom Designed Cakes | Columbus, OH",
        "website_description": "Kennedy",
        "secondary_categories": [],
        "expected": "mismatch",
    },
    {
        "id": "belles_bread",
        "niche": "Coffee Shop",
        "category": "Coffee shop",
        "name": "Belle's Bread Japanese Bakery and Café",
        "website_title": "Belle's Bread | Japan Marketplace",
        "website_description": "Belle's Bread is a French-inspired Japanese bakery specializing in delicious pastries, cakes, bread, and crepes. Named One of America's Best Japanese Bakeries.",
        "secondary_categories": [],
        "expected": "mismatch",
    },
    {
        "id": "lavash_cafe",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "Lavash Cafe",
        "website_title": "Lavash Cafe",
        "website_description": "",
        "secondary_categories": ["Cafe", "Mediterranean restaurant"],
        "expected": "mismatch",
    },
    {
        "id": "yolk_sundance",
        "niche": "Coffee Shop",
        "category": "Coffee shop",
        "name": "Yolk - Sundance Square",
        "website_title": "Breakfast, Brunch, Lunch & Catering | Yolk.",
        "website_description": "Fresh breakfast, brunch and lunch in Chicago, Dallas-Fort Worth and South Florida. See menus and hours, or order online.",
        "secondary_categories": [],
        "expected": "mismatch",
    },
    # --- TownHall (ambiguous with weak coffee mention, mismatch without) ---
    {
        "id": "townhall_with_weak_coffee",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "TownHall",
        "website_title": "TownHall | Healthy Organic Restaurant | Cleveland & Columbus",
        "website_description": "TownHall is a healthy, organic restaurant in Cleveland and Columbus serving 100% non-GMO, seed-oil-free food, lab-tested coffee and clean cocktails.",
        "secondary_categories": [],
        "expected": "ambiguous",
    },
    {
        "id": "townhall_without_coffee",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "TownHall",
        "website_title": "TownHall | Healthy Organic Restaurant | Cleveland & Columbus",
        "website_description": "TownHall is a healthy, organic restaurant in Cleveland and Columbus serving non-GMO food and clean cocktails.",
        "secondary_categories": [],
        "expected": "mismatch",
    },
    # --- 10 Required Preservations ---
    {
        "id": "crude_craft",
        "niche": "Coffee Shop",
        "category": "Coffee shop",
        "name": "Crude Craft Coffee Bar",
        "website_title": "CRUDE CRAFT COFFEE BAR",
        "website_description": "",
        "secondary_categories": [],
        "expected": "match",
    },
    {
        "id": "roots_coffeehouse",
        "niche": "Coffee Shop",
        "category": "Coffee shop",
        "name": "Roots Coffeehouse",
        "website_title": "Roots Coffeehouse",
        "website_description": "Specialty coffeehouse serving espresso drinks and fresh pastries.",
        "secondary_categories": [],
        "expected": "match",
    },
    {
        "id": "avoca_coffee",
        "niche": "Coffee Shop",
        "category": "Espresso bar",
        "name": "Avoca Coffee Roasters",
        "website_title": "Avoca Coffee Roasters",
        "website_description": "Small-batch craft coffee roasters in Fort Worth.",
        "secondary_categories": [],
        "expected": "match",
    },
    {
        "id": "fox_in_the_snow",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "Fox in the Snow Cafe",
        "website_title": "Fox in the Snow Cafe",
        "website_description": "A neighborhood bakery and coffee shop in Columbus serving hand-poured coffee, espresso drinks, and rustic baked goods.",
        "secondary_categories": ["Cafe", "Bakery"],
        "expected": "match",
    },
    {
        "id": "pax_and_beneficia",
        "niche": "Coffee Shop",
        "category": "Coffee shop",
        "name": "Pax & Beneficia Coffee",
        "website_title": "Pax & Beneficia Coffee",
        "website_description": "Specialty Turkish coffee, pour over, espresso bar, and breakfast bites.",
        "secondary_categories": [],
        "expected": "match",
    },
    {
        "id": "one_line_coffee",
        "niche": "Coffee Shop",
        "category": "Coffee shop",
        "name": "One Line Coffee",
        "website_title": "One Line Coffee | Specialty Coffee Roasters",
        "website_description": "Direct-trade specialty coffee roaster serving espresso and pour-over coffee.",
        "secondary_categories": [],
        "expected": "match",
    },
    {
        "id": "kaida_coffee_bakery",
        "niche": "Coffee Shop",
        "category": "Coffee shop",
        "name": "Kaida Coffee and Bakery",
        "website_title": "Kaida Coffee and Bakery",
        "website_description": "Artisan Japanese bakery and specialty coffee shop serving matcha latte and pour over.",
        "secondary_categories": ["Coffee shop", "Bakery"],
        "expected": "match",
    },
    {
        "id": "ampersand_coffee_cocktails",
        "niche": "Coffee Shop",
        "category": "Coffee shop",
        "name": "Ampersand Coffee & Cocktails",
        "website_title": "Ampersand Coffee & Cocktails | Home Page",
        "website_description": "Explore Ampersand Coffee & Cocktails in Fort Worth for premium coffee, craft cocktails, community events, and nightlife experiences.",
        "secondary_categories": ["Coffee shop", "Cocktail bar"],
        "expected": "match",
    },
    {
        "id": "freedom_a_la_cart",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "Freedom a la Cart Café + Bakery + Catering",
        "website_title": "Freedom a la Cart Café + Bakery + Catering",
        "website_description": "Downtown Columbus cafe serving locally roasted coffee, espresso, fresh bakery items, and catering.",
        "secondary_categories": ["Cafe", "Bakery", "Caterer"],
        "expected": "match",
    },
    {
        "id": "dough_mama",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "Dough Mama Clintonville",
        "website_title": "Dough Mama",
        "website_description": "",
        "secondary_categories": [],
        "expected": "match",
    },
    # --- Missing evidence & non-Coffee universal cases ---
    {
        "id": "missing_website_evidence_safe",
        "niche": "Coffee Shop",
        "category": "Cafe",
        "name": "Neighborhood Corner Cafe",
        "website_title": "",
        "website_description": "",
        "secondary_categories": [],
        "expected": "match",
    },
    {
        "id": "dentist_secondary_supply_reject",
        "niche": "Dentist",
        "category": "Dentist",
        "name": "Metro Dental",
        "website_title": "",
        "website_description": "",
        "secondary_categories": ["Dentist", "Dental supply store"],
        "expected": "mismatch",
    },
    {
        "id": "hair_salon_photo_title_reject",
        "niche": "Hair Salon",
        "category": "Hair salon",
        "name": "Studio Glow",
        "website_title": "Studio Glow | Commercial Photography Studio",
        "website_description": "Portrait and commercial photography.",
        "secondary_categories": [],
        "expected": "mismatch",
    },
]


@pytest.mark.parametrize("case", PARITY_MATRIX, ids=[c["id"] for c in PARITY_MATRIX])
def test_python_niche_purity_matrix(case: dict) -> None:
    status, detail = evaluate_niche_relevance(
        case["niche"],
        case["category"],
        case["name"],
        website_title=case["website_title"],
        website_description=case["website_description"],
        secondary_categories=case["secondary_categories"] or None,
    )
    assert status == case["expected"], (
        f"[{case['id']}] expected {case['expected']}, got {status} ({detail})"
    )


def test_secondary_categories_propagate_from_xhr_to_rawplace_and_desktop_ingest() -> None:
    node = [None] * 210
    node[4] = [None] * 15
    node[4][7] = 4.7
    node[4][8] = 3911
    node[7] = ["http://www.lavashcafe.com/", "lavashcafe.com"]
    node[10] = "0x88388c1896003343:0x78d4ebe00dea438c"
    node[11] = "Lavash Cafe"
    node[13] = ["Cafe", "Mediterranean restaurant", "Middle Eastern restaurant"]
    node[39] = "2985 N High St, Columbus, OH 43202, United States"
    node[78] = "ChIJLavashPlace001"
    node[178] = [["+1 614-263-7777"]]

    payload = ")]}'\n" + json.dumps({"d": ")]}'\n" + json.dumps([None, [[None, node]]])})
    parsed = _parse_tbm_map_places(payload)
    assert len(parsed) == 1
    assert parsed[0]["category"] == "Cafe"
    assert parsed[0]["categories"] == ["Cafe", "Mediterranean restaurant", "Middle Eastern restaurant"]

    # Pre-click filter rejects Lavash Cafe at 0ms using secondary Maps categories
    skip, reason, bucket = _evaluate_card_pre_click_filter(
        {
            "name": parsed[0]["name"],
            "category": parsed[0]["category"],
            "categories": parsed[0]["categories"],
            "rating": 4.7,
            "review_count_observed": 3911,
        },
        niche="Coffee Shop",
    )
    assert skip is True
    assert bucket == "category"
    assert "mediterranean restaurant" in (reason or "").lower()

    # RawPlace.to_dict() and desktop_worker.normalize_candidate_for_ingest() preserve categories
    raw = RawPlace(
        name="Kaida Coffee and Bakery",
        category="Coffee shop",
        categories=["Coffee shop", "Bakery"],
        address="100 Main St, NY",
        rating=4.7,
        reviews=194,
    )
    as_dict = raw.to_dict()
    assert as_dict["categories"] == ["Coffee shop", "Bakery"]

    normalized = normalize_candidate_for_ingest(as_dict, {"city": "New York", "niche": "Coffee Shop"})
    assert normalized["category"] == "Coffee shop"
    assert normalized["categories"] == ["Coffee shop", "Bakery"]

    # Backward compatibility: missing categories field defaults cleanly to []
    legacy = normalize_candidate_for_ingest({"name": "Legacy Cafe", "category": "Cafe"}, {"city": "Austin", "niche": "Coffee Shop"})
    assert legacy["categories"] == []


def test_typescript_and_python_exact_parity_across_all_cases() -> None:
    """Runs the real TypeScript evaluateNicheRelevance() via tsx and asserts
    100% status parity with Python evaluate_niche_relevance() on all 22 cases."""
    script = (
        "import fs from 'node:fs';"
        "import { evaluateNicheRelevance } from './src/lib/nicheRelevance.ts';"
        "const cases = JSON.parse(fs.readFileSync(0, 'utf8'));"
        "const out = cases.map((c) => {"
        "  const r = evaluateNicheRelevance(c.niche, c.category, c.name, {"
        "    websiteTitle: c.website_title,"
        "    websiteDescription: c.website_description,"
        "    secondaryCategories: c.secondary_categories?.length ? c.secondary_categories : undefined,"
        "  });"
        "  return { id: c.id, status: r.status, reason: r.reason };"
        "});"
        "console.log(JSON.stringify(out));"
    )
    proc = subprocess.run(
        ["npx", "tsx", "-e", script],
        input=json.dumps(PARITY_MATRIX),
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=30,
        shell=(sys.platform == "win32"),
    )
    assert proc.returncode == 0, f"tsx parity script failed: {proc.stderr}"
    ts_results = {row["id"]: row for row in json.loads(proc.stdout.strip())}

    for case in PARITY_MATRIX:
        py_status, py_reason = evaluate_niche_relevance(
            case["niche"],
            case["category"],
            case["name"],
            website_title=case["website_title"],
            website_description=case["website_description"],
            secondary_categories=case["secondary_categories"] or None,
        )
        ts_row = ts_results[case["id"]]
        assert ts_row["status"] == py_status, (
            f"TS/Python parity drift on {case['id']}: TS={ts_row['status']} ({ts_row['reason']}) "
            f"vs PY={py_status} ({py_reason})"
        )
