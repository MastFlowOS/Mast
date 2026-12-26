"""
opportunity_qualification/niche_relevance.py
============================================

MAST Engine V2 — Deterministic Niche & Category Relevance Evaluator
(1:1 Python mirror of src/lib/nicheRelevance.ts).

Universal Strict Niche Purity Policy:
- When a business has a concrete, non-generic Google Maps category, it MUST
  match the requested niche's pure category allowlist (and not hit an explicit
  supply/wholesale/equipment/lab/school anti-match). Unrecognized concrete
  categories (e.g., "Botanical garden", "Distillery", "Dinner theater",
  "Caterer", "Natural goods store", "Breakfast restaurant" for Coffee Shop;
  or "Dental laboratory" / "Optometrist" for Dentist) are rejected immediately
  as "mismatch" — including at 0ms pre-click in Maps discovery.
- Business names and website text NEVER override a concrete mismatched Google
  Maps category.
- Missing or generic categories ("Establishment", "Point of interest", etc.)
  fall back to name/website context, and return "ambiguous" only when no
  definitive signal is available.
"""

from __future__ import annotations

import re
from typing import Dict, FrozenSet, Literal, Optional, Sequence, Tuple

NicheRelevanceResult = Literal["match", "mismatch", "ambiguous"]

_CLEAN_RE = re.compile(r"[_\-/,+&().'\"|\\]+")
_SPACE_RE = re.compile(r"\s+")


def normalize_category_string(text: Optional[str]) -> str:
    """
    Normalizes a category or niche string into a clean lowercase space-separated string.
    Handles OSM tag syntax like 'amenity=cafe' by converting '=' to space.
    """
    if not text:
        return ""
    cleaned = text.replace("=", " ")
    cleaned = _CLEAN_RE.sub(" ", cleaned)
    cleaned = _SPACE_RE.sub(" ", cleaned).strip().lower()
    return cleaned


