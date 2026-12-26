/**
 * src/lib/nicheRelevance.ts
 *
 * Deterministic Niche & Category Relevance Evaluator (TypeScript mirror of
 * mast-lead-engine/opportunity_qualification/niche_relevance.py).
 *
 * Distinguishes:
 *   - Search configuration (requested niche / niches)
 *   - Business classification (actual source-provided Google Maps category)
 *
 * Evaluates whether a candidate business matches the requested niche(s):
 *   - "match"     -> CLEAR MATCH (PASS)
 *   - "mismatch"  -> CLEAR MISMATCH (REJECT before expensive enrichment)
 *   - "ambiguous" -> UNKNOWN / GENERIC (KEEP — conservative policy avoids false rejections)
 */

import { splitNicheQuery } from "./niches.js";

export type NicheRelevanceStatus = "match" | "mismatch" | "ambiguous";

export interface NicheRelevanceContext {
  websiteTitle?: string | null;
  websiteDescription?: string | null;
  websiteText?: string | null;
  description?: string | null;
}

export interface NicheRelevanceEvaluation {
  status: NicheRelevanceStatus;
  reason: string;
  matchedNiche?: string;
  /** True when evidence is genuinely uncertain and should be reviewed rather than treated as verified. */
  reviewRequired?: boolean;
}

