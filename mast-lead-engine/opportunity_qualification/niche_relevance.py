"""
opportunity_qualification/niche_relevance.py
============================================

MAST Engine V2 — Deterministic Niche & Category Relevance Evaluator.

Responsibility
--------------
Evaluates whether a candidate business matches the requested niche,
distinguishing between:
1. CLEAR MATCH      -> "match" (PASS)
2. CLEAR MISMATCH   -> "mismatch" (REJECT)
3. AMBIGUOUS/UNKNOWN -> "ambiguous" (KEEP)

Design Rules:
- Deterministic normalized matching (lowercase, trim whitespace, normalize separators).
- Uses allowed category families for known product niches.
- Conservative matching: ambiguous/missing categories or niches NEVER cause a rejection.
- Clear mismatch requires an observed category belonging to a known disjoint domain
  without any compensating niche signals in the business name.
- No external APIs, no LLMs, zero non-deterministic heuristics.
"""

from __future__ import annotations

import re
from typing import Dict, FrozenSet, Literal, Optional, Set, Tuple

NicheRelevanceResult = Literal["match", "mismatch", "ambiguous"]

# Separator and punctuation cleaner regex
_CLEAN_RE = re.compile(r"[_\-/,+&().'\"|\\]+")
_SPACE_RE = re.compile(r"\s+")


def normalize_category_string(text: Optional[str]) -> str:
    """
    Normalizes a category or niche string into a clean lowercase space-separated string.
    Handles OSM tag syntax like 'amenity=cafe' by converting '=' to space.
    """
    if not text:
        return ""
    # Convert '=' to space (e.g. amenity=cafe -> amenity cafe)
    cleaned = text.replace("=", " ")
    cleaned = _CLEAN_RE.sub(" ", cleaned)
    cleaned = _SPACE_RE.sub(" ", cleaned).strip().lower()
    return cleaned