NICHE_ALLOWED_FAMILIES: Dict[str, FrozenSet[str]] = {
    # Food & Beverage
    "coffee_shop": frozenset({
        "coffee shop", "cafe", "café", "espresso bar", "coffee roasters",
        "coffee roaster", "coffee roastery", "roastery", "coffee stand",
        "coffee store", "coffeehouse", "coffee house", "coffee bar",
        "cat cafe", "internet cafe", "amenity cafe",
        "كافيه", "مقهى", "cafeteria", "cafetería", "kaffeehaus", "kaffee", "kahve", "caffetteria",
    }),
    "bakery": frozenset({
        "bakery", "pastry shop", "bakehouse", "patisserie", "cake shop", "cupcake shop",
        "donut shop", "doughnut shop", "bagel shop", "bread", "shop bakery",
        "bakery cafe", "dessert shop", "pie shop", "cookie shop", "confectionery",
        "wedding bakery", "gluten free bakery", "french bakery", "chinese bakery",
    }),
    "restaurant": frozenset({
        "restaurant", "diner", "eatery", "bistro", "grill", "brasserie",
        "pizzeria", "steakhouse", "steak house", "seafood", "taco", "hamburger",
        "burger", "noodle", "sushi", "ramen", "amenity restaurant", "gastropub",
        "buffet", "bar grill", "bar and grill", "sandwich shop", "deli",
        "delicatessen", "brunch", "tapas", "trattoria", "osteria", "izakaya",
        "bbq", "barbecue", "chophouse", "cantina", "taqueria", "rotisserie",
    }),
    "bar_lounge": frozenset({
        "bar", "pub", "lounge", "cocktail bar", "cocktail lounge", "tavern",
        "brewery", "brewpub", "taproom", "speakeasy", "wine bar", "beer bar",
        "beer garden", "sports bar", "karaoke bar", "irish pub", "gastropub",
        "nightclub", "night club", "amenity bar", "amenity pub", "cider bar",
        "hookah bar", "hookah lounge", "tiki bar", "dive bar", "piano bar",
    }),
    "catering": frozenset({
        "caterer", "catering", "catering service", "mobile caterer",
        "event catering", "food catering",
    }),
    "food_truck": frozenset({
        "food truck", "mobile food", "food cart", "food stand", "street food",
    }),

    # Medical, Dental & Healthcare
    "dental": frozenset({
        "dentist", "cosmetic dentist", "pediatric dentist", "dental clinic",
        "dental office", "emergency dental", "dental implants", "dental hygienist",
        "dental radiology", "denture care", "orthodontist", "periodontist",
        "endodontist", "prosthodontist", "oral surgeon", "maxillofacial surgeon",
        "oral and maxillofacial surgeon", "amenity dentist",
    }),
    "pharmacy": frozenset({
        "pharmacy", "chemist", "drugstore", "apothecary", "amenity pharmacy",
        "compounding pharmacy",
    }),
    "medical_clinic": frozenset({
        "medical clinic", "medical center", "medical office", "medical group",
        "health clinic", "doctor", "physician", "family practice", "general practitioner",
        "internal medicine", "internist", "urgent care", "walk in clinic",
        "pediatrician", "pediatric clinic", "primary care", "hospital",
        "outpatient clinic", "community health", "dermatologist", "cardiologist",
        "obstetrician", "gynecologist", "orthopedic clinic", "fertility clinic",
        "amenity doctors", "amenity clinic",
    }),
    "chiropractic": frozenset({
        "chiropractor", "chiropractic", "chiropractic clinic", "spine clinic",
    }),
    "physical_therapy": frozenset({
        "physical therapist", "physical therapy", "physiotherapist", "physiotherapy",
        "physical rehabilitation", "rehabilitation center", "sports medicine",
        "occupational therapist", "kinesiologist",
    }),
    "optometry": frozenset({
        "optometrist", "optometry", "optometry clinic", "eye care",
        "ophthalmologist", "ophthalmology", "optician", "optical", "vision center",
    }),
    "psychotherapy": frozenset({
        "psychotherapist", "psychotherapy", "psychologist", "psychiatrist",
        "counselor", "counsellor", "mental health", "family counselor",
        "marriage counselor", "therapist", "behavioral health", "psychoanalyst",
    }),
    "veterinary": frozenset({
        "veterinarian", "veterinary", "veterinary clinic", "veterinary care",
        "animal hospital", "vet", "pet clinic", "emergency veterinarian",
        "amenity veterinary",
    }),
    "pet_services": frozenset({
        "pet groomer", "dog groomer", "pet grooming", "pet boarding", "dog day care",
        "dog daycare", "kennel", "pet sitter", "dog walker", "dog trainer",
        "pet trainer", "pet care", "pet store", "pet supply",
    }),

    # Beauty, Grooming & Wellness
    "hair_salon": frozenset({
        "hair salon", "hairdresser", "hair stylist", "hair studio", "hair care",
        "hair coloring", "hair extension", "blow dry bar", "unisex hairdresser",
        "shop hairdresser",
    }),
    "barbershop": frozenset({
        "barbershop", "barber shop", "barber", "mens hairdresser",
    }),
    "nail_salon": frozenset({
        "nail salon", "nail spa", "nail bar", "manicure", "pedicure", "nail art",
    }),
    "spa_wellness": frozenset({
        "spa", "day spa", "medical spa", "med spa", "massage", "massage spa",
        "massage therapist", "wellness center", "wellness program", "health spa",
        "facial spa", "sauna", "hammam", "float spa", "thai massage", "foot massage",
        "aromatherapy", "reflexologist",
    }),
    "beauty_salon": frozenset({
        "beauty salon", "beauty parlor", "beauty parlour", "esthetician",
        "esthetics", "skincare clinic", "skin care clinic", "facial spa",
        "waxing", "eyelash salon", "lash salon", "eyebrow bar", "brow bar",
        "makeup artist", "permanent make up", "cosmetic", "med spa", "medical spa",
    }),
    "tattoo_studio": frozenset({
        "tattoo", "tattoo shop", "tattoo studio", "tattoo artist", "tattoo parlor",
        "body piercing", "piercing shop",
    }),

    # Fitness & Sports
    "fitness": frozenset({
        "gym", "fitness center", "fitness studio", "fitness", "health club",
        "crossfit", "yoga", "yoga studio", "pilates", "pilates studio", "martial arts",
        "personal trainer", "boxing gym", "boxing club", "athletic club",
        "cycling studio", "spin studio", "boot camp", "leisure fitness centre",
        "sports club", "rock climbing gym", "gymnastics", "weightlifting",
    }),
    "yoga_studio": frozenset({
        "yoga studio", "yoga", "yoga instructor", "yoga retreat", "bikram yoga",
        "hot yoga",
    }),
    "pilates_studio": frozenset({
        "pilates studio", "pilates",
    }),
    "crossfit": frozenset({
        "crossfit", "crossfit box",
    }),
    "personal_trainer": frozenset({
        "personal trainer", "fitness coach", "physical fitness program",
    }),
    "sports_club": frozenset({
        "sports club", "athletic club", "tennis club", "golf club", "country club",
        "swim club", "racquet club", "soccer club", "basketball club", "rowing club",
        "cycling club", "fitness center", "sports complex",
    }),

    # Home Services & Trades
    "home_services": frozenset({
        "plumber", "plumbing", "electrician", "electrical contractor", "hvac",
        "air conditioning", "heating contractor", "cleaning service", "house cleaning",
        "janitorial", "landscaping", "landscaper", "lawn care", "roofing",
        "general contractor", "handyman", "remodeling", "pest control",
        "appliance repair", "garage door", "locksmith", "window cleaning",
        "gutter cleaning", "pressure washing", "painting", "painter",
    }),
    "home_improvement": frozenset({
        "remodeler", "remodeling", "kitchen remodeler", "bathroom remodeler",
        "home builder", "general contractor", "handyman", "flooring contractor",
        "cabinet maker", "countertop", "window installation", "siding contractor",
        "deck builder", "interior construction", "painter", "painting",
        "home improvement",
    }),
    "plumbing": frozenset({
        "plumber", "plumbing", "plumbing contractor", "drainage service",
        "septic", "water heater", "trade plumber",
    }),
    "electrician": frozenset({
        "electrician", "electrical contractor", "electrical installation",
        "electrical repair", "electrical engineer", "trade electrician",
    }),
    "hvac": frozenset({
        "hvac", "hvac contractor", "air conditioning", "heating contractor",
        "furnace repair", "cooling", "mechanical contractor", "trade hvac",
    }),
    "roofing": frozenset({
        "roofing contractor", "roofing", "roofer", "roof repair",
    }),
    "landscaping": frozenset({
        "landscaping", "landscaper", "landscape designer", "landscape architect",
        "lawn care", "gardener", "tree service", "irrigation",
    }),
    "cleaning_service": frozenset({
        "cleaning service", "house cleaning", "janitorial", "maid service",
        "carpet cleaning", "commercial cleaning", "window cleaning",
        "upholstery cleaning", "pressure washing", "cleaners",
    }),
    "construction": frozenset({
        "construction", "construction company", "general contractor", "builder",
        "home builder", "remodeling", "remodeler", "roofing contractor",
        "carpenter", "civil engineer", "excavating contractor", "masonry contractor",
        "concrete contractor", "demolition contractor", "steel construction",
    }),
    "repair_services": frozenset({
        "repair service", "appliance repair", "computer repair", "phone repair",
        "mobile phone repair", "electronics repair", "watch repair", "shoe repair",
        "bicycle repair", "small engine repair", "handyman", "auto repair",
    }),
    "local_services": frozenset({
        "plumber", "electrician", "hvac", "locksmith", "handyman", "cleaning service",
        "landscaping", "roofing", "pest control", "appliance repair", "auto repair",
        "moving company", "tailor", "dry cleaner", "laundromat", "notary",
        "print shop", "repair service",
    }),

    # Automotive
    "auto_repair": frozenset({
        "auto repair", "car repair", "mechanic", "auto service", "auto body",
        "auto electrical", "brake shop", "oil change", "transmission shop",
        "tire shop", "muffler shop", "auto glass", "auto tune up",
        "wheel alignment", "automotive repair", "car inspection", "smog inspection",
        "amenity car repair", "shop car repair",
    }),
    "auto_dealership": frozenset({
        "car dealer", "auto dealership", "used car dealer", "motor vehicle dealer",
        "truck dealer", "motorcycle dealer", "auto broker", "dealership",
    }),
    "car_detailing": frozenset({
        "car detailing", "auto detailing", "car wash", "auto window tinting",
        "vehicle wrapping",
    }),

    # Professional, Legal & Financial
    "law_firm": frozenset({
        "lawyer", "attorney", "law firm", "legal services", "office lawyer",
        "criminal justice attorney", "family law", "personal injury attorney",
        "immigration attorney", "real estate attorney", "estate planning attorney",
        "divorce lawyer", "employment attorney", "trial attorney", "patent attorney",
        "bankruptcy attorney", "tax attorney", "corporate lawyer", "law office",
    }),
    "accounting": frozenset({
        "accountant", "accounting", "accounting firm", "certified public accountant",
        "cpa", "tax preparation", "bookkeeping", "chartered accountant",
        "office accountant", "auditor", "payroll service",
    }),
    "tax_services": frozenset({
        "tax preparation", "tax consultant", "tax attorney", "tax service",
        "accountant", "accounting", "cpa", "bookkeeping",
    }),
    "financial_advisor": frozenset({
        "financial planner", "financial consultant", "financial advisor",
        "investment service", "wealth management", "asset management",
        "financial institution", "investment company", "retirement planning",
    }),
    "insurance_agency": frozenset({
        "insurance agency", "insurance broker", "insurance company",
        "auto insurance", "home insurance", "life insurance", "health insurance",
        "commercial insurance", "renters insurance",
    }),
    "mortgage_broker": frozenset({
        "mortgage broker", "mortgage lender", "loan agency", "home loan",
        "mortgage",
    }),
    "real_estate": frozenset({
        "real estate", "real estate agency", "real estate agent", "realtor",
        "real estate consultant", "real estate developer", "commercial real estate",
        "property management", "office estate agent",
    }),
    "property_management": frozenset({
        "property management", "property manager", "real estate rental",
        "apartment rental agency", "vacation home rental", "condominium rental",
    }),
    "consulting_firm": frozenset({
        "consultant", "consulting", "business management consultant",
        "management consulting", "business consultant", "strategy consultant",
        "business development service", "advisory",
    }),
    "hr_consulting": frozenset({
        "human resource consulting", "hr consulting", "human resources",
        "recruiter", "employment agency", "staffing agency", "payroll service",
    }),
    "recruitment_agency": frozenset({
        "recruiter", "recruitment", "employment agency", "staffing agency",
        "temp agency", "executive search", "talent agency", "employment center",
    }),

    # Creative, Digital & Media
    "photography": frozenset({
        "photographer", "photography", "photography studio", "photo studio",
        "wedding photographer", "portrait studio", "commercial photographer",
        "aerial photographer",
    }),
    "video_production": frozenset({
        "video production", "videographer", "film production", "media company",
        "animation studio", "post production", "video editing",
    }),
    "architecture": frozenset({
        "architect", "architecture", "architecture firm", "architectural designer",
        "landscape architect", "building designer",
    }),
    "interior_design": frozenset({
        "interior designer", "interior design", "interior decorator",
        "interior architectural office", "kitchen designer",
    }),
    "branding_studio": frozenset({
        "branding", "design agency", "graphic designer", "creative agency",
        "advertising agency", "marketing agency",
    }),
    "advertising_agency": frozenset({
        "advertising agency", "ad agency", "marketing agency", "media agency",
        "creative agency", "digital marketing", "branding",
    }),
    "marketing_agency": frozenset({
        "marketing agency", "marketing consultant", "internet marketing",
        "digital marketing", "advertising agency", "social media agency",
        "seo", "media company", "branding",
    }),
    "pr_agency": frozenset({
        "public relations", "pr agency", "communications", "media relations",
        "marketing agency",
    }),
    "web_design_agency": frozenset({
        "website designer", "web designer", "web design", "web developer",
        "software company", "internet marketing", "design agency", "digital agency",
    }),
    "software_agency": frozenset({
        "software company", "software developer", "software engineering",
        "computer consultant", "it services", "app developer", "web developer",
        "technology company",
    }),
    "it_services": frozenset({
        "computer support", "it services", "computer consultant",
        "information technology", "managed service", "computer security",
        "network", "data recovery", "software company", "computer repair",
    }),
    "print_shop": frozenset({
        "print shop", "commercial printer", "digital printer", "screen printer",
        "copy shop", "printing", "sign shop", "banner store", "invitation printing",
    }),

    # Retail & Specialty Stores
    "retail_store": frozenset({
        "retail", "retail store", "boutique", "gift shop", "clothing store",
        "shoe store", "jewelry store", "bookstore", "book shop", "florist",
        "home goods store", "sporting goods store", "electronics store", "toy store",
        "antique store", "furniture store", "department store", "variety store",
    }),
    "florist": frozenset({
        "florist", "flower shop", "flower designer", "flower delivery",
        "shop florist", "floral",
    }),
    "bookshop": frozenset({
        "book store", "bookstore", "book shop", "used book store",
        "rare book store", "comic book store", "children s book store", "shop books",
    }),
    "jewelry_store": frozenset({
        "jewelry store", "jeweler", "jeweller", "jewelry designer",
        "jewelry repair", "diamond dealer", "gold dealer", "watch store",
    }),
    "ecommerce": frozenset({
        "e commerce", "ecommerce", "online shop", "internet shop", "online retail",
    }),

    # Events, Hospitality & Travel
    "event_planning": frozenset({
        "event planner", "event management", "event planning", "party planner",
        "meeting planning", "wedding planner", "event venue",
    }),
    "wedding_planner": frozenset({
        "wedding planner", "wedding service", "bridal", "wedding venue",
        "event planner",
    }),
    "hotel": frozenset({
        "hotel", "motel", "hostel", "resort", "inn", "bed breakfast",
        "bed and breakfast", "boutique hotel", "extended stay hotel", "lodging",
        "lodge", "guest house", "guesthouse",
    }),
    "travel_agency": frozenset({
        "travel agency", "tour operator", "tour agency", "cruise agency",
        "sightseeing tour", "travel",
    }),

    # Education, Offices, Logistics & Misc
    "coworking_space": frozenset({
        "coworking", "coworking space", "shared workspace", "executive suite",
        "office space rental", "virtual office", "business center",
    }),
    "education": frozenset({
        "tutoring", "education center", "educational institution", "learning center",
        "study center", "test preparation", "after school", "language school",
        "music school", "art school", "private tutor", "training center",
        "training centre", "adult education", "vocational school",
    }),
    "tutoring": frozenset({
        "tutoring", "tutoring service", "private tutor", "learning center",
        "test preparation", "educational consultant", "after school",
    }),
    "music_school": frozenset({
        "music school", "music instructor", "music conservatory", "piano instructor",
        "guitar instructor", "vocal instructor",
    }),
    "logistics": frozenset({
        "moving company", "logistics", "logistics service", "freight forwarding",
        "freight", "shipping service", "shipping company", "courier service",
        "trucking company", "warehouse", "delivery service", "distribution service",
        "self storage",
    }),
    "moving_company": frozenset({
        "moving company", "mover", "moving and storage", "piano moving",
        "relocation service",
    }),
    "funeral_home": frozenset({
        "funeral home", "funeral director", "cremation service", "mortuary",
    }),
    "security_company": frozenset({
        "security guard", "security service", "security system", "private investigator",
        "cyber security", "computer security",
    }),
    "manufacturing": frozenset({
        "manufacturer", "manufacturing", "factory", "industrial", "machine shop",
        "metal fabricator", "fabrication", "plastic fabrication", "food manufacturer",
    }),
    "non_profit": frozenset({
        "non profit", "nonprofit", "charity", "charitable", "foundation",
        "association", "community organization", "social services organization",
    }),
}

