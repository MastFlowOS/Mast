/**
 * src/opportunityIntelligence/businessModel.ts
 *
 * Phase 2 — Deterministic, Evidence-Driven Business-Model Classifier.
 *
 * Classifies a business into an explicit operating model BEFORE critics
 * evaluate opportunities, using authoritative signals (Google Maps category,
 * website URL/TLD, homepage hero headline, meaningful CTAs, CMS/ordering/
 * booking capabilities, email domain cues, and multi-location footprint).
 *
 * Rules:
 *   - NEVER infer business model from discovery search `niche` alone.
 *   - NEVER use hardcoded brand/business names — all rules are structural.
 *   - Pure browser-safe TypeScript (zero Node-only imports).
 */

export type BusinessModelType =
  | "institutional_counter"
  | "entertainment_venue"
  | "catering_quote_service"
  | "hotel_restaurant"
  | "fine_dining_sit_down"
  | "casual_sit_down_restaurant"
  | "multi_location_cafe_chain"
  | "counter_service_cafe"
  | "walk_up_coffee_shack"
  | "specialty_coffee_shop"
  | "bakery_retail_food"
  | "appointment_service"
  | "retail_storefront"
  | "general_local_business";

export interface BusinessModelClassification {
  model: BusinessModelType;
  reason: string;
  signals: string[];
  /** Whether online food/beverage ordering is commercially relevant for this model. */
  supportsOnlineOrdering: boolean;
  /** Whether table or appointment reservations are commercially relevant for this model. */
  supportsReservations: boolean;
  /** Whether a custom multi-location ordering portal/web-app is commercially justified. */
  justifiesCustomOrderingPortal: boolean;
}

export interface BusinessModelInput {
  name?: string | null;
  category?: string | null;
  niche?: string | null;
  website?: string | null;
  email?: string | null;
  heroHeadline?: string | null;
  ctaLabels?: string[];
  techCms?: string | null;
  techEcommerce?: string | null;
  techBooking?: boolean | null;
  hasOrderingCapability?: boolean | null;
  priceRange?: string | null;
  multiLocation?: boolean | null;
  detectedLocationCount?: number | null;
}

const INSTITUTIONAL_TLD_RE = /\.(?:church|edu|gov|mil)$/i;
const INSTITUTIONAL_NEIGHBORHOOD_PHRASE_RE =
  /\b(?:museum\s+district|west\s+university(?:\s+place)?|university\s+(?:park|heights|city|district|village)|college\s+park|medical\s+center\s+(?:area|district)|near\s+(?:the\s+)?(?:museum|university|hospital|medical\s+center|campus)|in\s+(?:the\s+)?(?:museum|university|medical\s+center))\b/gi;
const INSTITUTIONAL_TEXT_RE =
  /\b(church|parish|ministry|chapel|university|college|campus|hospital|medical\s+center|library|museum|public\s+park|neighborhood\s+library|community\s+center|city\s+hall)\b/i;
const NON_COMMERCIAL_CATEGORY_RE =
  /\b(park|library|museum|church|school|university|college|hospital|government|cemetery|place\s+of\s+worship)\b/i;

const ENTERTAINMENT_CATEGORY_RE =
  /\b(entertainment|bowling|arcade|amusement|event\s*venue|activity|golf|escape\s*room|karaoke|nightclub|sports\s*bar|comedy|theater|theatre|cinema|trampoline|play\s+center|laser\s+tag)\b/i;
const ENTERTAINMENT_CTA_RE =
  /\b(book\s+an?\s+event|view\s+events|events\s*&\s*promotions|private\s+events|parties\s*&\s*events|book\s+lanes?|book\s+games?|book\s+a\s+party)\b/i;

const CATERING_TEXT_RE =
  /\b(catering|espresso\s*cart|coffee\s*cart|mobile\s*(?:coffee|espresso|bar)|event\s+coffee\s+service)\b/i;
const QUOTE_CTA_RE =
  /\b(get\s+a?\s*quote|request\s+a?\s*quote|book\s+catering|catering\s+inquiry|request\s+proposal)\b/i;

const HOTEL_TEXT_RE = /\b(hotel|resort|boutique\s+hotel|lodging|hospitality|inn)\b/i;
const HOTEL_STAY_CTA_RE = /\b(book\s+your\s+stay|book\s+a\s+room|book\s+room|check\s+availability)\b/i;

const CAFE_COFFEE_CATEGORY_RE =
  /\b(coffee\s*shop|cafe|café|espresso\s*bar|tea\s*house|boba|bubble\s*tea|coffee\s*stand|coffee\s*roast)\b/i;