# ---------------------------------------------------------------------------
# Allowed category families for standard MAST niches.
# Each entry contains normalized keywords/tokens that confirm a match.
# ---------------------------------------------------------------------------
NICHE_ALLOWED_FAMILIES: Dict[str, FrozenSet[str]] = {
    "coffee_shop": frozenset({
        "coffee", "cafe", "café", "espresso", "roaster", "roasters", "roastery",
        "coffee roaster", "coffee roasters", "coffee shop", "coffee store",
        "coffee stand", "bakery cafe", "tea", "tea room", "tea house",
        "tea coffee", "donut", "doughnut", "bagel", "pastry",
        "breakfast", "internet cafe", "amenity cafe", "bubble tea",
        "كافيه", "مقهى", "cafeteria", "cafetería", "kaffeehaus", "kaffee", "kahve", "caffetteria",
    }),
    "bakery": frozenset({
        "bakery", "pastry", "bakehouse", "patisserie", "cake", "cupcake",
        "donut", "doughnut", "bread", "shop bakery", "bakery cafe",
        "dessert", "pie", "cookie", "confectionery",
    }),
    "restaurant": frozenset({
        "restaurant", "diner", "eatery", "bistro", "grill", "brasserie",
        "pizzeria", "steakhouse", "seafood", "taco", "burger", "noodle",
        "sushi", "ramen", "amenity restaurant", "food", "gastropub", "buffet",
        "cafe", "café", "bar & grill",
    }),
    "bar_lounge": frozenset({
        "bar", "pub", "lounge", "cocktail", "tavern", "brewery", "taproom",
        "speakeasy", "wine bar", "beer bar", "amenity bar", "amenity pub",
        "nightclub", "gastropub",
    }),
    "dental": frozenset({
        "dentist", "dental", "orthodontist", "periodontist", "endodontist",
        "oral surgeon", "teeth", "amenity dentist", "dental clinic", "dental office",
    }),
    "pharmacy": frozenset({
        "pharmacy", "chemist", "drugstore", "apothecary", "amenity pharmacy", "dispensary",
    }),
    "medical_clinic": frozenset({
        "medical", "clinic", "doctor", "physician", "health", "hospital",
        "pediatric", "urgent care", "amenity doctors", "amenity clinic", "healthcare",
    }),
    "chiropractic": frozenset({
        "chiropractor", "chiropractic", "spine", "physical therapy", "physiotherapy",
    }),
    "optometry": frozenset({
        "optometrist", "optometry", "eye care", "ophthalmologist", "optical", "eyewear",
    }),
    "veterinary": frozenset({
        "veterinarian", "veterinary", "animal hospital", "vet", "pet clinic",
        "amenity veterinary", "pet care",
    }),
    "hair_salon": frozenset({
        "hair salon", "hairdresser", "barbershop", "barber", "hair", "beauty salon",
        "hair stylist", "shop hairdresser", "salon", "hair care",
    }),
    "nail_salon": frozenset({
        "nail salon", "nails", "manicure", "pedicure", "beauty salon", "nail spa",
    }),
    "spa_wellness": frozenset({
        "spa", "day spa", "massage", "wellness", "massage therapist", "sauna",
        "facial", "beauty salon",
    }),
    "tattoo_studio": frozenset({
        "tattoo", "tattoo shop", "tattoo artist", "body piercing", "piercing",
    }),
    "fitness": frozenset({
        "gym", "fitness", "health club", "crossfit", "yoga", "pilates",
        "martial arts", "personal trainer", "boxing", "leisure fitness centre",
        "sports club", "training", "athletic club",
    }),
    "plumbing": frozenset({
        "plumber", "plumbing", "drain", "sewer", "trade plumber", "plumbing contractor",
        "shop trade", "leak", "pipe",
    }),
    "electrician": frozenset({
        "electrician", "electrical", "electrical contractor", "trade electrician",
    }),
    "hvac": frozenset({
        "hvac", "air conditioning", "heating", "cooling", "furnace", "trade hvac",
    }),
    "auto_repair": frozenset({
        "auto repair", "car repair", "mechanic", "auto service", "brake",
        "oil change", "transmission", "tire shop", "auto body", "car service",
        "amenity car repair", "shop car repair", "automotive",
    }),
    "landscaping": frozenset({
        "landscaping", "lawn care", "gardener", "tree service", "landscape",
    }),
    "cleaning_service": frozenset({
        "cleaning", "house cleaning", "janitorial", "maid service", "carpet cleaning",
    }),
    "construction": frozenset({
        "construction", "general contractor", "builder", "remodeling", "roofing", "carpenter",
    }),
    "law_firm": frozenset({
        "lawyer", "attorney", "law firm", "legal services", "office lawyer", "legal",
    }),
    "accounting": frozenset({
        "accountant", "accounting", "cpa", "tax preparation", "bookkeeping", "office accountant",
    }),
    "real_estate": frozenset({
        "real estate", "realtor", "real estate agency", "property management", "office estate agent",
    }),
    "florist": frozenset({
        "florist", "flower shop", "flowers", "shop florist", "floral",
    }),
    "bookshop": frozenset({
        "bookstore", "book shop", "books", "shop books",
    }),
    "photography": frozenset({
        "photographer", "photography", "photo studio", "portrait",
    }),
    "coworking_space": frozenset({
        "coworking", "coworking space", "shared workspace", "executive suite",
        "office space rental", "virtual office", "business center",
    }),
    "hotel": frozenset({
        "hotel", "motel", "hostel", "resort", "inn", "bed breakfast", "lodging",
    }),
    "education": frozenset({
        "school", "tutoring", "education center", "learning center", "academy",
        "music school", "language school", "training center",
    }),
    "logistics": frozenset({
        "moving company", "logistics", "freight", "shipping", "courier",
        "self storage", "warehouse", "delivery service",
    }),
}