NICHE_CATEGORY_ANTI_MATCHES: Dict[str, FrozenSet[str]] = {
    "coffee_shop": frozenset({
        "coffee machine", "coffee vending", "coffee wholesaler", "coffee equipment",
        "coffee roaster supplier", "vending machine",
    }),
    "dental": frozenset({
        "dental laboratory", "dental lab", "dental supply", "dental equipment",
        "dental school", "dental insurance", "teeth whitening",
    }),
    "restaurant": frozenset({
        "restaurant supply", "commercial kitchen", "kitchen supply", "food bank",
        "food pantry", "pet food", "health food store", "food processing",
        "food manufacturer", "food broker", "food products supplier",
    }),
    "bar_lounge": frozenset({
        "coffee bar", "espresso bar", "juice bar", "salad bar", "nail bar",
        "brow bar", "eyebrow bar", "blow dry bar", "sushi bar", "oxygen bar",
        "candy bar", "snack bar", "tea bar", "milk bar", "breakfast bar",
        "smoothie bar", "barbershop", "barber shop", "bar restaurant supply",
        "state bar", "bar association",
    }),
    "bakery": frozenset({
        "bakery equipment", "bakery supply",
    }),
    "hair_salon": frozenset({
        "hair removal", "laser hair removal", "hair replacement", "hair transplant",
        "hair supply", "beauty supply", "wig shop", "pet groomer", "dog groomer",
    }),
    "nail_salon": frozenset({
        "nail supply", "beauty supply", "hardware store",
    }),
    "beauty_salon": frozenset({
        "beauty supply", "beauty school", "cosmetics store", "pet groomer",
    }),
    "spa_wellness": frozenset({
        "hot tub", "pool", "spa supply", "dog spa", "pet spa", "car spa",
    }),
    "plumbing": frozenset({
        "plumbing supply", "hardware store", "pipe shop", "smoke shop",
    }),
    "electrician": frozenset({
        "electrical supply", "electronics store",
    }),
    "hvac": frozenset({
        "hvac supply", "appliance store",
    }),
    "roofing": frozenset({
        "roofing supply",
    }),
    "auto_repair": frozenset({
        "auto parts store", "car accessories", "car dealer", "used car dealer",
        "car wash", "car rental", "gas station",
    }),
    "fitness": frozenset({
        "fitness equipment", "sporting goods store", "dog training",
        "flight school", "driving school",
    }),
    "photography": frozenset({
        "camera store", "photo lab", "photo printing", "passport photo",
        "photo booth",
    }),
    "florist": frozenset({
        "wholesale florist", "plant nursery", "garden center",
    }),
    "veterinary": frozenset({
        "veterinary pharmacy", "pet store", "pet supply",
    }),
}