const BAKERY_CATEGORY_RE =
  /\b(bakery|patisserie|pie\s*shop|pastry|boulangerie|chocolatier|confection|donut|doughnut|cupcake|dessert\s*shop|ice\s*cream)\b/i;
const RESTAURANT_CATEGORY_RE =
  /\b(restaurant|bistro|trattoria|osteria|steakhouse|brasserie|diner|pizzeria|taqueria|grill|tavern|gastropub|kitchen|eatery|bar\s*&\s*grill)\b/i;
const FAST_CASUAL_CATEGORY_RE =
  /\b(fast\s*food|quick\s*service|health\s*food|juice|smoothie|bowl|sandwich|deli|bagel|waffle|drive[- ]?thru|takeout|takeaway|food\s*truck)\b/i;
const WALK_UP_SHACK_RE =
  /\b(shack|stand|kiosk|drive[- ]?thru|trailer|hut|booth|walk[- ]?up)\b/i;

const UPSCALE_CUISINE_RE =
  /\b(fine\s*dining|steakhouse|italian\s*restaurant|northern\s*italian|french\s*restaurant|omakase|wine\s*bar|tapas|mediterranean|seafood\s*restaurant|upscale|contemporary\s+american)\b/i;
const CASUAL_TAKEOUT_CUISINE_RE =
  /\b(mexican|taco|taqueria|thai|chinese|indian|vietnamese|pho|ramen|noodle|burger|pizza|pizzeria|wings|bbq|barbecue|deli|sandwich|diner|brunch|family\s*restaurant|casual)\b/i;
const TAKEOUT_CTA_RE =
  /\b(takeout|take-out|carryout|to-go|to\s+go|curbside|delivery|pickup|pre-?order)\b/i;
const COUNTER_ORDER_CTA_RE =
  /\b(order\s*ahead|order\s*now|order\s*online|shop\s*now|^shop$)\b/i;
const DINE_IN_SIGNAL_RE =
  /\b(dine[- ]?in|book\s+a\s+table|reserve\s+a\s+table|table\s+reservation|dinner\s+menu)\b/i;

const APPOINTMENT_SERVICE_RE =
  /\b(salon|barber|spa|wellness|dental|dentist|orthodont|endodont|periodont|prosthodont|oral\s*surg|clinic|chiropract|optometr|vet|veterinar|fitness|yoga|pilates|massage|tattoo|auto\s*repair|mechanic|law\s*firm|attorney|accountant|cpa|consultant|consulting|photography|studio|therap|med\s*spa)\b/i;
const RETAIL_CATEGORY_RE =
  /\b(retail|boutique|florist|jewelry|cosmetic|apparel|clothing|gift\s*shop|bookstore|furniture|hardware|grocery|supermarket|liquor\s*store|brewery|winery|coworking|food\s*court|food\s*hall)\b/i;