# Mapping alias requested niche names to the canonical niche key
NICHE_ALIASES: Dict[str, str] = {
    "coffee shop": "coffee_shop",
    "coffee": "coffee_shop",
    "cafe": "coffee_shop",
    "café": "coffee_shop",
    "bakery": "bakery",
    "restaurant": "restaurant",
    "bar": "bar_lounge",
    "bar & lounge": "bar_lounge",
    "bar_lounge": "bar_lounge",
    "pub": "bar_lounge",
    "dentist": "dental",
    "dental": "dental",
    "pharmacy": "pharmacy",
    "medical clinic": "medical_clinic",
    "medical": "medical_clinic",
    "doctor": "medical_clinic",
    "chiropractic": "chiropractic",
    "chiropractor": "chiropractic",
    "optometry": "optometry",
    "optometrist": "optometry",
    "veterinary": "veterinary",
    "vet": "veterinary",
    "hair salon": "hair_salon",
    "barbershop": "hair_salon",
    "hair": "hair_salon",
    "nail salon": "nail_salon",
    "spa": "spa_wellness",
    "spa & wellness": "spa_wellness",
    "tattoo": "tattoo_studio",
    "tattoo studio": "tattoo_studio",
    "gym": "fitness",
    "fitness": "fitness",
    "fitness studio": "fitness",
    "yoga studio": "fitness",
    "pilates studio": "fitness",
    "crossfit": "fitness",
    "personal trainer": "fitness",
    "plumbing": "plumbing",
    "plumber": "plumbing",
    "electrician": "electrician",
    "hvac": "hvac",
    "auto repair": "auto_repair",
    "mechanic": "auto_repair",
    "landscaping": "landscaping",
    "cleaning service": "cleaning_service",
    "construction": "construction",
    "law firm": "law_firm",
    "lawyer": "law_firm",
    "accounting": "accounting",
    "cpa": "accounting",
    "real estate": "real_estate",
    "florist": "florist",
    "bookshop": "bookshop",
    "photography": "photography",
    "coworking space": "coworking_space",
    "coworking": "coworking_space",
    "hotel": "hotel",
    "education center": "education",
    "tutoring": "education",
    "music school": "education",
    "moving company": "logistics",
    "logistics company": "logistics",
}