NICHE_ALIASES: Dict[str, str] = {
    # Food & Beverage
    "coffee shop": "coffee_shop",
    "coffee shops": "coffee_shop",
    "coffee": "coffee_shop",
    "cafe": "coffee_shop",
    "café": "coffee_shop",
    "bakery": "bakery",
    "bakeries": "bakery",
    "restaurant": "restaurant",
    "restaurants": "restaurant",
    "bar": "bar_lounge",
    "bar lounge": "bar_lounge",
    "bar & lounge": "bar_lounge",
    "bar_lounge": "bar_lounge",
    "pub": "bar_lounge",
    "catering": "catering",
    "catering company": "catering",
    "caterer": "catering",
    "food truck": "food_truck",

    # Medical, Dental & Healthcare
    "dentist": "dental",
    "dentists": "dental",
    "dental": "dental",
    "dental clinic": "dental",
    "dental office": "dental",
    "pharmacy": "pharmacy",
    "medical clinic": "medical_clinic",
    "health clinic": "medical_clinic",
    "medical": "medical_clinic",
    "doctor": "medical_clinic",
    "chiropractic": "chiropractic",
    "chiropractic clinic": "chiropractic",
    "chiropractor": "chiropractic",
    "physical therapy": "physical_therapy",
    "physical therapist": "physical_therapy",
    "physiotherapy": "physical_therapy",
    "optometry": "optometry",
    "optometry clinic": "optometry",
    "optometrist": "optometry",
    "psychotherapy": "psychotherapy",
    "psychotherapy practice": "psychotherapy",
    "mental health": "psychotherapy",
    "therapy": "psychotherapy",
    "veterinary": "veterinary",
    "veterinary clinic": "veterinary",
    "vet": "veterinary",
    "pet services": "pet_services",
    "pet grooming": "pet_services",

    # Beauty, Grooming & Wellness
    "hair salon": "hair_salon",
    "hair": "hair_salon",
    "barbershop": "barbershop",
    "barber shop": "barbershop",
    "barber": "barbershop",
    "beauty": "beauty_salon",
    "beauty salon": "beauty_salon",
    "nail salon": "nail_salon",
    "spa": "spa_wellness",
    "spa wellness": "spa_wellness",
    "spa & wellness": "spa_wellness",
    "spa and wellness": "spa_wellness",
    "tattoo": "tattoo_studio",
    "tattoo studio": "tattoo_studio",

    # Fitness & Sports
    "gym": "fitness",
    "fitness": "fitness",
    "fitness studio": "fitness",
    "yoga": "yoga_studio",
    "yoga studio": "yoga_studio",
    "pilates": "pilates_studio",
    "pilates studio": "pilates_studio",
    "crossfit": "crossfit",
    "crossfit box": "crossfit",
    "personal trainer": "personal_trainer",
    "sports club": "sports_club",

    # Home Services & Trades
    "home services": "home_services",
    "home service": "home_services",
    "home improvement": "home_improvement",
    "plumbing": "plumbing",
    "plumber": "plumbing",
    "electrician": "electrician",
    "hvac": "hvac",
    "hvac company": "hvac",
    "roofing": "roofing",
    "roofer": "roofing",
    "landscaping": "landscaping",
    "cleaning service": "cleaning_service",
    "construction": "construction",
    "construction company": "construction",
    "repair services": "repair_services",
    "local services": "local_services",

    # Automotive
    "auto repair": "auto_repair",
    "mechanic": "auto_repair",
    "auto dealership": "auto_dealership",
    "car dealership": "auto_dealership",
    "car detailing": "car_detailing",

    # Professional, Legal & Financial
    "law firm": "law_firm",
    "lawyer": "law_firm",
    "attorney": "law_firm",
    "accounting": "accounting",
    "accounting firm": "accounting",
    "cpa": "accounting",
    "tax services": "tax_services",
    "financial advisor": "financial_advisor",
    "insurance": "insurance_agency",
    "insurance agency": "insurance_agency",
    "mortgage broker": "mortgage_broker",
    "real estate": "real_estate",
    "property management": "property_management",
    "consulting": "consulting_firm",
    "consulting firm": "consulting_firm",
    "hr consulting": "hr_consulting",
    "recruitment agency": "recruitment_agency",
    "staffing agency": "recruitment_agency",

    # Creative, Digital & Media
    "photography": "photography",
    "photography studio": "photography",
    "photographer": "photography",
    "video production": "video_production",
    "videography": "video_production",
    "architecture": "architecture",
    "architecture studio": "architecture",
    "interior design": "interior_design",
    "interior design studio": "interior_design",
    "branding studio": "branding_studio",
    "advertising agency": "advertising_agency",
    "marketing agency": "marketing_agency",
    "public relations": "pr_agency",
    "pr agency": "pr_agency",
    "web design agency": "web_design_agency",
    "freelance designer": "web_design_agency",
    "software agency": "software_agency",
    "saas founders": "software_agency",
    "it services": "it_services",
    "print shop": "print_shop",

    # Retail
    "retail": "retail_store",
    "retail store": "retail_store",
    "florist": "florist",
    "bookshop": "bookshop",
    "bookstore": "bookshop",
    "jewelry store": "jewelry_store",
    "jewelry": "jewelry_store",
    "e commerce": "ecommerce",
    "ecommerce": "ecommerce",

    # Events, Hospitality & Travel
    "event planning": "event_planning",
    "wedding planner": "wedding_planner",
    "hotel": "hotel",
    "travel agency": "travel_agency",

    # Education, Offices, Logistics & Misc
    "coworking space": "coworking_space",
    "coworking": "coworking_space",
    "education": "education",
    "education center": "education",
    "tutoring": "tutoring",
    "music school": "music_school",
    "moving company": "moving_company",
    "moving service": "moving_company",
    "logistics": "logistics",
    "logistics company": "logistics",
    "funeral home": "funeral_home",
    "security company": "security_company",
    "manufacturing": "manufacturing",
    "non profit": "non_profit",
    "nonprofit": "non_profit",
}

