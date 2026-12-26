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
 * Universal Strict Niche Purity Policy:
 *   - When a business has a concrete, non-generic Google Maps category, it MUST
 *     match the requested niche's pure category allowlist (and not hit a
 *     supply/wholesale/equipment/lab/school anti-match). Unrecognized concrete
 *     categories (e.g., "Botanical garden", "Distillery", "Dinner theater",
 *     "Caterer", "Natural goods store", "Breakfast restaurant" for Coffee Shop;
 *     or "Dental laboratory" / "Optometrist" for Dentist) are rejected
 *     immediately as "mismatch" — including at 0ms pre-click in Maps discovery.
 *   - Business names and website text NEVER override a concrete mismatched
 *     Google Maps category (so a "Dinner theater" named "Watson's Mystery Cafe"
 *     cannot bypass category verification).
 *   - Missing or generic categories ("Establishment", "Point of interest", etc.)
 *     fall back to name/website context, and return "ambiguous" only when no
 *     definitive signal is available.
 */

import { splitNicheQuery } from "./niches.js";

export type NicheRelevanceStatus = "match" | "mismatch" | "ambiguous";

export interface NicheRelevanceContext {
  websiteTitle?: string | null;
  websiteDescription?: string | null;
  websiteText?: string | null;
  description?: string | null;
  secondaryCategories?: readonly string[] | null;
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

/**
 * Pure, niche-specific category allowlists covering every niche in MAST's
 * catalog (`src/routes/dashboard.leads.tsx` & `src/lib/lead-workspace.ts`).
 *
 * Every entry is matched with word-boundary phrase matching against the
 * candidate's normalized Google Maps category (forward match: term inside
 * category, or exact match). Keep entries tightly scoped to true businesses
 * in that exact vertical — never mix adjacent verticals (e.g. no breakfast
 * diners or bakeries in `coffee_shop`; no nail salons in `hair_salon`; no
 * physical therapists in `chiropractic`).
 */
export const NICHE_ALLOWED_FAMILIES: Record<string, ReadonlySet<string>> = {
  // ── Food & Beverage ──────────────────────────────────────────────────────
  coffee_shop: new Set([
    "coffee shop", "cafe", "café", "espresso bar", "coffee roasters",
    "coffee roaster", "coffee roastery", "roastery", "coffee stand",
    "coffee store", "coffeehouse", "coffee house", "coffee bar",
    "cat cafe", "internet cafe", "amenity cafe",
    "كافيه", "مقهى", "cafeteria", "cafetería", "kaffeehaus", "kaffee", "kahve", "caffetteria",
  ]),
  bakery: new Set([
    "bakery", "pastry shop", "bakehouse", "patisserie", "cake shop", "cupcake shop",
    "donut shop", "doughnut shop", "bagel shop", "bread", "shop bakery",
    "bakery cafe", "dessert shop", "pie shop", "cookie shop", "confectionery",
    "wedding bakery", "gluten free bakery", "french bakery", "chinese bakery",
  ]),
  restaurant: new Set([
    "restaurant", "diner", "eatery", "bistro", "grill", "brasserie",
    "pizzeria", "steakhouse", "steak house", "seafood", "taco", "hamburger",
    "burger", "noodle", "sushi", "ramen", "amenity restaurant", "gastropub",
    "buffet", "bar grill", "bar and grill", "sandwich shop", "deli",
    "delicatessen", "brunch", "tapas", "trattoria", "osteria", "izakaya",
    "bbq", "barbecue", "chophouse", "cantina", "taqueria", "rotisserie",
  ]),
  bar_lounge: new Set([
    "bar", "pub", "lounge", "cocktail bar", "cocktail lounge", "tavern",
    "brewery", "brewpub", "taproom", "speakeasy", "wine bar", "beer bar",
    "beer garden", "sports bar", "karaoke bar", "irish pub", "gastropub",
    "nightclub", "night club", "amenity bar", "amenity pub", "cider bar",
    "hookah bar", "hookah lounge", "tiki bar", "dive bar", "piano bar",
  ]),
  catering: new Set([
    "caterer", "catering", "catering service", "mobile caterer",
    "event catering", "food catering",
  ]),
  food_truck: new Set([
    "food truck", "mobile food", "food cart", "food stand", "street food",
  ]),

  // ── Medical, Dental & Healthcare ─────────────────────────────────────────
  dental: new Set([
    "dentist", "cosmetic dentist", "pediatric dentist", "dental clinic",
    "dental office", "emergency dental", "dental implants", "dental hygienist",
    "dental radiology", "denture care", "orthodontist", "periodontist",
    "endodontist", "prosthodontist", "oral surgeon", "maxillofacial surgeon",
    "oral and maxillofacial surgeon", "amenity dentist",
  ]),
  pharmacy: new Set([
    "pharmacy", "chemist", "drugstore", "apothecary", "amenity pharmacy",
    "compounding pharmacy",
  ]),
  medical_clinic: new Set([
    "medical clinic", "medical center", "medical office", "medical group",
    "health clinic", "doctor", "physician", "family practice", "general practitioner",
    "internal medicine", "internist", "urgent care", "walk in clinic",
    "pediatrician", "pediatric clinic", "primary care", "hospital",
    "outpatient clinic", "community health", "dermatologist", "cardiologist",
    "obstetrician", "gynecologist", "orthopedic clinic", "fertility clinic",
    "amenity doctors", "amenity clinic",
  ]),
  chiropractic: new Set([
    "chiropractor", "chiropractic", "chiropractic clinic", "spine clinic",
  ]),
  physical_therapy: new Set([
    "physical therapist", "physical therapy", "physiotherapist", "physiotherapy",
    "physical rehabilitation", "rehabilitation center", "sports medicine",
    "occupational therapist", "kinesiologist",
  ]),
  optometry: new Set([
    "optometrist", "optometry", "optometry clinic", "eye care",
    "ophthalmologist", "ophthalmology", "optician", "optical", "vision center",
  ]),
  psychotherapy: new Set([
    "psychotherapist", "psychotherapy", "psychologist", "psychiatrist",
    "counselor", "counsellor", "mental health", "family counselor",
    "marriage counselor", "therapist", "behavioral health", "psychoanalyst",
  ]),
  veterinary: new Set([
    "veterinarian", "veterinary", "veterinary clinic", "veterinary care",
    "animal hospital", "vet", "pet clinic", "emergency veterinarian",
    "amenity veterinary",
  ]),
  pet_services: new Set([
    "pet groomer", "dog groomer", "pet grooming", "pet boarding", "dog day care",
    "dog daycare", "kennel", "pet sitter", "dog walker", "dog trainer",
    "pet trainer", "pet care", "pet store", "pet supply",
  ]),

  // ── Beauty, Grooming & Wellness ──────────────────────────────────────────
  hair_salon: new Set([
    "hair salon", "hairdresser", "hair stylist", "hair studio", "hair care",
    "hair coloring", "hair extension", "blow dry bar", "unisex hairdresser",
    "shop hairdresser",
  ]),
  barbershop: new Set([
    "barbershop", "barber shop", "barber", "mens hairdresser",
  ]),
  nail_salon: new Set([
    "nail salon", "nail spa", "nail bar", "manicure", "pedicure", "nail art",
  ]),
  spa_wellness: new Set([
    "spa", "day spa", "medical spa", "med spa", "massage", "massage spa",
    "massage therapist", "wellness center", "wellness program", "health spa",
    "facial spa", "sauna", "hammam", "float spa", "thai massage", "foot massage",
    "aromatherapy", "reflexologist",
  ]),
  beauty_salon: new Set([
    "beauty salon", "beauty parlor", "beauty parlour", "esthetician",
    "esthetics", "skincare clinic", "skin care clinic", "facial spa",
    "waxing", "eyelash salon", "lash salon", "eyebrow bar", "brow bar",
    "makeup artist", "permanent make up", "cosmetic", "med spa", "medical spa",
  ]),
  tattoo_studio: new Set([
    "tattoo", "tattoo shop", "tattoo studio", "tattoo artist", "tattoo parlor",
    "body piercing", "piercing shop",
  ]),

  // ── Fitness & Sports ─────────────────────────────────────────────────────
  fitness: new Set([
    "gym", "fitness center", "fitness studio", "fitness", "health club",
    "crossfit", "yoga", "yoga studio", "pilates", "pilates studio", "martial arts",
    "personal trainer", "boxing gym", "boxing club", "athletic club",
    "cycling studio", "spin studio", "boot camp", "leisure fitness centre",
    "sports club", "rock climbing gym", "gymnastics", "weightlifting",
  ]),
  yoga_studio: new Set([
    "yoga studio", "yoga", "yoga instructor", "yoga retreat", "bikram yoga",
    "hot yoga",
  ]),
  pilates_studio: new Set([
    "pilates studio", "pilates",
  ]),
  crossfit: new Set([
    "crossfit", "crossfit box",
  ]),
  personal_trainer: new Set([
    "personal trainer", "fitness coach", "physical fitness program",
  ]),
  sports_club: new Set([
    "sports club", "athletic club", "tennis club", "golf club", "country club",
    "swim club", "racquet club", "soccer club", "basketball club", "rowing club",
    "cycling club", "fitness center", "sports complex",
  ]),

  // ── Home Services & Trades ───────────────────────────────────────────────
  home_services: new Set([
    "plumber", "plumbing", "electrician", "electrical contractor", "hvac",
    "air conditioning", "heating contractor", "cleaning service", "house cleaning",
    "janitorial", "landscaping", "landscaper", "lawn care", "roofing",
    "general contractor", "handyman", "remodeling", "pest control",
    "appliance repair", "garage door", "locksmith", "window cleaning",
    "gutter cleaning", "pressure washing", "painting", "painter",
  ]),
  home_improvement: new Set([
    "remodeler", "remodeling", "kitchen remodeler", "bathroom remodeler",
    "home builder", "general contractor", "handyman", "flooring contractor",
    "cabinet maker", "countertop", "window installation", "siding contractor",
    "deck builder", "interior construction", "painter", "painting",
    "home improvement",
  ]),
  plumbing: new Set([
    "plumber", "plumbing", "plumbing contractor", "drainage service",
    "septic", "water heater", "trade plumber",
  ]),
  electrician: new Set([
    "electrician", "electrical contractor", "electrical installation",
    "electrical repair", "electrical engineer", "trade electrician",
  ]),
  hvac: new Set([
    "hvac", "hvac contractor", "air conditioning", "heating contractor",
    "furnace repair", "cooling", "mechanical contractor", "trade hvac",
  ]),
  roofing: new Set([
    "roofing contractor", "roofing", "roofer", "roof repair",
  ]),
  landscaping: new Set([
    "landscaping", "landscaper", "landscape designer", "landscape architect",
    "lawn care", "gardener", "tree service", "irrigation",
  ]),
  cleaning_service: new Set([
    "cleaning service", "house cleaning", "janitorial", "maid service",
    "carpet cleaning", "commercial cleaning", "window cleaning",
    "upholstery cleaning", "pressure washing", "cleaners",
  ]),
  construction: new Set([
    "construction", "construction company", "general contractor", "builder",
    "home builder", "remodeling", "remodeler", "roofing contractor",
    "carpenter", "civil engineer", "excavating contractor", "masonry contractor",
    "concrete contractor", "demolition contractor", "steel construction",
  ]),
  repair_services: new Set([
    "repair service", "appliance repair", "computer repair", "phone repair",
    "mobile phone repair", "electronics repair", "watch repair", "shoe repair",
    "bicycle repair", "small engine repair", "handyman", "auto repair",
  ]),
  local_services: new Set([
    "plumber", "electrician", "hvac", "locksmith", "handyman", "cleaning service",
    "landscaping", "roofing", "pest control", "appliance repair", "auto repair",
    "moving company", "tailor", "dry cleaner", "laundromat", "notary",
    "print shop", "repair service",
  ]),

  // ── Automotive ───────────────────────────────────────────────────────────
  auto_repair: new Set([
    "auto repair", "car repair", "mechanic", "auto service", "auto body",
    "auto electrical", "brake shop", "oil change", "transmission shop",
    "tire shop", "muffler shop", "auto glass", "auto tune up",
    "wheel alignment", "automotive repair", "car inspection", "smog inspection",
    "amenity car repair", "shop car repair",
  ]),
  auto_dealership: new Set([
    "car dealer", "auto dealership", "used car dealer", "motor vehicle dealer",
    "truck dealer", "motorcycle dealer", "auto broker", "dealership",
  ]),
  car_detailing: new Set([
    "car detailing", "auto detailing", "car wash", "auto window tinting",
    "vehicle wrapping",
  ]),

  // ── Professional, Legal & Financial ──────────────────────────────────────
  law_firm: new Set([
    "lawyer", "attorney", "law firm", "legal services", "office lawyer",
    "criminal justice attorney", "family law", "personal injury attorney",
    "immigration attorney", "real estate attorney", "estate planning attorney",
    "divorce lawyer", "employment attorney", "trial attorney", "patent attorney",
    "bankruptcy attorney", "tax attorney", "corporate lawyer", "law office",
  ]),
  accounting: new Set([
    "accountant", "accounting", "accounting firm", "certified public accountant",
    "cpa", "tax preparation", "bookkeeping", "chartered accountant",
    "office accountant", "auditor", "payroll service",
  ]),
  tax_services: new Set([
    "tax preparation", "tax consultant", "tax attorney", "tax service",
    "accountant", "accounting", "cpa", "bookkeeping",
  ]),
  financial_advisor: new Set([
    "financial planner", "financial consultant", "financial advisor",
    "investment service", "wealth management", "asset management",
    "financial institution", "investment company", "retirement planning",
  ]),
  insurance_agency: new Set([
    "insurance agency", "insurance broker", "insurance company",
    "auto insurance", "home insurance", "life insurance", "health insurance",
    "commercial insurance", "renters insurance",
  ]),
  mortgage_broker: new Set([
    "mortgage broker", "mortgage lender", "loan agency", "home loan",
    "mortgage",
  ]),
  real_estate: new Set([
    "real estate", "real estate agency", "real estate agent", "realtor",
    "real estate consultant", "real estate developer", "commercial real estate",
    "property management", "office estate agent",
  ]),
  property_management: new Set([
    "property management", "property manager", "real estate rental",
    "apartment rental agency", "vacation home rental", "condominium rental",
  ]),
  consulting_firm: new Set([
    "consultant", "consulting", "business management consultant",
    "management consulting", "business consultant", "strategy consultant",
    "business development service", "advisory",
  ]),
  hr_consulting: new Set([
    "human resource consulting", "hr consulting", "human resources",
    "recruiter", "employment agency", "staffing agency", "payroll service",
  ]),
  recruitment_agency: new Set([
    "recruiter", "recruitment", "employment agency", "staffing agency",
    "temp agency", "executive search", "talent agency", "employment center",
  ]),

  // ── Creative, Digital & Media ────────────────────────────────────────────
  photography: new Set([
    "photographer", "photography", "photography studio", "photo studio",
    "wedding photographer", "portrait studio", "commercial photographer",
    "aerial photographer",
  ]),
  video_production: new Set([
    "video production", "videographer", "film production", "media company",
    "animation studio", "post production", "video editing",
  ]),
  architecture: new Set([
    "architect", "architecture", "architecture firm", "architectural designer",
    "landscape architect", "building designer",
  ]),
  interior_design: new Set([
    "interior designer", "interior design", "interior decorator",
    "interior architectural office", "kitchen designer",
  ]),
  branding_studio: new Set([
    "branding", "design agency", "graphic designer", "creative agency",
    "advertising agency", "marketing agency",
  ]),
  advertising_agency: new Set([
    "advertising agency", "ad agency", "marketing agency", "media agency",
    "creative agency", "digital marketing", "branding",
  ]),
  marketing_agency: new Set([
    "marketing agency", "marketing consultant", "internet marketing",
    "digital marketing", "advertising agency", "social media agency",
    "seo", "media company", "branding",
  ]),
  pr_agency: new Set([
    "public relations", "pr agency", "communications", "media relations",
    "marketing agency",
  ]),
  web_design_agency: new Set([
    "website designer", "web designer", "web design", "web developer",
    "software company", "internet marketing", "design agency", "digital agency",
  ]),
  software_agency: new Set([
    "software company", "software developer", "software engineering",
    "computer consultant", "it services", "app developer", "web developer",
    "technology company",
  ]),
  it_services: new Set([
    "computer support", "it services", "computer consultant",
    "information technology", "managed service", "computer security",
    "network", "data recovery", "software company", "computer repair",
  ]),
  print_shop: new Set([
    "print shop", "commercial printer", "digital printer", "screen printer",
    "copy shop", "printing", "sign shop", "banner store", "invitation printing",
  ]),

  // ── Retail & Specialty Stores ────────────────────────────────────────────
  retail_store: new Set([
    "retail", "retail store", "boutique", "gift shop", "clothing store",
    "shoe store", "jewelry store", "bookstore", "book shop", "florist",
    "home goods store", "sporting goods store", "electronics store", "toy store",
    "antique store", "furniture store", "department store", "variety store",
  ]),
  florist: new Set([
    "florist", "flower shop", "flower designer", "flower delivery",
    "shop florist", "floral",
  ]),
  bookshop: new Set([
    "book store", "bookstore", "book shop", "used book store",
    "rare book store", "comic book store", "children s book store", "shop books",
  ]),
  jewelry_store: new Set([
    "jewelry store", "jeweler", "jeweller", "jewelry designer",
    "jewelry repair", "diamond dealer", "gold dealer", "watch store",
  ]),
  ecommerce: new Set([
    "e commerce", "ecommerce", "online shop", "internet shop", "online retail",
  ]),

  // ── Events, Hospitality & Travel ─────────────────────────────────────────
  event_planning: new Set([
    "event planner", "event management", "event planning", "party planner",
    "meeting planning", "wedding planner", "event venue",
  ]),
  wedding_planner: new Set([
    "wedding planner", "wedding service", "bridal", "wedding venue",
    "event planner",
  ]),
  hotel: new Set([
    "hotel", "motel", "hostel", "resort", "inn", "bed breakfast",
    "bed and breakfast", "boutique hotel", "extended stay hotel", "lodging",
    "lodge", "guest house", "guesthouse",
  ]),
  travel_agency: new Set([
    "travel agency", "tour operator", "tour agency", "cruise agency",
    "sightseeing tour", "travel",
  ]),

  // ── Education, Offices, Logistics & Misc ─────────────────────────────────
  coworking_space: new Set([
    "coworking", "coworking space", "shared workspace", "executive suite",
    "office space rental", "virtual office", "business center",
  ]),
  education: new Set([
    "tutoring", "education center", "educational institution", "learning center",
    "study center", "test preparation", "after school", "language school",
    "music school", "art school", "private tutor", "training center",
    "training centre", "adult education", "vocational school",
  ]),
  tutoring: new Set([
    "tutoring", "tutoring service", "private tutor", "learning center",
    "test preparation", "educational consultant", "after school",
  ]),
  music_school: new Set([
    "music school", "music instructor", "music conservatory", "piano instructor",
    "guitar instructor", "vocal instructor",
  ]),
  logistics: new Set([
    "moving company", "logistics", "logistics service", "freight forwarding",
    "freight", "shipping service", "shipping company", "courier service",
    "trucking company", "warehouse", "delivery service", "distribution service",
    "self storage",
  ]),
  moving_company: new Set([
    "moving company", "mover", "moving and storage", "piano moving",
    "relocation service",
  ]),
  funeral_home: new Set([
    "funeral home", "funeral director", "cremation service", "mortuary",
  ]),
  security_company: new Set([
    "security guard", "security service", "security system", "private investigator",
    "cyber security", "computer security",
  ]),
  manufacturing: new Set([
    "manufacturer", "manufacturing", "factory", "industrial", "machine shop",
    "metal fabricator", "fabrication", "plastic fabrication", "food manufacturer",
  ]),
  non_profit: new Set([
    "non profit", "nonprofit", "charity", "charitable", "foundation",
    "association", "community organization", "social services organization",
  ]),
};

/**
 * Explicit category anti-matches per canonical niche: categories that contain
 * a substring overlapping with the niche's terminology but are NOT actual
 * customer-facing businesses in that niche (e.g. "Dental laboratory",
 * "Dental supply store", "Coffee machine supplier", "Restaurant supply store",
 * "Espresso bar" when searching for Bar & Lounge).
 */
export const NICHE_CATEGORY_ANTI_MATCHES: Record<string, ReadonlySet<string>> = {
  coffee_shop: new Set([
    "coffee machine", "coffee vending", "coffee wholesaler", "coffee equipment",
    "coffee roaster supplier", "vending machine",
  ]),
  dental: new Set([
    "dental laboratory", "dental lab", "dental supply", "dental equipment",
    "dental school", "dental insurance", "teeth whitening",
  ]),
  restaurant: new Set([
    "restaurant supply", "commercial kitchen", "kitchen supply", "food bank",
    "food pantry", "pet food", "health food store", "food processing",
    "food manufacturer", "food broker", "food products supplier",
  ]),
  bar_lounge: new Set([
    "coffee bar", "espresso bar", "juice bar", "salad bar", "nail bar",
    "brow bar", "eyebrow bar", "blow dry bar", "sushi bar", "oxygen bar",
    "candy bar", "snack bar", "tea bar", "milk bar", "breakfast bar",
    "smoothie bar", "barbershop", "barber shop", "bar restaurant supply",
    "state bar", "bar association",
  ]),
  bakery: new Set([
    "bakery equipment", "bakery supply",
  ]),
  hair_salon: new Set([
    "hair removal", "laser hair removal", "hair replacement", "hair transplant",
    "hair supply", "beauty supply", "wig shop", "pet groomer", "dog groomer",
  ]),
  nail_salon: new Set([
    "nail supply", "beauty supply", "hardware store",
  ]),
  beauty_salon: new Set([
    "beauty supply", "beauty school", "cosmetics store", "pet groomer",
  ]),
  spa_wellness: new Set([
    "hot tub", "pool", "spa supply", "dog spa", "pet spa", "car spa",
  ]),
  plumbing: new Set([
    "plumbing supply", "hardware store", "pipe shop", "smoke shop",
  ]),
  electrician: new Set([
    "electrical supply", "electronics store",
  ]),
  hvac: new Set([
    "hvac supply", "appliance store",
  ]),
  roofing: new Set([
    "roofing supply",
  ]),
  auto_repair: new Set([
    "auto parts store", "car accessories", "car dealer", "used car dealer",
    "car wash", "car rental", "gas station",
  ]),
  fitness: new Set([
    "fitness equipment", "sporting goods store", "dog training",
    "flight school", "driving school",
  ]),
  photography: new Set([
    "camera store", "photo lab", "photo printing", "passport photo",
    "photo booth",
  ]),
  florist: new Set([
    "wholesale florist", "plant nursery", "garden center",
  ]),
  veterinary: new Set([
    "veterinary pharmacy", "pet store", "pet supply",
  ]),
};

export const NICHE_ALIASES: Record<string, string> = {
  // Food & Beverage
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

  // Medical, Dental & Healthcare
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

  // Beauty, Grooming & Wellness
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

  // Fitness & Sports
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

  // Home Services & Trades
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

  // Automotive
  "auto repair": "auto_repair",
  "mechanic": "auto_repair",
  "auto dealership": "auto_dealership",
  "car dealership": "auto_dealership",
  "car detailing": "car_detailing",

  // Professional, Legal & Financial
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

  // Creative, Digital & Media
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

  // Retail
  "retail": "retail_store",
  "retail store": "retail_store",
  "florist": "florist",
  "bookshop": "bookshop",
  "bookstore": "bookshop",
  "jewelry store": "jewelry_store",
  "jewelry": "jewelry_store",
  "e commerce": "ecommerce",
  "ecommerce": "ecommerce",

  // Events, Hospitality & Travel
  "event planning": "event_planning",
  "wedding planner": "wedding_planner",
  "hotel": "hotel",
  "travel agency": "travel_agency",

  // Education, Offices, Logistics & Misc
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
};

export const INDUSTRY_DOMAINS: Record<string, ReadonlySet<string>> = {
  food_and_beverage: new Set([
    "coffee", "cafe", "café", "espresso", "roaster", "bakery", "restaurant",
    "diner", "bistro", "pizzeria", "bar", "pub", "tavern", "brewery",
    "taproom", "eatery", "pastry", "donut", "bagel", "patisserie", "sandwich",
    "deli", "brunch", "caterer", "catering", "food truck",
  ]),
  medical_and_health: new Set([
    "pharmacy", "chemist", "drugstore", "dentist", "dental", "orthodontist",
    "periodontist", "endodontist", "prosthodontist", "doctor", "physician",
    "medical", "clinic", "hospital", "chiropractor", "physical therapist",
    "physiotherapist", "optometrist", "optometry", "psychotherapist",
    "psychologist", "psychiatrist", "apothecary",
  ]),
  beauty_and_grooming: new Set([
    "hair salon", "hairdresser", "barbershop", "barber", "nail salon",
    "nails", "spa", "day spa", "tattoo", "massage", "beauty salon", "esthetician",
  ]),
  fitness_and_sports: new Set([
    "gym", "fitness", "health club", "crossfit", "yoga", "pilates",
    "martial arts", "personal trainer", "boxing", "athletic club", "sports club",
  ]),
  automotive_and_mechanical: new Set([
    "auto repair", "car repair", "mechanic", "auto parts", "mechanical parts",
    "car dealer", "auto dealership", "car wash", "car detailing", "auto body",
    "tire shop", "oil change", "brake shop", "transmission", "automotive",
  ]),
  construction_and_trades: new Set([
    "plumber", "plumbing", "electrician", "hvac", "roofing", "general contractor",
    "carpenter", "landscaping", "masonry", "remodeler", "handyman",
  ]),
  legal_and_financial: new Set([
    "lawyer", "attorney", "law firm", "legal services", "accountant", "accounting",
    "cpa", "tax preparation", "bank", "mortgage broker", "insurance agency",
    "financial planner", "financial advisor",
  ]),
  real_estate_and_housing: new Set([
    "real estate agency", "real estate agent", "realtor", "property management",
    "apartment building", "apartment complex", "condominium complex",
    "housing complex", "residential building", "student housing center",
    "furnished apartment building", "apartment rental agency",
  ]),
  veterinary_and_pets: new Set([
    "veterinarian", "veterinary", "animal hospital", "pet store", "dog groomer",
    "pet groomer", "pet boarding",
  ]),
  civic_and_education: new Set([
    "library", "public library", "school", "elementary school", "middle school",
    "high school", "university", "college", "museum", "cultural center",
    "government office", "city hall", "post office", "courthouse",
    "community center", "church", "place of worship", "religious organization",
    "fire station", "police department", "non profit organization", "nonprofit organization",
    "botanical garden", "arboretum",
  ]),
  kids_and_entertainment: new Set([
    "indoor playground", "playground", "children s amusement center",
    "childrens amusement center", "amusement center", "amusement park",
    "arcade", "bowling alley", "movie theater", "cinema", "dinner theater",
    "trampoline park", "laser tag", "escape room", "day care center", "daycare",
    "preschool", "child care agency", "youth center", "theme park", "water park",
    "miniature golf", "video arcade", "live music venue", "music venue",
    "concert hall", "comedy club", "distillery", "winery",
  ]),
  personal_and_home_services: new Set([
    "laundromat", "laundry", "laundry service", "wash and fold",
    "dry cleaner", "dry cleaning", "tailor", "alterations",
    "shoe repair", "locksmith", "pest control", "funeral home",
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
  ]),
  creative_and_media: new Set([
    "photography studio", "photo studio", "photographer", "portrait studio",
    "wedding photographer", "commercial photographer", "video production service",
    "recording studio", "art studio", "art gallery", "gallery",
    "design agency", "creative studio", "photo lab", "film lab",
    "photo printing service", "camera store", "marketing agency",
    "advertising agency", "architecture firm", "interior designer",
  ]),
  clubs_and_venues: new Set([
    "social club", "members club", "private club", "country club",
    "yacht club", "event venue", "banquet hall", "wedding venue",
    "conference center", "community center",
    "adult entertainment club", "adult entertainment", "gentlemen s club",
    "gentlemens club", "strip club", "cabaret",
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

const COFFEE_SHOP_STRONG_CONTENT_SIGNALS: readonly string[] = [
  "coffee shop", "espresso bar", "specialty coffee", "coffee roaster",
  "coffee roasters", "roastery", "pour over", "cappuccino", "latte",
  "cold brew", "matcha latte", "cafe menu", "espresso drinks", "artisan coffee",
  "premium coffee", "craft coffee", "coffee bar", "coffee house", "coffeehouse",
  "single origin coffee", "house roasted coffee", "hand poured coffee",
];

const COFFEE_SHOP_CORE_NAME_SIGNALS: readonly string[] = [
  "coffee", "espresso", "roaster", "roasters", "roastery",
  "coffeehouse", "coffee house", "cold brew", "matcha",
];

const COFFEE_SHOP_COMPETING_SECONDARY_RESTAURANT: ReadonlySet<string> = new Set([
  "restaurant", "american restaurant", "breakfast restaurant", "brunch restaurant",
  "mediterranean restaurant", "middle eastern restaurant", "mexican restaurant",
  "italian restaurant", "thai restaurant", "chinese restaurant", "indian restaurant",
  "japanese restaurant", "french restaurant", "greek restaurant", "turkish restaurant",
  "lebanese restaurant", "fast food restaurant", "family restaurant",
  "health food restaurant", "organic restaurant", "seafood restaurant",
  "barbecue restaurant", "steak house", "steakhouse", "diner", "bistro",
  "gastropub", "bar and grill", "bar grill", "cocktail bar", "night club",
  "nightclub", "hookah bar", "kava bar", "tapas bar", "wine bar",
]);

const COFFEE_SHOP_COMPETING_SECONDARY_SPECIALTY_BAKERY: ReadonlySet<string> = new Set([
  "cake shop", "wedding bakery", "cupcake shop", "japanese bakery",
  "wholesale bakery", "pie shop", "donut shop", "doughnut shop",
]);

const COFFEE_SHOP_COMPETING_WEBSITE_VERTICALS: ReadonlyArray<{
  vertical: string;
  phrases: readonly string[];
}> = [
  {
    vertical: "diner_or_restaurant",
    phrases: [
      "breakfast restaurant", "brunch restaurant", "american breakfast",
      "organic restaurant", "healthy restaurant", "mediterranean restaurant",
      "middle eastern restaurant", "family restaurant", "full service restaurant",
      "down home diner", "country style cooking", "american diner",
      "classic diner", "neighborhood diner", "breakfast brunch lunch",
      "breakfast brunch and lunch", "breakfast and lunch restaurant",
      "lunch and dinner",
    ],
  },
  {
    vertical: "cake_or_specialty_bakery",
    phrases: [
      "custom designed cakes", "custom cakes", "wedding cakes", "specialty cakes",
      "cake boutique", "cake studio", "japanese bakery", "best japanese bakeries",
      "french inspired japanese bakery", "specializing in delicious pastries cakes bread",
      "artisan bread bakery",
    ],
  },
  {
    vertical: "shopping_or_destination_venue",
    phrases: [
      "shopping dining", "shopping and dining", "shopping district",
      "shopping center", "mixed use development", "retail and dining",
      "retail dining", "event venue", "wedding venue",
      "discover fort worth", "visit fort worth",
    ],
  },
];

function hasCoreCoffeeNameSignal(normName: string): boolean {
  if (!normName) return false;
  return COFFEE_SHOP_CORE_NAME_SIGNALS.some((sig) => phraseInText(sig, normName));
}

function findCompetingCoffeeVertical(
  normText: string,
): { vertical: string; phrase: string } | null {
  if (!normText) return null;
  for (const group of COFFEE_SHOP_COMPETING_WEBSITE_VERTICALS) {
    for (const phrase of group.phrases) {
      if (phraseInText(phrase, normText)) {
        return { vertical: group.vertical, phrase };
      }
    }
  }
  return null;
}

/**
 * Evaluates secondary Google Maps categories and website title/description
 * evidence against a matched allowed category so mis-tagged or overloaded
 * categories (e.g. "Cafe" diners, venues, Mediterranean restaurants, or
 * "Coffee shop"-tagged cake boutiques/Japanese bakeries) do not silently
 * short-circuit to `match` when contradictory evidence is already available.
 *
 * Returns `null` when evidence does not contradict the requested niche (or when
 * no secondary/website evidence is present — never inventing a mismatch).
 */
function evaluateContradictoryEvidenceForAllowedCategory(
  canonicalNiche: string,
  normCategory: string,
  normName: string,
  nicheDomain: string | null,
  context?: NicheRelevanceContext | null,
): NicheRelevanceEvaluation | null {
  if (!context) return null;

  const rawSecondary = Array.isArray(context.secondaryCategories) ? context.secondaryCategories : [];
  const normSecondary = rawSecondary
    .map((c) => normalizeCategoryString(c))
    .filter((c) => c.length > 0 && c !== normCategory && !GENERIC_CATEGORIES.has(c));

  const normTitle = normalizeCategoryString(context.websiteTitle);
  const normDesc = normalizeCategoryString(
    [context.websiteDescription, context.description, context.websiteText]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .join(" "),
  );
  const normAllWeb = [normTitle, normDesc].filter(Boolean).join(" ").trim();

  if (normSecondary.length === 0 && !normAllWeb) {
    return null;
  }

  const antiMatches = NICHE_CATEGORY_ANTI_MATCHES[canonicalNiche];

  // 1. Secondary Google Maps categories check (universal across all niches)
  if (normSecondary.length > 0) {
    if (antiMatches) {
      for (const sec of normSecondary) {
        for (const anti of antiMatches) {
          if (phraseInText(anti, sec)) {
            return { status: "mismatch", reason: `secondary_category_anti_match:${anti}` };
          }
        }
      }
    }

    if (canonicalNiche === "coffee_shop") {
      const strongNameCoffee = hasCoreCoffeeNameSignal(normName);
      const strongWebCoffee = COFFEE_SHOP_STRONG_CONTENT_SIGNALS.some((sig) => phraseInText(sig, normAllWeb));
      const weakWebCoffee =
        !strongWebCoffee &&
        (phraseInText("coffee", normAllWeb) || phraseInText("espresso", normAllWeb));
      const hasCoreCoffee = strongNameCoffee || strongWebCoffee;

      for (const sec of normSecondary) {
        const secDomain = getCategoryDomain(sec);
        if (secDomain && nicheDomain && secDomain !== nicheDomain && !hasCoreCoffee) {
          return { status: "mismatch", reason: `secondary_category_domain_mismatch:${sec}` };
        }
        const isCompetingRest =
          COFFEE_SHOP_COMPETING_SECONDARY_RESTAURANT.has(sec) ||
          Array.from(COFFEE_SHOP_COMPETING_SECONDARY_RESTAURANT).some((t) => phraseInText(t, sec));
        const isCompetingBakery =
          COFFEE_SHOP_COMPETING_SECONDARY_SPECIALTY_BAKERY.has(sec) ||
          Array.from(COFFEE_SHOP_COMPETING_SECONDARY_SPECIALTY_BAKERY).some((t) => phraseInText(t, sec));

        if ((isCompetingRest || isCompetingBakery) && !hasCoreCoffee) {
          if (weakWebCoffee) {
            return {
              status: "ambiguous",
              reason: `conflicting_vertical_secondary_category_with_weak_coffee:${sec}`,
              reviewRequired: true,
            };
          }
          return {
            status: "mismatch",
            reason: `secondary_category_contradicts_coffee_shop:${sec}`,
          };
        }
      }
    } else if (nicheDomain) {
      const allowedFamily = NICHE_ALLOWED_FAMILIES[canonicalNiche];
      const hasWebConfirm = Boolean(
        allowedFamily &&
          normAllWeb &&
          Array.from(allowedFamily).some((t) => t.length >= 4 && phraseInText(t, normAllWeb)),
      );
      for (const sec of normSecondary) {
        const secDomain = getCategoryDomain(sec);
        if (secDomain && secDomain !== nicheDomain && !hasWebConfirm) {
          return { status: "mismatch", reason: `secondary_category_domain_mismatch:${sec}` };
        }
      }
    }
  }

  // 2. Website title & description contradiction check
  if (!normAllWeb) return null;

  if (canonicalNiche === "coffee_shop") {
    const strongNameCoffee = hasCoreCoffeeNameSignal(normName);
    const strongWebCoffee = COFFEE_SHOP_STRONG_CONTENT_SIGNALS.some((sig) => phraseInText(sig, normAllWeb));
    const weakWebCoffee =
      !strongWebCoffee &&
      (phraseInText("coffee", normAllWeb) || phraseInText("espresso", normAllWeb));
    const hasCoreCoffee = strongNameCoffee || strongWebCoffee;

    const titleConflict = findCompetingCoffeeVertical(normTitle);
    const descConflict = findCompetingCoffeeVertical(normDesc);

    // Non-food venue/shopping-district headline overrides even generic category when
    // the website has no coffee signal at all.
    if (
      titleConflict &&
      titleConflict.vertical === "shopping_or_destination_venue" &&
      !strongWebCoffee &&
      !weakWebCoffee
    ) {
      return {
        status: "mismatch",
        reason: `website_title_contradicts_coffee_shop:${titleConflict.vertical}:${titleConflict.phrase}`,
      };
    }

    if (!hasCoreCoffee) {
      if (titleConflict) {
        if (weakWebCoffee) {
          return {
            status: "ambiguous",
            reason: `conflicting_vertical_in_title_with_weak_coffee_mention:${titleConflict.vertical}:${titleConflict.phrase}`,
            reviewRequired: true,
          };
        }
        return {
          status: "mismatch",
          reason: `website_title_contradicts_coffee_shop:${titleConflict.vertical}:${titleConflict.phrase}`,
        };
      }

      if (descConflict && !weakWebCoffee) {
        return {
          status: "mismatch",
          reason: `website_description_contradicts_coffee_shop:${descConflict.vertical}:${descConflict.phrase}`,
        };
      }

      // Cross-domain website title mismatch (e.g. photography studio / retail mall
      // tagged as Cafe) with zero coffee signals anywhere on site.
      if (normTitle && !weakWebCoffee) {
        const titleDomain = getCategoryDomain(normTitle);
        if (titleDomain && nicheDomain && titleDomain !== nicheDomain) {
          return {
            status: "mismatch",
            reason: `website_title_domain_mismatch:${titleDomain}`,
          };
        }
      }
    }
    return null;
  }

  // Universal cross-domain website title check for other canonical niches
  if (normTitle && nicheDomain) {
    const allowedFamily = NICHE_ALLOWED_FAMILIES[canonicalNiche];
    const titleMatchesOwnNiche = Boolean(
      allowedFamily && Array.from(allowedFamily).some((t) => t.length >= 4 && phraseInText(t, normAllWeb)),
    );
    const nameMatchesOwnNiche = Boolean(
      allowedFamily && normName && Array.from(allowedFamily).some((t) => t.length >= 4 && phraseInText(t, normName)),
    );
    const titleDomain = getCategoryDomain(normTitle);
    if (titleDomain && titleDomain !== nicheDomain && !titleMatchesOwnNiche && !nameMatchesOwnNiche) {
      return {
        status: "mismatch",
        reason: `website_title_domain_mismatch:${titleDomain}`,
      };
    }
  }

  return null;
}

const GENERIC_CATEGORIES = new Set([
  "point of interest", "establishment", "store", "commercial", "business",
  "shop", "service", "office", "facility", "venue", "place", "location",
  "building", "organization", "company", "retail",
]);

const GENERIC_CUSTOM_NICHE_TOKENS = new Set([
  "shop", "store", "service", "services", "company", "studio", "agency",
  "center", "centre", "clinic", "firm", "club", "office", "place",
  "business", "local", "best", "near", "pro", "group", "practice",
]);

function getNicheDomain(canonicalNiche: string): string | null {
  if (["coffee_shop", "bakery", "restaurant", "bar_lounge", "catering", "food_truck"].includes(canonicalNiche)) return "food_and_beverage";
  if (["dental", "pharmacy", "medical_clinic", "chiropractic", "physical_therapy", "optometry", "psychotherapy"].includes(canonicalNiche)) return "medical_and_health";
  if (["hair_salon", "barbershop", "nail_salon", "spa_wellness", "tattoo_studio", "beauty_salon"].includes(canonicalNiche)) return "beauty_and_grooming";
  if (["fitness", "yoga_studio", "pilates_studio", "crossfit", "personal_trainer", "sports_club"].includes(canonicalNiche)) return "fitness_and_sports";
  if (["auto_repair", "auto_dealership", "car_detailing"].includes(canonicalNiche)) return "automotive_and_mechanical";
  if (["plumbing", "electrician", "hvac", "roofing", "construction", "landscaping", "cleaning_service", "home_services", "home_improvement", "repair_services"].includes(canonicalNiche)) return "construction_and_trades";
  if (["retail_store", "florist", "bookshop", "jewelry_store", "ecommerce"].includes(canonicalNiche)) return "retail_and_shopping";
  if (["law_firm", "accounting", "tax_services", "financial_advisor", "insurance_agency", "mortgage_broker", "consulting_firm", "hr_consulting", "recruitment_agency"].includes(canonicalNiche)) return "legal_and_financial";
  if (["real_estate", "property_management"].includes(canonicalNiche)) return "real_estate_and_housing";
  if (["veterinary", "pet_services"].includes(canonicalNiche)) return "veterinary_and_pets";
  if (["coworking_space", "print_shop"].includes(canonicalNiche)) return "coworking_and_office";
  if (["hotel", "travel_agency"].includes(canonicalNiche)) return "lodging_and_travel";
  if (["education", "tutoring", "music_school", "non_profit"].includes(canonicalNiche)) return "civic_and_education";
  if (["logistics", "moving_company"].includes(canonicalNiche)) return "storage_and_logistics";
  if (["photography", "video_production", "architecture", "interior_design", "branding_studio", "advertising_agency", "marketing_agency", "pr_agency", "web_design_agency", "software_agency", "it_services"].includes(canonicalNiche)) return "creative_and_media";
  if (["event_planning", "wedding_planner"].includes(canonicalNiche)) return "clubs_and_venues";
  if (["funeral_home", "security_company", "local_services"].includes(canonicalNiche)) return "personal_and_home_services";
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

function customNicheMatchesText(normNiche: string, text: string): boolean {
  if (!normNiche || !text) return false;
  if (phraseInText(normNiche, text) || phraseInText(text, normNiche)) return true;
  const sigTokens = normNiche
    .split(/\s+/)
    .filter((t) => t.length >= 4 && !GENERIC_CUSTOM_NICHE_TOKENS.has(t));
  if (sigTokens.length === 0) return false;
  return sigTokens.some((tok) => phraseInText(tok, text));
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
  const antiMatches = NICHE_CATEGORY_ANTI_MATCHES[canonicalNiche];
  const nicheDomain = getNicheDomain(canonicalNiche);
  const contextText = buildNormalizedContextText(context);

  // 1. Missing category -> check name or website context; otherwise ambiguous
  if (!normCategory) {
    if (allowedFamily && normName) {
      for (const term of allowedFamily) {
        if (phraseInText(term, normName)) {
          return { status: "match", reason: "name_keyword_match_no_category", matchedNiche: requestedNiche };
        }
      }
    } else if (!allowedFamily && normName && customNicheMatchesText(normNiche, normName)) {
      return { status: "match", reason: "custom_niche_name_match_no_category", matchedNiche: requestedNiche };
    }
    const ctxEval = evaluateWebsiteContextSignal(canonicalNiche, allowedFamily, nicheDomain, contextText);
    if (ctxEval.mismatched) return { status: "mismatch", reason: ctxEval.reason };
    if (ctxEval.matched) return { status: "match", reason: ctxEval.reason, matchedNiche: requestedNiche };
    return { status: "ambiguous", reason: "missing_category", reviewRequired: true };
  }

  // 2. Generic category ("Establishment", "Point of interest", etc.) -> check name/website context
  if (GENERIC_CATEGORIES.has(normCategory)) {
    if (allowedFamily && normName) {
      for (const term of allowedFamily) {
        if (phraseInText(term, normName)) {
          return { status: "match", reason: "name_keyword_match_generic_category", matchedNiche: requestedNiche };
        }
      }
    } else if (!allowedFamily && normName && customNicheMatchesText(normNiche, normName)) {
      return { status: "match", reason: "custom_niche_name_match_generic_category", matchedNiche: requestedNiche };
    }
    const ctxEval = evaluateWebsiteContextSignal(canonicalNiche, allowedFamily, nicheDomain, contextText);
    if (ctxEval.mismatched) return { status: "mismatch", reason: ctxEval.reason };
    if (ctxEval.matched) return { status: "match", reason: ctxEval.reason, matchedNiche: requestedNiche };
    return { status: "ambiguous", reason: "generic_category", reviewRequired: true };
  }

  // 3. Concrete, non-generic Google Maps category:
  //    First reject explicit anti-matches (supply/equipment/wholesale/lab/school/etc.)
  if (antiMatches) {
    for (const anti of antiMatches) {
      if (phraseInText(anti, normCategory)) {
        return { status: "mismatch", reason: `niche_anti_match:${anti}` };
      }
    }
  }

  // 4. Known canonical niche -> STRICT ALLOWLIST enforcement.
  //    Every concrete category MUST belong to this niche's pure allowed family
  //    (or directly contain the requested niche phrase). Business name and
  //    website text NEVER override a concrete mismatched Maps category.
  //    However, when secondary Maps categories or website title/description
  //    evidence explicitly contradict an allowed (or overloaded, e.g. "Cafe")
  //    category, evaluate that contradictory evidence before returning `match`.
  if (allowedFamily) {
    for (const allowedTerm of allowedFamily) {
      if (normCategory === allowedTerm || phraseInText(allowedTerm, normCategory)) {
        const contradiction = evaluateContradictoryEvidenceForAllowedCategory(
          canonicalNiche,
          normCategory,
          normName,
          nicheDomain,
          context,
        );
        if (contradiction) return contradiction;
        return { status: "match", reason: `category_family_match:${allowedTerm}`, matchedNiche: requestedNiche };
      }
    }
    if (phraseInText(normNiche, normCategory)) {
      const contradiction = evaluateContradictoryEvidenceForAllowedCategory(
        canonicalNiche,
        normCategory,
        normName,
        nicheDomain,
        context,
      );
      if (contradiction) return contradiction;
      return { status: "match", reason: "direct_niche_category_match", matchedNiche: requestedNiche };
    }
    const categoryDomain = getCategoryDomain(normCategory);
    if (nicheDomain !== null && categoryDomain !== null && nicheDomain !== categoryDomain) {
      return { status: "mismatch", reason: `domain_mismatch:${nicheDomain}_vs_${categoryDomain}` };
    }
    return { status: "mismatch", reason: `category_not_in_niche_allowlist:${normCategory}` };
  }

  // 5. Custom / unlisted user niche -> direct phrase or significant-token match on category
  if (customNicheMatchesText(normNiche, normCategory)) {
    return { status: "match", reason: "custom_niche_category_match", matchedNiche: requestedNiche };
  }

  const categoryDomain = getCategoryDomain(normCategory);
  if (nicheDomain !== null && categoryDomain !== null && nicheDomain !== categoryDomain) {
    return { status: "mismatch", reason: `domain_mismatch:${nicheDomain}_vs_${categoryDomain}` };
  }

  return { status: "mismatch", reason: `category_not_in_custom_niche:${normCategory}` };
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