# ---------------------------------------------------------------------------
# Disjoint Industry Domains
# Used to reliably detect CLEAR MISMATCHES without false rejections on ambiguous cases.
# ---------------------------------------------------------------------------
INDUSTRY_DOMAINS: Dict[str, FrozenSet[str]] = {
    "food_and_beverage": frozenset({
        "coffee", "cafe", "café", "espresso", "roaster", "bakery", "restaurant",
        "diner", "bistro", "pizzeria", "bar", "pub", "tavern", "brewery",
        "taproom", "eatery", "pastry", "donut", "bagel", "patisserie",
    }),
    "medical_and_health": frozenset({
        "pharmacy", "chemist", "drugstore", "dentist", "dental", "orthodontist",
        "doctor", "physician", "medical", "clinic", "hospital", "chiropractor",
        "optometrist", "optometry", "apothecary",
    }),
    "beauty_and_grooming": frozenset({
        "hair salon", "hairdresser", "barbershop", "barber", "nail salon",
        "nails", "spa", "day spa", "tattoo", "massage",
    }),
    "automotive_and_mechanical": frozenset({
        "auto repair", "car repair", "mechanic", "auto parts", "mechanical parts",
        "car dealer", "car wash", "auto body", "tire shop", "oil change",
        "brake shop", "transmission", "automotive",
    }),
    "construction_and_trades": frozenset({
        "plumber", "plumbing", "electrician", "hvac", "roofing", "general contractor",
        "carpenter", "landscaping", "masonry",
    }),
    "legal_and_financial": frozenset({
        "lawyer", "attorney", "law firm", "legal services", "accountant", "accounting",
        "cpa", "tax preparation", "bank", "mortgage broker", "insurance agency",
    }),
    "real_estate_and_housing": frozenset({
        "real estate agency", "real estate agent", "realtor", "property management",
        "apartment building", "apartment complex", "condominium complex",
        "housing complex", "residential building", "student housing center",
        "furnished apartment building", "apartment rental agency",
    }),
    "veterinary_and_pets": frozenset({
        "veterinarian", "veterinary", "animal hospital", "pet store", "dog groomer",
    }),
    "civic_and_education": frozenset({
        "library", "public library", "school", "elementary school", "middle school",
        "high school", "university", "college", "museum", "cultural center",
        "government office", "city hall", "post office", "courthouse",
        "community center", "church", "place of worship", "religious organization",
        "fire station", "police department", "non profit organization", "nonprofit organization",
    }),
    "kids_and_entertainment": frozenset({
        "indoor playground", "playground", "children s amusement center",
        "childrens amusement center", "amusement center", "amusement park",
        "arcade", "bowling alley", "movie theater", "cinema", "trampoline park",
        "laser tag", "escape room", "day care center", "daycare", "preschool",
        "child care agency", "youth center", "theme park", "water park",
        "miniature golf", "video arcade", "live music venue", "music venue",
        "concert hall", "comedy club",
    }),
    "personal_and_home_services": frozenset({
        "laundromat", "laundry", "laundry service", "wash and fold",
        "dry cleaner", "dry cleaning", "tailor", "alterations",
        "shoe repair", "locksmith", "pest control",
    }),
    "coworking_and_office": frozenset({
        "coworking space", "coworking", "executive suite", "office space rental",
        "virtual office", "business center", "corporate office", "shared workspace",
        "conference center", "mercantile development", "print shop", "copy shop",
        "commercial printer",
    }),
    "lodging_and_travel": frozenset({
        "hotel", "motel", "hostel", "resort", "travel agency", "tour operator",
    }),
    "storage_and_logistics": frozenset({
        "self storage", "moving company", "warehouse", "shipping service",
        "courier service", "freight forwarding", "logistics service",
    }),
    "retail_and_shopping": frozenset({
        "supermarket", "grocery store", "asian grocery store", "shopping mall", "mall",
        "antique store", "antique furniture store", "furniture store", "department store",
        "convenience store", "liquor store", "wine store", "wine shop", "bottle shop",
        "beverage store", "hardware store", "electronics store",
        "clothing store", "shoe store", "jewelry store", "gift shop", "toy store",
        "sporting goods store", "home goods store", "household goods store",
        "asian household goods store", "discount store", "variety store",
        "dollar store", "general store", "retail store",
        "florist", "flower shop", "game store", "board game store", "thrift store",
        "rock shop", "health food store", "cheese shop", "farmers market",
        "smoke shop", "vape shop", "tobacco shop", "cannabis store", "dispensary",
        "stationery store", "art supply store", "craft store", "pet supply store",
        "plant nursery", "garden center", "souvenir store",
    }),
    "creative_and_media": frozenset({
        "photography studio", "photo studio", "photographer", "portrait studio",
        "wedding photographer", "commercial photographer", "video production service",
        "recording studio", "art studio", "art gallery", "gallery",
        "design agency", "creative studio", "photo lab", "film lab",
        "photo printing service", "camera store",
    }),
    "clubs_and_venues": frozenset({
        "social club", "members club", "private club", "country club",
        "yacht club", "event venue", "banquet hall", "wedding venue",
        "conference center", "community center",
        "adult entertainment club", "adult entertainment", "gentlemen s club",
        "gentlemens club", "strip club", "cabaret", "hookah bar", "hookah lounge",
    }),
    "public_landmarks_and_transit": frozenset({
        "park", "city park", "state park", "national park", "dog park", "skatepark",
        "fishing pier", "pier", "monument", "memorial", "cemetery",
        "parking lot", "parking garage", "bus stop", "subway station",
        "train station", "transit station", "airport", "bridge", "beach",
        "hiking area", "nature preserve", "scenic spot", "tourist attraction",
        "historical landmark", "wildlife refuge", "campground", "marina",
    }),
}