INDUSTRY_DOMAINS: Dict[str, FrozenSet[str]] = {
    "food_and_beverage": frozenset({
        "coffee", "cafe", "café", "espresso", "roaster", "bakery", "restaurant",
        "diner", "bistro", "pizzeria", "bar", "pub", "tavern", "brewery",
        "taproom", "eatery", "pastry", "donut", "bagel", "patisserie", "sandwich",
        "deli", "brunch", "caterer", "catering", "food truck",
    }),
    "medical_and_health": frozenset({
        "pharmacy", "chemist", "drugstore", "dentist", "dental", "orthodontist",
        "periodontist", "endodontist", "prosthodontist", "doctor", "physician",
        "medical", "clinic", "hospital", "chiropractor", "physical therapist",
        "physiotherapist", "optometrist", "optometry", "psychotherapist",
        "psychologist", "psychiatrist", "apothecary",
    }),
    "beauty_and_grooming": frozenset({
        "hair salon", "hairdresser", "barbershop", "barber", "nail salon",
        "nails", "spa", "day spa", "tattoo", "massage", "beauty salon", "esthetician",
    }),
    "fitness_and_sports": frozenset({
        "gym", "fitness", "health club", "crossfit", "yoga", "pilates",
        "martial arts", "personal trainer", "boxing", "athletic club", "sports club",
    }),
    "automotive_and_mechanical": frozenset({
        "auto repair", "car repair", "mechanic", "auto parts", "mechanical parts",
        "car dealer", "auto dealership", "car wash", "car detailing", "auto body",
        "tire shop", "oil change", "brake shop", "transmission", "automotive",
    }),
    "construction_and_trades": frozenset({
        "plumber", "plumbing", "electrician", "hvac", "roofing", "general contractor",
        "carpenter", "landscaping", "masonry", "remodeler", "handyman",
    }),
    "legal_and_financial": frozenset({
        "lawyer", "attorney", "law firm", "legal services", "accountant", "accounting",
        "cpa", "tax preparation", "bank", "mortgage broker", "insurance agency",
        "financial planner", "financial advisor",
    }),
    "real_estate_and_housing": frozenset({
        "real estate agency", "real estate agent", "realtor", "property management",
        "apartment building", "apartment complex", "condominium complex",
        "housing complex", "residential building", "student housing center",
        "furnished apartment building", "apartment rental agency",
    }),
    "veterinary_and_pets": frozenset({
        "veterinarian", "veterinary", "animal hospital", "pet store", "dog groomer",
        "pet groomer", "pet boarding",
    }),
    "civic_and_education": frozenset({
        "library", "public library", "school", "elementary school", "middle school",
        "high school", "university", "college", "museum", "cultural center",
        "government office", "city hall", "post office", "courthouse",
        "community center", "church", "place of worship", "religious organization",
        "fire station", "police department", "non profit organization", "nonprofit organization",
        "botanical garden", "arboretum",
    }),
    "kids_and_entertainment": frozenset({
        "indoor playground", "playground", "children s amusement center",
        "childrens amusement center", "amusement center", "amusement park",
        "arcade", "bowling alley", "movie theater", "cinema", "dinner theater",
        "trampoline park", "laser tag", "escape room", "day care center", "daycare",
        "preschool", "child care agency", "youth center", "theme park", "water park",
        "miniature golf", "video arcade", "live music venue", "music venue",
        "concert hall", "comedy club", "distillery", "winery",
    }),
    "personal_and_home_services": frozenset({
        "laundromat", "laundry", "laundry service", "wash and fold",
        "dry cleaner", "dry cleaning", "tailor", "alterations",
        "shoe repair", "locksmith", "pest control", "funeral home",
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
        "supermarket", "grocery store", "asian grocery store", "natural goods store",
        "shopping mall", "mall",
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
        "photo printing service", "camera store", "marketing agency",
        "advertising agency", "architecture firm", "interior designer",
    }),
    "clubs_and_venues": frozenset({
        "social club", "members club", "private club", "country club",
        "yacht club", "event venue", "banquet hall", "wedding venue",
        "conference center", "community center",
        "adult entertainment club", "adult entertainment", "gentlemen s club",
        "gentlemens club", "strip club", "cabaret",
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

_COFFEE_SHOP_STRONG_CONTENT_SIGNALS: Tuple[str, ...] = (
    "coffee shop", "espresso bar", "specialty coffee", "coffee roaster",
    "coffee roasters", "roastery", "pour over", "cappuccino", "latte",
    "cold brew", "matcha latte", "cafe menu", "espresso drinks", "artisan coffee",
    "premium coffee", "craft coffee", "coffee bar", "coffee house", "coffeehouse",
    "single origin coffee", "house roasted coffee", "hand poured coffee",
)

_COFFEE_SHOP_CORE_NAME_SIGNALS: Tuple[str, ...] = (
    "coffee", "espresso", "roaster", "roasters", "roastery",
    "coffeehouse", "coffee house", "cold brew", "matcha",
)

_COFFEE_SHOP_COMPETING_SECONDARY_RESTAURANT: FrozenSet[str] = frozenset({
    "restaurant", "american restaurant", "breakfast restaurant", "brunch restaurant",
    "mediterranean restaurant", "middle eastern restaurant", "mexican restaurant",
    "italian restaurant", "thai restaurant", "chinese restaurant", "indian restaurant",
    "japanese restaurant", "french restaurant", "greek restaurant", "turkish restaurant",
    "lebanese restaurant", "fast food restaurant", "family restaurant",
    "health food restaurant", "organic restaurant", "seafood restaurant",
    "barbecue restaurant", "steak house", "steakhouse", "diner", "bistro",
    "gastropub", "bar and grill", "bar grill", "cocktail bar", "night club",
    "nightclub", "hookah bar", "kava bar", "tapas bar", "wine bar",
})

_COFFEE_SHOP_COMPETING_SECONDARY_SPECIALTY_BAKERY: FrozenSet[str] = frozenset({
    "cake shop", "wedding bakery", "cupcake shop", "japanese bakery",
    "wholesale bakery", "pie shop", "donut shop", "doughnut shop",
})

_COFFEE_SHOP_COMPETING_WEBSITE_VERTICALS: Tuple[Tuple[str, Tuple[str, ...]], ...] = (
    (
        "diner_or_restaurant",
        (
            "breakfast restaurant", "brunch restaurant", "american breakfast",
            "organic restaurant", "healthy restaurant", "mediterranean restaurant",
            "middle eastern restaurant", "family restaurant", "full service restaurant",
            "down home diner", "country style cooking", "american diner",
            "classic diner", "neighborhood diner", "breakfast brunch lunch",
            "breakfast brunch and lunch", "breakfast and lunch restaurant",
            "lunch and dinner",
        ),
    ),
    (
        "cake_or_specialty_bakery",
        (
            "custom designed cakes", "custom cakes", "wedding cakes", "specialty cakes",
            "cake boutique", "cake studio", "japanese bakery", "best japanese bakeries",
            "french inspired japanese bakery", "specializing in delicious pastries cakes bread",
            "artisan bread bakery",
        ),
    ),
    (
        "shopping_or_destination_venue",
        (
            "shopping dining", "shopping and dining", "shopping district",
            "shopping center", "mixed use development", "retail and dining",
            "retail dining", "event venue", "wedding venue",
            "discover fort worth", "visit fort worth",
        ),
    ),
)

_GENERIC_CATEGORIES = frozenset({
    "point of interest", "establishment", "store", "commercial", "business",
    "shop", "service", "office", "facility", "venue", "place", "location",
    "building", "organization", "company", "retail",
})

_GENERIC_CUSTOM_NICHE_TOKENS = frozenset({
    "shop", "store", "service", "services", "company", "studio", "agency",
    "center", "centre", "clinic", "firm", "club", "office", "place",
    "business", "local", "best", "near", "pro", "group", "practice",
})


def _get_niche_domain(canonical_niche: str) -> Optional[str]:
    if canonical_niche in ("coffee_shop", "bakery", "restaurant", "bar_lounge", "catering", "food_truck"):
        return "food_and_beverage"
    if canonical_niche in ("dental", "pharmacy", "medical_clinic", "chiropractic", "physical_therapy", "optometry", "psychotherapy"):
        return "medical_and_health"
    if canonical_niche in ("hair_salon", "barbershop", "nail_salon", "spa_wellness", "tattoo_studio", "beauty_salon"):
        return "beauty_and_grooming"
    if canonical_niche in ("fitness", "yoga_studio", "pilates_studio", "crossfit", "personal_trainer", "sports_club"):
        return "fitness_and_sports"
    if canonical_niche in ("auto_repair", "auto_dealership", "car_detailing"):
        return "automotive_and_mechanical"
    if canonical_niche in ("plumbing", "electrician", "hvac", "roofing", "construction", "landscaping", "cleaning_service", "home_services", "home_improvement", "repair_services"):
        return "construction_and_trades"
    if canonical_niche in ("retail_store", "florist", "bookshop", "jewelry_store", "ecommerce"):
        return "retail_and_shopping"
    if canonical_niche in ("law_firm", "accounting", "tax_services", "financial_advisor", "insurance_agency", "mortgage_broker", "consulting_firm", "hr_consulting", "recruitment_agency"):
        return "legal_and_financial"
    if canonical_niche in ("real_estate", "property_management"):
        return "real_estate_and_housing"
    if canonical_niche in ("veterinary", "pet_services"):
        return "veterinary_and_pets"
    if canonical_niche in ("coworking_space", "print_shop"):
        return "coworking_and_office"
    if canonical_niche in ("hotel", "travel_agency"):
        return "lodging_and_travel"
    if canonical_niche in ("education", "tutoring", "music_school", "non_profit"):
        return "civic_and_education"
    if canonical_niche in ("logistics", "moving_company"):
        return "storage_and_logistics"
    if canonical_niche in ("photography", "video_production", "architecture", "interior_design", "branding_studio", "advertising_agency", "marketing_agency", "pr_agency", "web_design_agency", "software_agency", "it_services"):
        return "creative_and_media"
    if canonical_niche in ("event_planning", "wedding_planner"):
        return "clubs_and_venues"
    if canonical_niche in ("funeral_home", "security_company", "local_services"):
        return "personal_and_home_services"
    return None


def _phrase_in_text(phrase: str, text: str) -> bool:
    if not phrase or not text:
        return False
    return re.search(rf"(?<![a-z0-9]){re.escape(phrase)}(?![a-z0-9])", text) is not None


def _get_category_domain(normalized_category: str) -> Optional[str]:
    for domain_name, keywords in INDUSTRY_DOMAINS.items():
        for kw in keywords:
            if _phrase_in_text(kw, normalized_category):
                return domain_name
    return None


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


def _custom_niche_matches_text(norm_niche: str, text: str) -> bool:
    if not norm_niche or not text:
        return False
    if _phrase_in_text(norm_niche, text) or _phrase_in_text(text, norm_niche):
        return True
    sig_tokens = [
        t for t in norm_niche.split()
        if len(t) >= 4 and t not in _GENERIC_CUSTOM_NICHE_TOKENS
    ]
    if not sig_tokens:
        return False
    return any(_phrase_in_text(tok, text) for tok in sig_tokens)


def _has_core_coffee_name_signal(norm_name: str) -> bool:
    if not norm_name:
        return False
    return any(_phrase_in_text(sig, norm_name) for sig in _COFFEE_SHOP_CORE_NAME_SIGNALS)


def _find_competing_coffee_vertical(norm_text: str) -> Optional[Tuple[str, str]]:
    if not norm_text:
        return None
    for vertical, phrases in _COFFEE_SHOP_COMPETING_WEBSITE_VERTICALS:
        for phrase in phrases:
            if _phrase_in_text(phrase, norm_text):
                return vertical, phrase
    return None


def _evaluate_contradictory_evidence_for_allowed_category(
    canonical_niche: str,
    norm_category: str,
    norm_name: str,
    niche_domain: Optional[str],
    *,
    website_title: Optional[str] = None,
    website_description: Optional[str] = None,
    website_text: Optional[str] = None,
    secondary_categories: Optional[Sequence[str]] = None,
) -> Optional[Tuple[NicheRelevanceResult, str]]:
    raw_secondary = list(secondary_categories) if secondary_categories else []
    norm_secondary = [
        c for c in (normalize_category_string(x) for x in raw_secondary)
        if c and c != norm_category and c not in _GENERIC_CATEGORIES
    ]
    norm_title = normalize_category_string(website_title)
    norm_desc = normalize_category_string(
        " ".join(s for s in (website_description, website_text) if s)
    )
    norm_all_web = " ".join(s for s in (norm_title, norm_desc) if s).strip()

    if not norm_secondary and not norm_all_web:
        return None

    anti_matches = NICHE_CATEGORY_ANTI_MATCHES.get(canonical_niche)

    # 1. Secondary Google Maps categories check (universal across all niches)
    if norm_secondary:
        if anti_matches:
            for sec in norm_secondary:
                for anti in anti_matches:
                    if _phrase_in_text(anti, sec):
                        return "mismatch", f"secondary_category_anti_match:{anti}"

        if canonical_niche == "coffee_shop":
            strong_name_coffee = _has_core_coffee_name_signal(norm_name)
            strong_web_coffee = any(_phrase_in_text(sig, norm_all_web) for sig in _COFFEE_SHOP_STRONG_CONTENT_SIGNALS)
            weak_web_coffee = (
                not strong_web_coffee
                and (_phrase_in_text("coffee", norm_all_web) or _phrase_in_text("espresso", norm_all_web))
            )
            has_core_coffee = strong_name_coffee or strong_web_coffee

            for sec in norm_secondary:
                sec_domain = _get_category_domain(sec)
                if sec_domain and niche_domain and sec_domain != niche_domain and not has_core_coffee:
                    return "mismatch", f"secondary_category_domain_mismatch:{sec}"
                is_competing_rest = (
                    sec in _COFFEE_SHOP_COMPETING_SECONDARY_RESTAURANT
                    or any(_phrase_in_text(t, sec) for t in _COFFEE_SHOP_COMPETING_SECONDARY_RESTAURANT)
                )
                is_competing_bakery = (
                    sec in _COFFEE_SHOP_COMPETING_SECONDARY_SPECIALTY_BAKERY
                    or any(_phrase_in_text(t, sec) for t in _COFFEE_SHOP_COMPETING_SECONDARY_SPECIALTY_BAKERY)
                )
                if (is_competing_rest or is_competing_bakery) and not has_core_coffee:
                    if weak_web_coffee:
                        return "ambiguous", f"conflicting_vertical_secondary_category_with_weak_coffee:{sec}"
                    return "mismatch", f"secondary_category_contradicts_coffee_shop:{sec}"
        elif niche_domain:
            allowed_family = NICHE_ALLOWED_FAMILIES.get(canonical_niche)
            has_web_confirm = bool(
                allowed_family
                and norm_all_web
                and any(len(t) >= 4 and _phrase_in_text(t, norm_all_web) for t in allowed_family)
            )
            for sec in norm_secondary:
                sec_domain = _get_category_domain(sec)
                if sec_domain and sec_domain != niche_domain and not has_web_confirm:
                    return "mismatch", f"secondary_category_domain_mismatch:{sec}"

    # 2. Website title & description contradiction check
    if not norm_all_web:
        return None

    if canonical_niche == "coffee_shop":
        strong_name_coffee = _has_core_coffee_name_signal(norm_name)
        strong_web_coffee = any(_phrase_in_text(sig, norm_all_web) for sig in _COFFEE_SHOP_STRONG_CONTENT_SIGNALS)
        weak_web_coffee = (
            not strong_web_coffee
            and (_phrase_in_text("coffee", norm_all_web) or _phrase_in_text("espresso", norm_all_web))
        )
        has_core_coffee = strong_name_coffee or strong_web_coffee

        title_conflict = _find_competing_coffee_vertical(norm_title)
        desc_conflict = _find_competing_coffee_vertical(norm_desc)

        if (
            title_conflict
            and title_conflict[0] == "shopping_or_destination_venue"
            and not strong_web_coffee
            and not weak_web_coffee
        ):
            return "mismatch", f"website_title_contradicts_coffee_shop:{title_conflict[0]}:{title_conflict[1]}"

        if not has_core_coffee:
            if title_conflict:
                if weak_web_coffee:
                    return (
                        "ambiguous",
                        f"conflicting_vertical_in_title_with_weak_coffee_mention:{title_conflict[0]}:{title_conflict[1]}",
                    )
                return "mismatch", f"website_title_contradicts_coffee_shop:{title_conflict[0]}:{title_conflict[1]}"

            if desc_conflict and not weak_web_coffee:
                return "mismatch", f"website_description_contradicts_coffee_shop:{desc_conflict[0]}:{desc_conflict[1]}"

            if norm_title and not weak_web_coffee:
                title_domain = _get_category_domain(norm_title)
                if title_domain and niche_domain and title_domain != niche_domain:
                    return "mismatch", f"website_title_domain_mismatch:{title_domain}"
        return None

    # Universal cross-domain website title check for other canonical niches
    if norm_title and niche_domain:
        allowed_family = NICHE_ALLOWED_FAMILIES.get(canonical_niche)
        title_matches_own = bool(
            allowed_family and any(len(t) >= 4 and _phrase_in_text(t, norm_all_web) for t in allowed_family)
        )
        name_matches_own = bool(
            allowed_family and norm_name and any(len(t) >= 4 and _phrase_in_text(t, norm_name) for t in allowed_family)
        )
        title_domain = _get_category_domain(norm_title)
        if title_domain and title_domain != niche_domain and not title_matches_own and not name_matches_own:
            return "mismatch", f"website_title_domain_mismatch:{title_domain}"

    return None


def evaluate_niche_relevance(
    requested_niche: Optional[str],
    category: Optional[str],
    name: Optional[str] = None,
    *,
    website_title: Optional[str] = None,
    website_description: Optional[str] = None,
    website_text: Optional[str] = None,
    secondary_categories: Optional[Sequence[str]] = None,
) -> Tuple[NicheRelevanceResult, str]:
    """
    Evaluates whether a candidate business matches the requested niche.

    Returns (result, detail_reason) where result is 'match' | 'mismatch' | 'ambiguous'.
    """
    if not requested_niche or not requested_niche.strip():
        return "ambiguous", "missing_requested_niche"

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
                    secondary_categories=secondary_categories,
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

    canonical_niche = NICHE_ALIASES.get(norm_niche, norm_niche.replace(" ", "_"))
    norm_name = normalize_category_string(name)
    norm_category = normalize_category_string(category)
    allowed_family = NICHE_ALLOWED_FAMILIES.get(canonical_niche)
    anti_matches = NICHE_CATEGORY_ANTI_MATCHES.get(canonical_niche)
    niche_domain = _get_niche_domain(canonical_niche)
    context_text = normalize_category_string(
        " ".join(s for s in (website_title, website_description, website_text) if s)
    )

    # 1. Missing category -> check name or website context; otherwise ambiguous
    if not norm_category:
        if allowed_family and norm_name:
            if any(_phrase_in_text(term, norm_name) for term in allowed_family):
                return "match", "name_keyword_match_no_category"
        elif not allowed_family and norm_name and _custom_niche_matches_text(norm_niche, norm_name):
            return "match", "custom_niche_name_match_no_category"
        matched_ctx, mismatched_ctx, ctx_reason = _evaluate_website_context_signal(
            canonical_niche, allowed_family, niche_domain, context_text
        )
        if mismatched_ctx:
            return "mismatch", ctx_reason
        if matched_ctx:
            return "match", ctx_reason
        return "ambiguous", "missing_category"

    # 2. Generic category -> check name/website context; otherwise ambiguous
    if norm_category in _GENERIC_CATEGORIES:
        if allowed_family and norm_name:
            if any(_phrase_in_text(term, norm_name) for term in allowed_family):
                return "match", "name_keyword_match_generic_category"
        elif not allowed_family and norm_name and _custom_niche_matches_text(norm_niche, norm_name):
            return "match", "custom_niche_name_match_generic_category"
        matched_ctx, mismatched_ctx, ctx_reason = _evaluate_website_context_signal(
            canonical_niche, allowed_family, niche_domain, context_text
        )
        if mismatched_ctx:
            return "mismatch", ctx_reason
        if matched_ctx:
            return "match", ctx_reason
        return "ambiguous", "generic_category"

    # 3. Concrete, non-generic Google Maps category: reject explicit anti-matches first
    if anti_matches:
        for anti in anti_matches:
            if _phrase_in_text(anti, norm_category):
                return "mismatch", f"niche_anti_match:{anti}"

    # 4. Known canonical niche -> STRICT ALLOWLIST enforcement with
    #    contradictory secondary-category & website-context check
    if allowed_family:
        for allowed_term in allowed_family:
            if norm_category == allowed_term or _phrase_in_text(allowed_term, norm_category):
                contradiction = _evaluate_contradictory_evidence_for_allowed_category(
                    canonical_niche,
                    norm_category,
                    norm_name,
                    niche_domain,
                    website_title=website_title,
                    website_description=website_description,
                    website_text=website_text,
                    secondary_categories=secondary_categories,
                )
                if contradiction is not None:
                    return contradiction
                return "match", f"category_family_match:{allowed_term}"
        if _phrase_in_text(norm_niche, norm_category):
            contradiction = _evaluate_contradictory_evidence_for_allowed_category(
                canonical_niche,
                norm_category,
                norm_name,
                niche_domain,
                website_title=website_title,
                website_description=website_description,
                website_text=website_text,
                secondary_categories=secondary_categories,
            )
            if contradiction is not None:
                return contradiction
            return "match", "direct_niche_category_match"
        category_domain = _get_category_domain(norm_category)
        if niche_domain is not None and category_domain is not None and niche_domain != category_domain:
            return "mismatch", f"domain_mismatch:{niche_domain}_vs_{category_domain}"
        return "mismatch", f"category_not_in_niche_allowlist:{norm_category}"

    # 5. Custom / unlisted user niche -> direct phrase or significant-token match on category
    if _custom_niche_matches_text(norm_niche, norm_category):
        return "match", "custom_niche_category_match"

    category_domain = _get_category_domain(norm_category)
    if niche_domain is not None and category_domain is not None and niche_domain != category_domain:
        return "mismatch", f"domain_mismatch:{niche_domain}_vs_{category_domain}"

    return "mismatch", f"category_not_in_custom_niche:{norm_category}"