function extractHostname(url?: string | null): string {
  if (!url) return "";
  try {
    const raw = /^https?:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function extractEmailParts(email?: string | null): { local: string; domain: string } {
  const clean = (email ?? "").trim().toLowerCase();
  const at = clean.indexOf("@");
  if (at <= 0) return { local: "", domain: "" };
  return { local: clean.slice(0, at), domain: clean.slice(at + 1) };
}

function rootStem(hostname: string): string {
  return hostname.split(".")[0]?.replace(/[^a-z0-9]/g, "") ?? "";
}

/**
 * Classifies a business into a canonical operating model using authoritative
 * category, website, CTA, capability, and footprint signals.
 */
export function classifyBusinessModel(input: BusinessModelInput): BusinessModelClassification {
  const category = (input.category ?? "").trim();
  const effectiveCat = category || (input.niche ?? "").trim();
  const name = (input.name ?? "").trim();
  const hero = (input.heroHeadline ?? "").trim();
  const ctas = (input.ctaLabels ?? []).map((c) => c.trim()).filter(Boolean);
  const ctaJoined = ctas.join(" | ");
  const hostname = extractHostname(input.website);
  const { local: emailLocal, domain: emailDomain } = extractEmailParts(input.email);
  const isMultiLocation =
    input.multiLocation === true ||
    (typeof input.detectedLocationCount === "number" && input.detectedLocationCount >= 2);
  const cms = (input.techCms ?? "").trim();

  // 1. Institutional / church / campus / civic coffee counters & non-commercial venues
  const institutionalSignals: string[] = [];
  if (hostname && INSTITUTIONAL_TLD_RE.test(hostname)) {
    institutionalSignals.push(`institutional_tld:${hostname}`);
  }
  if (emailDomain && INSTITUTIONAL_TLD_RE.test(emailDomain)) {
    institutionalSignals.push(`institutional_email_tld:${emailDomain}`);
  }
  if (NON_COMMERCIAL_CATEGORY_RE.test(category)) {
    institutionalSignals.push(`non_commercial_category:${category}`);
  }
  // Strip neighborhood/district references (e.g. "Museum District", "West University",
  // "Near Medical Center") before checking institutional text so private commercial
  // clinics/cafes located near a museum or university are not misclassified.
  const nameWithoutNeighborhood = name.replace(INSTITUTIONAL_NEIGHBORHOOD_PHRASE_RE, " ");
  const heroWithoutNeighborhood = hero.replace(INSTITUTIONAL_NEIGHBORHOOD_PHRASE_RE, " ");
  const isExplicitCommercialClinic =
    APPOINTMENT_SERVICE_RE.test(category) && !NON_COMMERCIAL_CATEGORY_RE.test(category);
  if (
    INSTITUTIONAL_TEXT_RE.test(nameWithoutNeighborhood) ||
    (!isExplicitCommercialClinic && INSTITUTIONAL_TEXT_RE.test(heroWithoutNeighborhood))
  ) {
    institutionalSignals.push("institutional_name_or_hero");
  }
  if (institutionalSignals.length > 0) {
    return {
      model: "institutional_counter",
      reason: "Institutional, civic, religious, or campus-operated venue/counter.",
      signals: institutionalSignals,
      supportsOnlineOrdering: false,
      supportsReservations: false,
      justifiesCustomOrderingPortal: false,
    };
  }

  // 2. Entertainment / activity / event venues (even if Google Maps lists "Restaurant")
  const hasEventBookingCta = ctas.some((c) => ENTERTAINMENT_CTA_RE.test(c));
  const hasFoodOrderingCta = ctas.some((c) =>
    /\b(order\s*online|order\s*food|order\s*ahead|pickup|delivery|takeout)\b/i.test(c),
  );
  if (
    ENTERTAINMENT_CATEGORY_RE.test(effectiveCat) ||
    (hasEventBookingCta && !hasFoodOrderingCta)
  ) {
    const sigs: string[] = [];
    if (ENTERTAINMENT_CATEGORY_RE.test(effectiveCat)) sigs.push(`category:${effectiveCat}`);
    if (hasEventBookingCta) sigs.push("event_booking_cta");
    return {
      model: "entertainment_venue",
      reason: "Entertainment or activity venue centered on event/group bookings rather than standalone food ordering.",
      signals: sigs,
      supportsOnlineOrdering: false,
      supportsReservations: false,
      justifiesCustomOrderingPortal: false,
    };
  }

  // 3. Catering / mobile espresso cart / quote-driven service
  const hasQuoteCta = ctas.some((c) => QUOTE_CTA_RE.test(c));
  const isCateringText = CATERING_TEXT_RE.test(effectiveCat) || CATERING_TEXT_RE.test(hero);
  if ((isCateringText || hasQuoteCta) && !hasFoodOrderingCta && input.hasOrderingCapability !== true) {
    const sigs: string[] = [];
    if (isCateringText) sigs.push("catering_or_mobile_cart_positioning");
    if (hasQuoteCta) sigs.push("quote_based_cta");
    return {
      model: "catering_quote_service",
      reason: "Catering or mobile espresso/event cart operating on quote-based inquiries rather than consumer checkout.",
      signals: sigs,
      supportsOnlineOrdering: false,
      supportsReservations: false,
      justifiesCustomOrderingPortal: false,
    };
  }

  const isRestaurantCat = RESTAURANT_CATEGORY_RE.test(effectiveCat);
  const isCafeCat = CAFE_COFFEE_CATEGORY_RE.test(effectiveCat);
  const isBakeryCat = BAKERY_CATEGORY_RE.test(effectiveCat);
  const isFastCasualCat = FAST_CASUAL_CATEGORY_RE.test(effectiveCat);
  const isFoodHospitality = isRestaurantCat || isCafeCat || isBakeryCat || isFastCasualCat;

  // 4. Hotel / hospitality-group dining room
  const siteStem = rootStem(hostname);
  const emailStem = rootStem(emailDomain);
  const isParentPropertyEventsEmail =
    Boolean(emailDomain && siteStem && emailStem && emailStem !== siteStem) &&
    (emailLocal === "events" || emailLocal === "concierge" || emailLocal === "reservations") &&
    !/(gmail|yahoo|outlook|hotmail|icloud)\.com$/i.test(emailDomain);
  const hasHotelHospitalityCue =
    HOTEL_TEXT_RE.test(effectiveCat) ||
    HOTEL_TEXT_RE.test(name) ||
    HOTEL_TEXT_RE.test(hostname) ||
    HOTEL_TEXT_RE.test(emailDomain) ||
    HOTEL_STAY_CTA_RE.test(ctaJoined) ||
    /^stay[-.]/i.test(hostname) ||
    isParentPropertyEventsEmail;

  if (isFoodHospitality && hasHotelHospitalityCue && (input.techBooking === true || isRestaurantCat || HOTEL_STAY_CTA_RE.test(ctaJoined))) {
    const sigs: string[] = [];
    if (HOTEL_TEXT_RE.test(effectiveCat)) sigs.push(`category:${effectiveCat}`);
    if (HOTEL_TEXT_RE.test(name)) sigs.push("inn_or_hotel_name");
    if (HOTEL_STAY_CTA_RE.test(ctaJoined)) sigs.push("hotel_stay_booking_cta");
    if (HOTEL_TEXT_RE.test(emailDomain)) sigs.push(`hospitality_email:${emailDomain}`);
    if (/^stay[-.]/i.test(hostname) || HOTEL_TEXT_RE.test(hostname)) sigs.push(`hotel_domain:${hostname}`);
    if (isParentPropertyEventsEmail) sigs.push(`property_events_email:${emailDomain}`);
    if (input.techBooking === true) sigs.push("existing_reservations");
    return {
      model: "hotel_restaurant",
      reason: "Hotel, inn, or hospitality-group dining room focused on in-house/reservation service.",
      signals: sigs,
      supportsOnlineOrdering: false,
      supportsReservations: true,
      justifiesCustomOrderingPortal: false,
    };
  }

  // 5. Counter-service cafe / fast-casual food
  // Catches fast-casual categories AND cafes labeled "Restaurant" on Maps that run
  // Shopify/Toast/Square Order-Ahead counter service (never matching "Squarespace").
  const isCommerceCms =
    Boolean(cms) && !/squarespace/i.test(cms) && /\b(shopify|square|toast)\b/i.test(cms);
  const hasCounterOrderCta = ctas.some((c) => COUNTER_ORDER_CTA_RE.test(c));
  const hasDineInCue =
    DINE_IN_SIGNAL_RE.test(ctaJoined) || DINE_IN_SIGNAL_RE.test(hero) || input.techBooking === true;
  const domainOrHeroIsCafe =
    /\b(cafe|coffee|matcha|boba|tea|bakery|juice|bowl)\b/i.test(`${hostname.replace(/[^a-z0-9]+/g, " ")} ${hero}`) ||
    /(cafe|coffee|boba|matcha|bakery)/i.test(hostname);

  if (
    isFastCasualCat ||
    (isFoodHospitality &&
      !hasDineInCue &&
      (isCafeCat || domainOrHeroIsCafe) &&
      (hasCounterOrderCta || isCommerceCms || input.hasOrderingCapability === true))
  ) {
    const sigs: string[] = [];
    if (isFastCasualCat) sigs.push(`fast_casual_category:${effectiveCat}`);
    if (domainOrHeroIsCafe) sigs.push("cafe_brand_domain_or_hero");
    if (hasCounterOrderCta) sigs.push("counter_order_cta");
    if (isCommerceCms) sigs.push(`commerce_cms:${cms}`);
    return {
      model: "counter_service_cafe",
      reason: "Counter-service cafe or fast-casual concept built around walk-in and order-ahead pickup rather than table reservations.",
      signals: sigs,
      supportsOnlineOrdering: true,
      supportsReservations: false,
      justifiesCustomOrderingPortal: isMultiLocation,
    };
  }

  // 6. Fine dining / reservation-led sit-down restaurant
  const isUpscaleCuisine =
    UPSCALE_CUISINE_RE.test(effectiveCat) ||
    input.priceRange === "$$$" ||
    input.priceRange === "$$$$";
  const isCasualTakeoutCuisine =
    CASUAL_TAKEOUT_CUISINE_RE.test(effectiveCat) ||
    CASUAL_TAKEOUT_CUISINE_RE.test(hero) ||
    TAKEOUT_CTA_RE.test(ctaJoined);

  if (
    isRestaurantCat &&
    ((isUpscaleCuisine && (input.techBooking === true || input.priceRange === "$$$" || input.priceRange === "$$$$")) ||
      (input.techBooking === true && !isCasualTakeoutCuisine))
  ) {
    const sigs: string[] = [`category:${effectiveCat}`];
    if (isUpscaleCuisine) sigs.push("upscale_or_fine_dining_cuisine");
    if (input.techBooking === true) sigs.push("existing_table_reservations");
    if (input.priceRange) sigs.push(`price_range:${input.priceRange}`);
    return {
      model: "fine_dining_sit_down",
      reason: "Reservation-led sit-down / fine-dining restaurant focused on in-house dining rather than takeout e-commerce.",
      signals: sigs,
      supportsOnlineOrdering: false,
      supportsReservations: true,
      justifiesCustomOrderingPortal: false,
    };
  }

  // 7. Multi-location cafe / boba / bakery chain
  if ((isCafeCat || isBakeryCat) && isMultiLocation) {
    const sigs = [`category:${effectiveCat}`, "multi_location_footprint"];
    if (typeof input.detectedLocationCount === "number" && input.detectedLocationCount >= 2) {
      sigs.push(`detected_locations:${input.detectedLocationCount}`);
    }
    return {
      model: "multi_location_cafe_chain",
      reason: "Multi-location cafe/beverage/bakery brand where centralized multi-store ordering creates clear commercial leverage.",
      signals: sigs,
      supportsOnlineOrdering: true,
      supportsReservations: false,
      justifiesCustomOrderingPortal: true,
    };
  }

  // 8. Walk-up coffee shack / stand / kiosk / drive-thru
  const walkUpText = `${name} ${hero} ${hostname.replace(/[^a-z0-9]+/g, " ")}`;
  if (
    isCafeCat &&
    (WALK_UP_SHACK_RE.test(walkUpText) || /(?:shack|kiosk|drivethru|coffeestand)/i.test(hostname))
  ) {
    return {
      model: "walk_up_coffee_shack",
      reason: "Walk-up coffee shack, stand, or drive-thru operating primarily on in-person window service with a simple menu presence.",
      signals: [`category:${effectiveCat}`, "walk_up_or_shack_format"],
      supportsOnlineOrdering: false,
      supportsReservations: false,
      justifiesCustomOrderingPortal: false,
    };
  }

  // 9. Bakery / retail food business
  if (isBakeryCat) {
    return {
      model: "bakery_retail_food",
      reason: "Bakery or specialty retail food business suitable for standard web ordering/storefront when absent, not table reservations.",
      signals: [`category:${effectiveCat}`],
      supportsOnlineOrdering: true,
      supportsReservations: false,
      justifiesCustomOrderingPortal: isMultiLocation,
    };
  }

  // 10. Specialty coffee shop / independent cafe
  if (isCafeCat) {
    return {
      model: "specialty_coffee_shop",
      reason: "Independent specialty coffee shop or cafe (standard web/commerce integration preferred over custom portals; no table reservations).",
      signals: [`category:${effectiveCat}`],
      supportsOnlineOrdering: true,
      supportsReservations: false,
      justifiesCustomOrderingPortal: false,
    };
  }

  // 11. Casual sit-down restaurant (can legitimately need reservations, ordering, or both)
  if (isRestaurantCat) {
    const sigs = [`category:${effectiveCat}`];
    if (isCasualTakeoutCuisine) sigs.push("casual_dine_in_and_takeout_profile");
    if (isMultiLocation) sigs.push("multi_location_footprint");
    return {
      model: "casual_sit_down_restaurant",
      reason: "Casual full-service sit-down restaurant where table reservations and/or direct online ordering may each be independently relevant.",
      signals: sigs,
      supportsOnlineOrdering: true,
      supportsReservations: true,
      justifiesCustomOrderingPortal: isMultiLocation,
    };
  }

  // 12. Appointment-based professional/personal service
  if (APPOINTMENT_SERVICE_RE.test(effectiveCat)) {
    return {
      model: "appointment_service",
      reason: "Appointment-driven service business where self-serve scheduling and intake workflows are core conversion paths.",
      signals: [`category:${effectiveCat}`],
      supportsOnlineOrdering: false,
      supportsReservations: true,
      justifiesCustomOrderingPortal: false,
    };
  }

  // 13. Physical retail storefront (non-food)
  if (RETAIL_CATEGORY_RE.test(effectiveCat)) {
    return {
      model: "retail_storefront",
      reason: "Physical retail storefront (evaluated for e-commerce storefront, not hospitality food ordering or table reservations).",
      signals: [`category:${effectiveCat}`],
      supportsOnlineOrdering: false,
      supportsReservations: false,
      justifiesCustomOrderingPortal: false,
    };
  }

  return {
    model: "general_local_business",
    reason: "General local business without specialized hospitality or appointment-only classification.",
    signals: effectiveCat ? [`category:${effectiveCat}`] : [],
    supportsOnlineOrdering: false,
    supportsReservations: false,
    justifiesCustomOrderingPortal: false,
  };
}