COFFEE_SHOP_EXCLUDED_CATEGORIES: Tuple[str, ...] = (
    "cocktail bar",
    "gastropub",
    "bar grill",
    "steak house",
    "steakhouse",
    "sushi restaurant",
    "italian restaurant",
    "roman restaurant",
    "nepalese restaurant",
    "family restaurant",
    "ethiopian restaurant",
    "persian restaurant",
    "turkish restaurant",
    "lebanese restaurant",
    "tapas restaurant",
    "spanish restaurant",
    "german restaurant",
    "peruvian restaurant",
    "brazilian restaurant",
    "caribbean restaurant",
    "cuban restaurant",
    "latin american restaurant",
    "japanese restaurant",
    "syrian restaurant",
    "american restaurant",
    "new american restaurant",
    "mexican restaurant",
    "chinese restaurant",
    "indian restaurant",
    "thai restaurant",
    "korean restaurant",
    "french restaurant",
    "greek restaurant",
    "mediterranean restaurant",
    "vietnamese restaurant",
    "seafood restaurant",
    "bbq restaurant",
    "barbecue restaurant",
    "pizza restaurant",
    "pizzeria",
    "fast food restaurant",
    "hamburger restaurant",
    "taco restaurant",
    "ramen restaurant",
    "noodle shop",
    "diner",
    "deli",
    "delicatessen",
    "nightclub",
    "night club",
    "sports bar",
    "wine bar",
    "wine store",
    "wine shop",
    "liquor store",
    "karaoke bar",
    "beer garden",
    "brewpub",
    "brewery",
    "taproom",
    "bar",
    "tavern",
    "pub",
    "book store",
    "bookstore",
    "sandwich shop",
    "juice shop",
    "juice bar",
    "ice cream shop",
    "gelato shop",
    "gelato",
    "frozen yogurt shop",
    "chocolate shop",
    "candy store",
    "cake shop",
    "thrift store",
    "rock shop",
    "health food store",
    "jewelry store",
    "cheese shop",
    "farmers market",
    "food court",
    "pizza delivery",
    "photography studio",
    "photo studio",
    "social club",
    "members club",
    "adult entertainment club",
    "laundry service",
    "household goods store",
    "asian household goods store",
    "discount store",
    "variety store",
    "retail store",
    "restaurant",
)

_SPECIFIC_CATEGORY_SUFFIX_RE = re.compile(
    r"\b(?:store|shop|club|service|services|clinic|agency|studio|salon|center|centre|market|bar|restaurant|lounge|museum|theater|theatre|cinema|school|academy|hospital|dealer|dealership|repair|contractor|office|warehouse|storage)$"
)

_COFFEE_SHOP_STRONG_CONTENT_SIGNALS: Tuple[str, ...] = (
    "coffee shop", "espresso bar", "specialty coffee", "coffee roaster",
    "coffee roasters", "roastery", "pour over", "cappuccino", "latte",
    "cold brew", "matcha latte", "cafe menu", "espresso drinks", "artisan coffee",
)


def _get_niche_domain(canonical_niche: str) -> Optional[str]:
    """Identify which broad industry domain a canonical niche belongs to."""
    if canonical_niche in ("coffee_shop", "bakery", "restaurant", "bar_lounge"):
        return "food_and_beverage"
    if canonical_niche in ("dental", "pharmacy", "medical_clinic", "chiropractic", "optometry"):
        return "medical_and_health"
    if canonical_niche in ("hair_salon", "nail_salon", "spa_wellness", "tattoo_studio"):
        return "beauty_and_grooming"
    if canonical_niche in ("auto_repair",):
        return "automotive_and_mechanical"
    if canonical_niche in ("plumbing", "electrician", "hvac", "construction", "landscaping"):
        return "construction_and_trades"
    if canonical_niche in ("law_firm", "accounting"):
        return "legal_and_financial"
    if canonical_niche in ("real_estate",):
        return "real_estate_and_housing"
    if canonical_niche in ("veterinary",):
        return "veterinary_and_pets"
    if canonical_niche in ("coworking_space",):
        return "coworking_and_office"
    if canonical_niche in ("hotel",):
        return "lodging_and_travel"
    if canonical_niche in ("education",):
        return "civic_and_education"
    if canonical_niche in ("logistics",):
        return "storage_and_logistics"
    return None


def _phrase_in_text(phrase: str, text: str) -> bool:
    """Word-boundary phrase match so short tokens like 'pub' or 'bar' never
    falsely match unrelated words like 'public library' or 'barbershop'."""
    if not phrase or not text:
        return False
    return re.search(rf"(?<![a-z0-9]){re.escape(phrase)}(?![a-z0-9])", text) is not None


def _get_category_domain(normalized_category: str) -> Optional[str]:
    """Check if normalized category matches any known domain keywords."""
    for domain_name, keywords in INDUSTRY_DOMAINS.items():
        for kw in keywords:
            if _phrase_in_text(kw, normalized_category):
                return domain_name
    return None