const CLEAN_RE = /[_\-/,+&().'"|\\]+/g;
const SPACE_RE = /\s+/g;

export function normalizeCategoryString(text?: string | null): string {
  if (!text) return "";
  return text
    .replace(/=/g, " ")
    .replace(CLEAN_RE, " ")
    .replace(SPACE_RE, " ")
    .trim()
    .toLowerCase();
}

export const NICHE_ALLOWED_FAMILIES: Record<string, ReadonlySet<string>> = {
  coffee_shop: new Set([
    "coffee", "cafe", "café", "espresso", "roaster", "roasters", "roastery",
    "coffee roaster", "coffee roasters", "coffee shop", "coffee store",
    "coffee stand", "bakery cafe", "tea", "tea room", "tea house",
    "tea coffee", "donut", "doughnut", "bagel", "pastry",
    "breakfast", "internet cafe", "amenity cafe", "bubble tea",
    "كافيه", "مقهى", "cafeteria", "cafetería", "kaffeehaus", "kaffee", "kahve", "caffetteria",
  ]),
  bakery: new Set([
    "bakery", "pastry", "bakehouse", "patisserie", "cake", "cupcake",
    "donut", "doughnut", "bread", "shop bakery", "bakery cafe",
    "dessert", "pie", "cookie", "confectionery",
  ]),
  restaurant: new Set([
    "restaurant", "diner", "eatery", "bistro", "grill", "brasserie",
    "pizzeria", "steakhouse", "seafood", "taco", "burger", "noodle",
    "sushi", "ramen", "amenity restaurant", "food", "gastropub", "buffet",
    "cafe", "café", "bar grill", "sandwich", "deli", "brunch",
  ]),
  bar_lounge: new Set([
    "bar", "pub", "lounge", "cocktail", "tavern", "brewery", "taproom",
    "speakeasy", "wine bar", "beer bar", "amenity bar", "amenity pub",
    "nightclub", "gastropub",
  ]),
  dental: new Set([
    "dentist", "dental", "orthodontist", "periodontist", "endodontist",
    "oral surgeon", "teeth", "amenity dentist", "dental clinic", "dental office",
  ]),
  pharmacy: new Set([
    "pharmacy", "chemist", "drugstore", "apothecary", "amenity pharmacy", "dispensary",
  ]),
  medical_clinic: new Set([
    "medical", "clinic", "doctor", "physician", "health", "hospital",
    "pediatric", "urgent care", "amenity doctors", "amenity clinic", "healthcare",
  ]),
  chiropractic: new Set([
    "chiropractor", "chiropractic", "spine", "physical therapy", "physiotherapy",
  ]),
  optometry: new Set([
    "optometrist", "optometry", "eye care", "ophthalmologist", "optical", "eyewear",
  ]),
  veterinary: new Set([
    "veterinarian", "veterinary", "animal hospital", "vet", "pet clinic",
    "amenity veterinary", "pet care",
  ]),
  hair_salon: new Set([
    "hair salon", "hairdresser", "barbershop", "barber", "hair", "beauty salon",
    "hair stylist", "shop hairdresser", "salon", "hair care",
  ]),
  nail_salon: new Set([
    "nail salon", "nails", "manicure", "pedicure", "beauty salon", "nail spa",
  ]),
  spa_wellness: new Set([
    "spa", "day spa", "massage", "wellness", "massage therapist", "sauna",
    "facial", "beauty salon",
  ]),
  tattoo_studio: new Set([
    "tattoo", "tattoo shop", "tattoo artist", "body piercing", "piercing",
  ]),
  beauty_salon: new Set([
    "beauty salon", "hair salon", "nail salon", "spa", "day spa", "barbershop",
    "barber", "esthetics", "esthetician", "skincare", "waxing", "lash", "brow",
    "massage", "beauty",
  ]),
  home_services: new Set([
    "plumber", "plumbing", "electrician", "electrical", "hvac", "air conditioning",
    "heating", "cleaning", "house cleaning", "janitorial", "landscaping",
    "lawn care", "roofing", "general contractor", "handyman", "remodeling",
    "pest control", "appliance repair",
  ]),
  retail_store: new Set([
    "retail", "retail store", "boutique", "gift shop", "clothing store",
    "shoe store", "jewelry store", "bookstore", "book shop", "florist",
    "home goods store", "sporting goods store", "electronics store", "toy store",
    "antique store", "furniture store", "department store",
  ]),
  fitness: new Set([
    "gym", "fitness", "health club", "crossfit", "yoga", "pilates",
    "martial arts", "personal trainer", "boxing", "leisure fitness centre",
    "sports club", "training", "athletic club",
  ]),
  plumbing: new Set([
    "plumber", "plumbing", "drain", "sewer", "trade plumber", "plumbing contractor",
    "shop trade", "leak", "pipe",
  ]),
  electrician: new Set([
    "electrician", "electrical", "electrical contractor", "trade electrician",
  ]),
  hvac: new Set([
    "hvac", "air conditioning", "heating", "cooling", "furnace", "trade hvac",
  ]),
  auto_repair: new Set([
    "auto repair", "car repair", "mechanic", "auto service", "brake",
    "oil change", "transmission", "tire shop", "auto body", "car service",
    "amenity car repair", "shop car repair", "automotive",
  ]),
  landscaping: new Set([
    "landscaping", "lawn care", "gardener", "tree service", "landscape",
  ]),
  cleaning_service: new Set([
    "cleaning", "house cleaning", "janitorial", "maid service", "carpet cleaning",
  ]),
  construction: new Set([
    "construction", "general contractor", "builder", "remodeling", "roofing", "carpenter",
  ]),
  law_firm: new Set([
    "lawyer", "attorney", "law firm", "legal services", "office lawyer", "legal",
  ]),
  accounting: new Set([
    "accountant", "accounting", "cpa", "tax preparation", "bookkeeping", "office accountant",
  ]),
  real_estate: new Set([
    "real estate", "realtor", "real estate agency", "property management", "office estate agent",
  ]),
  florist: new Set([
    "florist", "flower shop", "flowers", "shop florist", "floral",
  ]),
  bookshop: new Set([
    "bookstore", "book shop", "books", "shop books",
  ]),
  photography: new Set([
    "photographer", "photography", "photo studio", "portrait",
  ]),
  coworking_space: new Set([
    "coworking", "coworking space", "shared workspace", "executive suite",
    "office space rental", "virtual office", "business center",
  ]),
  hotel: new Set([
    "hotel", "motel", "hostel", "resort", "inn", "bed breakfast", "lodging",
  ]),
  education: new Set([
    "school", "tutoring", "education center", "learning center", "academy",
    "music school", "language school", "training center",
  ]),
  logistics: new Set([
    "moving company", "logistics", "freight", "shipping", "courier",
    "self storage", "warehouse", "delivery service",
  ]),
};

export const NICHE_ALIASES: Record<string, string> = {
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
  "bar_lounge": "bar_lounge",
  "pub": "bar_lounge",
  "dentist": "dental",
  "dental": "dental",
  "dental clinic": "dental",
  "pharmacy": "pharmacy",
  "medical clinic": "medical_clinic",
  "medical": "medical_clinic",
  "doctor": "medical_clinic",
  "chiropractic": "chiropractic",
  "chiropractic clinic": "chiropractic",
  "chiropractor": "chiropractic",
  "optometry": "optometry",
  "optometry clinic": "optometry",
  "optometrist": "optometry",
  "veterinary": "veterinary",
  "veterinary clinic": "veterinary",
  "vet": "veterinary",
  "hair salon": "hair_salon",
  "barbershop": "hair_salon",
  "hair": "hair_salon",
  "beauty": "beauty_salon",
  "beauty salon": "beauty_salon",
  "nail salon": "nail_salon",
  "spa": "spa_wellness",
  "spa wellness": "spa_wellness",
  "spa and wellness": "spa_wellness",
  "tattoo": "tattoo_studio",
  "tattoo studio": "tattoo_studio",
  "home services": "home_services",
  "home service": "home_services",
  "retail": "retail_store",
  "retail store": "retail_store",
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
  "hvac company": "hvac",
  "auto repair": "auto_repair",
  "mechanic": "auto_repair",
  "landscaping": "landscaping",
  "cleaning service": "cleaning_service",
  "construction": "construction",
  "construction company": "construction",
  "law firm": "law_firm",
  "lawyer": "law_firm",
  "accounting": "accounting",
  "accounting firm": "accounting",
  "cpa": "accounting",
  "real estate": "real_estate",
  "florist": "florist",
  "bookshop": "bookshop",
  "photography": "photography",
  "photography studio": "photography",
  "coworking space": "coworking_space",
  "coworking": "coworking_space",
  "hotel": "hotel",
  "education center": "education",
  "tutoring": "education",
  "music school": "education",
  "moving company": "logistics",
  "logistics company": "logistics",
};

export const INDUSTRY_DOMAINS: Record<string, ReadonlySet<string>> = {
  food_and_beverage: new Set([
    "coffee", "cafe", "café", "espresso", "roaster", "bakery", "restaurant",
    "diner", "bistro", "pizzeria", "bar", "pub", "tavern", "brewery",
    "taproom", "eatery", "pastry", "donut", "bagel", "patisserie", "sandwich",
    "deli", "brunch",
  ]),
  medical_and_health: new Set([
    "pharmacy", "chemist", "drugstore", "dentist", "dental", "orthodontist",
    "doctor", "physician", "medical", "clinic", "hospital", "chiropractor",
    "optometrist", "optometry", "apothecary",
  ]),
  beauty_and_grooming: new Set([
    "hair salon", "hairdresser", "barbershop", "barber", "nail salon",
    "nails", "spa", "day spa", "tattoo", "massage", "beauty salon", "esthetician",
  ]),
  fitness_and_sports: new Set([
    "gym", "fitness", "health club", "crossfit", "yoga", "pilates",
    "martial arts", "personal trainer", "boxing", "athletic club",
  ]),
  automotive_and_mechanical: new Set([
    "auto repair", "car repair", "mechanic", "auto parts", "mechanical parts",
    "car dealer", "car wash", "auto body", "tire shop", "oil change",
    "brake shop", "transmission", "automotive",
  ]),
  construction_and_trades: new Set([
    "plumber", "plumbing", "electrician", "hvac", "roofing", "general contractor",
    "carpenter", "landscaping", "masonry",
  ]),
  legal_and_financial: new Set([
    "lawyer", "attorney", "law firm", "legal services", "accountant", "accounting",
    "cpa", "tax preparation", "bank", "mortgage broker", "insurance agency",
  ]),
  real_estate_and_housing: new Set([
    "real estate agency", "real estate agent", "realtor", "property management",
    "apartment building", "apartment complex", "condominium complex",
    "housing complex", "residential building", "student housing center",
    "furnished apartment building", "apartment rental agency",
  ]),
  veterinary_and_pets: new Set([
    "veterinarian", "veterinary", "animal hospital", "pet store", "dog groomer",
  ]),
  civic_and_education: new Set([
    "library", "public library", "school", "elementary school", "middle school",
    "high school", "university", "college", "museum", "cultural center",
    "government office", "city hall", "post office", "courthouse",
    "community center", "church", "place of worship", "religious organization",
    "fire station", "police department", "non profit organization", "nonprofit organization",
  ]),
  kids_and_entertainment: new Set([
    "indoor playground", "playground", "children s amusement center",
    "childrens amusement center", "amusement center", "amusement park",
    "arcade", "bowling alley", "movie theater", "cinema", "trampoline park",
    "laser tag", "escape room", "day care center", "daycare", "preschool",
    "child care agency", "youth center", "theme park", "water park",
    "miniature golf", "video arcade", "live music venue", "music venue",
    "concert hall", "comedy club",
  ]),
  personal_and_home_services: new Set([
    "laundromat", "laundry", "laundry service", "wash and fold",
    "dry cleaner", "dry cleaning", "tailor", "alterations",
    "shoe repair", "locksmith", "pest control",
  ]),
  coworking_and_office: new Set([
    "coworking space", "coworking", "executive suite", "office space rental",
    "virtual office", "business center", "corporate office", "shared workspace",
    "conference center", "mercantile development", "print shop", "copy shop",
    "commercial printer",
  ]),
  lodging_and_travel: new Set([
    "hotel", "motel", "hostel", "resort", "travel agency", "tour operator",
  ]),
  storage_and_logistics: new Set([
    "self storage", "moving company", "warehouse", "shipping service",
    "courier service", "freight forwarding", "logistics service",
  ]),
  retail_and_shopping: new Set([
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
  ]),
  creative_and_media: new Set([
    "photography studio", "photo studio", "photographer", "portrait studio",
    "wedding photographer", "commercial photographer", "video production service",
    "recording studio", "art studio", "art gallery", "gallery",
    "design agency", "creative studio", "photo lab", "film lab",
    "photo printing service", "camera store",
  ]),
  clubs_and_venues: new Set([
    "social club", "members club", "private club", "country club",
    "yacht club", "event venue", "banquet hall", "wedding venue",
    "conference center", "community center",
    "adult entertainment club", "adult entertainment", "gentlemen s club",
    "gentlemens club", "strip club", "cabaret", "hookah bar", "hookah lounge",
  ]),
  public_landmarks_and_transit: new Set([
    "park", "city park", "state park", "national park", "dog park", "skatepark",
    "fishing pier", "pier", "monument", "memorial", "cemetery",
    "parking lot", "parking garage", "bus stop", "subway station",
    "train station", "transit station", "airport", "bridge", "beach",
    "hiking area", "nature preserve", "scenic spot", "tourist attraction",
    "historical landmark", "wildlife refuge", "campground", "marina",
  ]),
};

const COFFEE_SHOP_EXCLUDED_CATEGORIES: readonly string[] = [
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
];

// Concrete non-generic Maps category suffixes that indicate a distinct typed
// business vertical (e.g. "Asian household goods store", "Laundry service",
// "Adult entertainment club") rather than a generic placeholder.
const SPECIFIC_CATEGORY_SUFFIX_RE =
  /\b(?:store|shop|club|service|services|clinic|agency|studio|salon|center|centre|market|bar|restaurant|lounge|museum|theater|theatre|cinema|school|academy|hospital|dealer|dealership|repair|contractor|office|warehouse|storage)$/;

const COFFEE_SHOP_STRONG_CONTENT_SIGNALS: readonly string[] = [
  "coffee shop", "espresso bar", "specialty coffee", "coffee roaster",
  "coffee roasters", "roastery", "pour over", "cappuccino", "latte",
  "cold brew", "matcha latte", "cafe menu", "espresso drinks", "artisan coffee",
];

const GENERIC_CATEGORIES = new Set([
  "point of interest", "establishment", "store", "commercial", "business",
  "shop", "service", "office", "facility", "venue", "place", "location",
  "building", "organization", "company", "retail",
]);

function getNicheDomain(canonicalNiche: string): string | null {
  if (["coffee_shop", "bakery", "restaurant", "bar_lounge"].includes(canonicalNiche)) return "food_and_beverage";
  if (["dental", "pharmacy", "medical_clinic", "chiropractic", "optometry"].includes(canonicalNiche)) return "medical_and_health";
  if (["hair_salon", "nail_salon", "spa_wellness", "tattoo_studio", "beauty_salon"].includes(canonicalNiche)) return "beauty_and_grooming";
  if (canonicalNiche === "fitness") return "fitness_and_sports";
  if (canonicalNiche === "auto_repair") return "automotive_and_mechanical";
  if (["plumbing", "electrician", "hvac", "construction", "landscaping", "cleaning_service", "home_services"].includes(canonicalNiche)) return "construction_and_trades";
  if (["retail_store", "florist", "bookshop"].includes(canonicalNiche)) return "retail_and_shopping";
  if (["law_firm", "accounting"].includes(canonicalNiche)) return "legal_and_financial";
  if (canonicalNiche === "real_estate") return "real_estate_and_housing";
  if (canonicalNiche === "veterinary") return "veterinary_and_pets";
  if (canonicalNiche === "coworking_space") return "coworking_and_office";
  if (canonicalNiche === "hotel") return "lodging_and_travel";
  if (canonicalNiche === "education") return "civic_and_education";
  if (canonicalNiche === "logistics") return "storage_and_logistics";
  if (canonicalNiche === "photography") return "creative_and_media";
  return null;
}

function phraseInText(phrase: string, text: string): boolean {
  if (!phrase || !text) return false;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(text);
}

function getCategoryDomain(normalizedCategory: string): string | null {
  for (const [domainName, keywords] of Object.entries(INDUSTRY_DOMAINS)) {
    for (const kw of keywords) {
      if (phraseInText(kw, normalizedCategory)) {
        return domainName;
      }
    }
  }
  return null;
}

function buildNormalizedContextText(context?: NicheRelevanceContext | null): string {
  if (!context) return "";
  return normalizeCategoryString(
    [context.websiteTitle, context.websiteDescription, context.description, context.websiteText]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .join(" "),
  );
}

function evaluateWebsiteContextSignal(
  canonicalNiche: string,
  allowedFamily: ReadonlySet<string> | undefined,
  nicheDomain: string | null,
  contextText: string,
): { matched: boolean; mismatched: boolean; reason: string } {
  if (!contextText) return { matched: false, mismatched: false, reason: "" };

  if (canonicalNiche === "coffee_shop") {
    const coffeeHits = COFFEE_SHOP_STRONG_CONTENT_SIGNALS.filter((sig) => phraseInText(sig, contextText));
    const ctxDomain = getCategoryDomain(contextText);
    if (ctxDomain && nicheDomain && ctxDomain !== nicheDomain && coffeeHits.length === 0) {
      return { matched: false, mismatched: true, reason: `website_content_domain_mismatch:${ctxDomain}` };
    }
    if (coffeeHits.length >= 1) {
      return { matched: true, mismatched: false, reason: `website_content_niche_match:${coffeeHits[0]}` };
    }
    return { matched: false, mismatched: false, reason: "" };
  }

  if (allowedFamily) {
    for (const term of allowedFamily) {
      if (term.length >= 4 && phraseInText(term, contextText)) {
        return { matched: true, mismatched: false, reason: `website_content_niche_match:${term}` };
      }
    }
  }
  const ctxDomain = getCategoryDomain(contextText);
  if (ctxDomain && nicheDomain && ctxDomain !== nicheDomain) {
    return { matched: false, mismatched: true, reason: `website_content_domain_mismatch:${ctxDomain}` };
  }
  return { matched: false, mismatched: false, reason: "" };
}

function evaluateSingleNiche(
  requestedNiche: string,
  category?: string | null,
  name?: string | null,
  context?: NicheRelevanceContext | null,
): NicheRelevanceEvaluation {
  const normNiche = normalizeCategoryString(requestedNiche);
  if (!normNiche) return { status: "ambiguous", reason: "empty_requested_niche", reviewRequired: true };

  const canonicalNiche = NICHE_ALIASES[normNiche] ?? normNiche.replace(/\s+/g, "_");
  const normCategory = normalizeCategoryString(category);
  const normName = normalizeCategoryString(name);
  const allowedFamily = NICHE_ALLOWED_FAMILIES[canonicalNiche];
  const nicheDomain = getNicheDomain(canonicalNiche);
  const contextText = buildNormalizedContextText(context);

  if (!normCategory) {
    if (allowedFamily && normName) {
      for (const term of allowedFamily) {
        if (phraseInText(term, normName)) {
          return { status: "match", reason: "name_keyword_match_no_category", matchedNiche: requestedNiche };
        }
      }
    }
    const ctxEval = evaluateWebsiteContextSignal(canonicalNiche, allowedFamily, nicheDomain, contextText);
    if (ctxEval.mismatched) return { status: "mismatch", reason: ctxEval.reason };
    if (ctxEval.matched) return { status: "match", reason: ctxEval.reason, matchedNiche: requestedNiche };
    return { status: "ambiguous", reason: "missing_category", reviewRequired: true };
  }

  if (GENERIC_CATEGORIES.has(normCategory)) {
    const ctxEval = evaluateWebsiteContextSignal(canonicalNiche, allowedFamily, nicheDomain, contextText);
    if (ctxEval.mismatched) return { status: "mismatch", reason: ctxEval.reason };
    if (ctxEval.matched) return { status: "match", reason: ctxEval.reason, matchedNiche: requestedNiche };
    return { status: "ambiguous", reason: "generic_category", reviewRequired: true };
  }

  const isExplicitCoffeeExclusion =
    canonicalNiche === "coffee_shop" &&
    COFFEE_SHOP_EXCLUDED_CATEGORIES.some((excl) => excl === normCategory);

  if (allowedFamily) {
    for (const allowedTerm of allowedFamily) {
      if (
        phraseInText(allowedTerm, normCategory) ||
        (!isExplicitCoffeeExclusion && phraseInText(normCategory, allowedTerm))
      ) {
        return { status: "match", reason: `category_family_match:${allowedTerm}`, matchedNiche: requestedNiche };
      }
    }
  }

  if (phraseInText(normNiche, normCategory) || phraseInText(normCategory, normNiche)) {
    return { status: "match", reason: "direct_niche_category_match", matchedNiche: requestedNiche };
  }

  // Structural fix: check disjoint industry domains BEFORE name fallback so
  // e.g. "Optometric Cafe" (Optometrist), "The Laundry Cafe" (Laundromat),
  // "Laundry Bar" (Laundry service), "Highland Park Wine" (Wine store),
  // "Daiso" (Asian household goods store), "Plan B Gentlemen's Club" (Adult
  // entertainment club), or "Cafe Wha?" (Live music venue) NEVER override
  // their true disjoint Google Maps primary category.
  const categoryDomain = getCategoryDomain(normCategory);

  if (nicheDomain !== null && categoryDomain !== null && nicheDomain !== categoryDomain) {
    return { status: "mismatch", reason: `domain_mismatch:${nicheDomain}_vs_${categoryDomain}` };
  }

  if (canonicalNiche === "coffee_shop") {
    const strongCoffeeNameTokens = [
      "coffee", "coffee shop", "coffeehouse", "coffee house", "coffee bar",
      "espresso", "espresso bar", "roaster", "roasters", "roastery",
    ];
    for (const excl of COFFEE_SHOP_EXCLUDED_CATEGORIES) {
      if (phraseInText(excl, normCategory)) {
        const hasStrongCoffeeName =
          Boolean(normName) && strongCoffeeNameTokens.some((term) => phraseInText(term, normName));
        if (!hasStrongCoffeeName) {
          return { status: "mismatch", reason: `coffee_shop_excluded_category:${excl}` };
        }
      }
    }
  }

  if (allowedFamily && normName) {
    for (const term of allowedFamily) {
      if (phraseInText(term, normName)) {
        return { status: "match", reason: "name_keyword_fallback_match", matchedNiche: requestedNiche };
      }
    }
  }

  // Check website title/description/content when available before falling back.
  const ctxEval = evaluateWebsiteContextSignal(canonicalNiche, allowedFamily, nicheDomain, contextText);
  if (ctxEval.mismatched) {
    return { status: "mismatch", reason: ctxEval.reason };
  }
  if (ctxEval.matched) {
    return { status: "match", reason: ctxEval.reason, matchedNiche: requestedNiche };
  }

  // Concrete typed vertical categories (e.g. "Asian household goods store",
  // "Laundry service", "Adult entertainment club", "Wine store") that do NOT
  // belong to the requested niche's allowed family and have zero name/website
  // match should be rejected rather than silently failing open.
  if (allowedFamily && SPECIFIC_CATEGORY_SUFFIX_RE.test(normCategory)) {
    return { status: "mismatch", reason: `unmatched_typed_category:${normCategory}` };
  }

  return { status: "ambiguous", reason: `unclassified_category:${normCategory}`, reviewRequired: true };
}

/**
 * Evaluates whether a business matches a single or comma-separated multi-niche
 * search configuration.
 *
 * For multi-niche searches (OR semantics):
 *   - Returns "match" if ANY requested niche matches.
 *   - Returns "mismatch" only if ALL requested niches clearly mismatch.
 *   - Otherwise returns "ambiguous" with `reviewRequired: true`.
 */
export function evaluateNicheRelevance(
  requestedNiche?: string | null,
  category?: string | null,
  name?: string | null,
  context?: NicheRelevanceContext | null,
): NicheRelevanceEvaluation {
  if (!requestedNiche || !requestedNiche.trim()) {
    return { status: "ambiguous", reason: "missing_requested_niche", reviewRequired: true };
  }

  const parts = splitNicheQuery(requestedNiche);
  if (parts.length === 0) {
    return { status: "ambiguous", reason: "empty_requested_niche", reviewRequired: true };
  }

  if (parts.length === 1) {
    return evaluateSingleNiche(parts[0], category, name, context);
  }

  const evaluations = parts.map((p) => evaluateSingleNiche(p, category, name, context));
  const match = evaluations.find((e) => e.status === "match");
  if (match) return match;

  if (evaluations.every((e) => e.status === "mismatch")) {
    return evaluations[0];
  }

  return evaluations.find((e) => e.status === "ambiguous") ?? evaluations[0];
}

/**
 * Normalizes a source-provided Google Maps business category for storage/export.
 * Preserves the original human-readable capitalization while trimming whitespace.
 */
export function normalizeBusinessCategory(category?: unknown): string | null {
  if (typeof category !== "string") return null;
  const trimmed = category.trim();
  return trimmed.length > 0 ? trimmed : null;
}