# Generic category terms that are not informative enough to reject on
_GENERIC_CATEGORIES = frozenset({
    "point of interest", "establishment", "store", "commercial", "business",
    "shop", "service", "office", "facility", "venue", "place", "location",
    "building", "organization", "company", "retail",
})


def _evaluate_website_context_signal(
    canonical_niche: str,
    allowed_family: Optional[FrozenSet[str]],
    niche_domain: Optional[str],
    context_text: str,
) -> Tuple[bool, bool, str]:
    if not context_text:
        return False, False, ""
    if canonical_niche == "coffee_shop":
        coffee_hits = [sig for sig in _COFFEE_SHOP_STRONG_CONTENT_SIGNALS if _phrase_in_text(sig, context_text)]
        ctx_domain = _get_category_domain(context_text)
        if ctx_domain and niche_domain and ctx_domain != niche_domain and not coffee_hits:
            return False, True, f"website_content_domain_mismatch:{ctx_domain}"
        if coffee_hits:
            return True, False, f"website_content_niche_match:{coffee_hits[0]}"
        return False, False, ""
    if allowed_family:
        for term in allowed_family:
            if len(term) >= 4 and _phrase_in_text(term, context_text):
                return True, False, f"website_content_niche_match:{term}"
    ctx_domain = _get_category_domain(context_text)
    if ctx_domain and niche_domain and ctx_domain != niche_domain:
        return False, True, f"website_content_domain_mismatch:{ctx_domain}"
    return False, False, ""


def evaluate_niche_relevance(
    requested_niche: Optional[str],
    category: Optional[str],
    name: Optional[str] = None,
    *,
    website_title: Optional[str] = None,
    website_description: Optional[str] = None,
    website_text: Optional[str] = None,
) -> Tuple[NicheRelevanceResult, str]:
    """
    Evaluates whether a candidate business matches the requested niche.

    Returns
    -------
    (result, detail_reason)
        result: 'match' | 'mismatch' | 'ambiguous'
        detail_reason: explanation for the evaluation
    """
    # 1. Missing requested_niche -> Ambiguous / Keep (legacy compatibility)
    if not requested_niche or not requested_niche.strip():
        return "ambiguous", "missing_requested_niche"

    # Support comma-separated multi-niche queries (OR semantics: match if ANY
    # requested niche matches; mismatch only if ALL requested niches mismatch).
    if "," in requested_niche:
        parts = [p.strip() for p in requested_niche.split(",") if p.strip()]
        if len(parts) > 1:
            results = [
                evaluate_niche_relevance(
                    p,
                    category,
                    name,
                    website_title=website_title,
                    website_description=website_description,
                    website_text=website_text,
                )
                for p in parts
            ]
            for status, detail in results:
                if status == "match":
                    return "match", detail
            if all(status == "mismatch" for status, _ in results):
                return "mismatch", results[0][1]
            for status, detail in results:
                if status == "ambiguous":
                    return "ambiguous", detail

    norm_niche = normalize_category_string(requested_niche)
    if not norm_niche:
        return "ambiguous", "empty_requested_niche"

    # Resolve canonical niche key
    canonical_niche = NICHE_ALIASES.get(norm_niche, norm_niche.replace(" ", "_"))

    norm_name = normalize_category_string(name)
    norm_category = normalize_category_string(category)
    allowed_family = NICHE_ALLOWED_FAMILIES.get(canonical_niche)
    niche_domain = _get_niche_domain(canonical_niche)
    context_text = normalize_category_string(
        " ".join(s for s in (website_title, website_description, website_text) if s)
    )

    # 2. Missing category -> Check name or website context for positive match, otherwise Ambiguous
    if not norm_category:
        if allowed_family and norm_name:
            if any(_phrase_in_text(term, norm_name) for term in allowed_family):
                return "match", "name_keyword_match_no_category"
        matched_ctx, mismatched_ctx, ctx_reason = _evaluate_website_context_signal(
            canonical_niche, allowed_family, niche_domain, context_text
        )
        if mismatched_ctx:
            return "mismatch", ctx_reason
        if matched_ctx:
            return "match", ctx_reason
        return "ambiguous", "missing_category"

    # 3. Generic category -> Check website context if present, else Ambiguous
    if norm_category in _GENERIC_CATEGORIES:
        matched_ctx, mismatched_ctx, ctx_reason = _evaluate_website_context_signal(
            canonical_niche, allowed_family, niche_domain, context_text
        )
        if mismatched_ctx:
            return "mismatch", ctx_reason
        if matched_ctx:
            return "match", ctx_reason
        return "ambiguous", "generic_category"

    # 4. Check Allowed Family (Clear Positive Match)
    is_explicit_coffee_exclusion = (
        canonical_niche == "coffee_shop"
        and any(excl == norm_category for excl in COFFEE_SHOP_EXCLUDED_CATEGORIES)
    )
    if allowed_family:
        for allowed_term in allowed_family:
            if _phrase_in_text(allowed_term, norm_category) or (
                not is_explicit_coffee_exclusion and _phrase_in_text(norm_category, allowed_term)
            ):
                return "match", f"category_family_match:{allowed_term}"

    # Check direct substring matching between niche and category
    if _phrase_in_text(norm_niche, norm_category) or _phrase_in_text(norm_category, norm_niche):
        return "match", "direct_niche_category_match"

    # Structural fix: check disjoint industry domains BEFORE name fallback so
    # businesses like "Optometric Cafe" (Optometrist), "Laundry Bar" (Laundry service),
    # "Highland Park Wine" (Wine store), "Daiso" (Asian household goods store), or
    # "Plan B Gentlemen's Club" (Adult entertainment club) never override their true category.
    category_domain = _get_category_domain(norm_category)

    if niche_domain is not None and category_domain is not None and niche_domain != category_domain:
        return "mismatch", f"domain_mismatch:{niche_domain}_vs_{category_domain}"

    # PR 1 parity: Coffee Shop excluded food/beverage categories (unless business
    # name carries an explicit coffee/espresso/roaster signal — not generic "cafe",
    # which ethnic sit-down restaurants like "Himalayan Cafe" / "Ziggy's Roman Cafe" use).
    if canonical_niche == "coffee_shop":
        strong_coffee_name_tokens = (
            "coffee", "coffee shop", "coffeehouse", "coffee house", "coffee bar",
            "espresso", "espresso bar", "roaster", "roasters", "roastery",
        )
        for excl in COFFEE_SHOP_EXCLUDED_CATEGORIES:
            if _phrase_in_text(excl, norm_category):
                has_strong_coffee_name = bool(
                    norm_name and any(_phrase_in_text(term, norm_name) for term in strong_coffee_name_tokens)
                )
                if not has_strong_coffee_name:
                    return "mismatch", f"coffee_shop_excluded_category:{excl}"

    # 5. Check Name for Positive Keyword Fallback
    if allowed_family and norm_name:
        if any(_phrase_in_text(term, norm_name) for term in allowed_family):
            return "match", "name_keyword_fallback_match"

    # 6. Check Website Title/Description/Content if available
    matched_ctx, mismatched_ctx, ctx_reason = _evaluate_website_context_signal(
        canonical_niche, allowed_family, niche_domain, context_text
    )
    if mismatched_ctx:
        return "mismatch", ctx_reason
    if matched_ctx:
        return "match", ctx_reason

    # 7. Explicit known mismatch pairs & unmatched concrete typed vertical categories
    if canonical_niche == "coffee_shop":
        disjoint_keywords = (
            "pharmacy", "chemist", "auto repair", "mechanic", "mechanical parts",
            "car repair", "plumber", "plumbing", "dentist", "dental", "lawyer",
            "attorney", "accountant", "cpa", "chiropractor", "optometrist",
            "veterinarian", "hardware store", "gas station", "locksmith",
        )
        if any(dk in norm_category for dk in disjoint_keywords):
            return "mismatch", f"explicit_disjoint_category:{norm_category}"

    if allowed_family and _SPECIFIC_CATEGORY_SUFFIX_RE.search(norm_category):
        return "mismatch", f"unmatched_typed_category:{norm_category}"

    # 8. Unclassified / Ambiguous Category -> AMBIGUOUS (review required)
    return "ambiguous", f"unclassified_category:{norm_category}"
