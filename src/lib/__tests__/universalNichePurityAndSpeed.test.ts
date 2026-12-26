import { describe, it } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV ??= "test";
process.env.SUPABASE_URL ??= "https://example-project.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test-service-role-key";
process.env.SUPABASE_JWT_SECRET ??= "test-jwt-secret";
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/testdb";
process.env.ALLOWED_ORIGIN ??= "http://localhost:5173";

import { evaluateNicheRelevance } from "../nicheRelevance.js";
import { isValidEmail } from "../leadValidation.js";
import { DEFAULT_SUB_AREAS, getAreasForCity } from "../geo/cityAreas.js";
import { runAreaWorkerPool } from "../../discovery/googleAreaPool.js";
const { getOrCreatePlanBrandState, clearPlanBrandState } = await import("../../jobs/discoveryPlanJob.js");

describe("Universal Niche Purity & Cloud Speed Optimizations", () => {
  it("enforces pure Coffee Shop matching and rejects all Iteration #8 off-niche leaks", () => {
    for (const [name, cat] of [
      ["Saint Coffee", "Coffee shop"],
      ["Paper Tiger Cafe", "Cafe"],
      ["Irving Farm", "Coffee roasters"],
      ["Horizon Line", "Coffee roastery"],
      ["La Cabra", "Espresso bar"],
      ["Corner Kiosk", "Coffee stand"],
      ["Whiskers", "Cat cafe"],
    ]) {
      assert.equal(evaluateNicheRelevance("Coffee Shop", cat, name).status, "match", `Expected match for ${name} (${cat})`);
    }

    for (const [name, cat] of [
      ["Greater Des Moines Botanical Garden", "Botanical garden"],
      ["Rock Town Distillery", "Distillery"],
      ["Watson's Mystery Cafe", "Dinner theater"],
      ["Gateway Market - Specialty Grocery with Café", "Natural goods store"],
      ["Two Sisters Uptown", "Caterer"],
      ["Mullets Restaurant Des Moines", "Breakfast restaurant"],
      ["Railroad Bill's Dining Car", "Breakfast restaurant"],
      ["Big Bad Breakfast-Charleston", "Breakfast restaurant"],
      ["Bien Cuit", "Bakery"],
      ["Blue Sky Bagels", "Bagel shop"],
      ["Mojo Donuts", "Donut shop"],
      ["Boba Guys", "Bubble tea store"],
      ["Cha Cha Matcha", "Tea house"],
      ["Espresso Machines Inc", "Coffee machine supplier"],
    ]) {
      assert.equal(evaluateNicheRelevance("Coffee Shop", cat, name).status, "mismatch", `Expected mismatch for ${name} (${cat})`);
    }
  });

  it("enforces pure Dentist matching and rejects dental labs, supply stores, and other medical niches", () => {
    for (const cat of [
      "Dentist",
      "Cosmetic dentist",
      "Pediatric dentist",
      "Dental clinic",
      "Dental office",
      "Orthodontist",
      "Endodontist",
      "Periodontist",
      "Oral surgeon",
      "Emergency dental service",
    ]) {
      assert.equal(evaluateNicheRelevance("Dentist", cat, "Bright Dental").status, "match", `Expected match for ${cat}`);
    }

    for (const cat of [
      "Dental laboratory",
      "Dental supply store",
      "Dental school",
      "Teeth whitening service",
      "Medical clinic",
      "Optometrist",
      "Chiropractor",
      "Pharmacy",
      "Veterinarian",
    ]) {
      assert.equal(evaluateNicheRelevance("Dentist", cat, "Dental Lab").status, "mismatch", `Expected mismatch for ${cat}`);
    }
  });

  it("enforces pure allowlists across Hair Salon, Nail Salon, Chiropractic, Physical Therapy, Plumbing, Bar, Restaurant, Auto Repair, and Custom Niches", () => {
    assert.equal(evaluateNicheRelevance("Hair Salon", "Hair salon", "Cut Studio").status, "match");
    assert.equal(evaluateNicheRelevance("Hair Salon", "Nail salon", "Cut Studio").status, "mismatch");
    assert.equal(evaluateNicheRelevance("Hair Salon", "Laser hair removal service", "Laser").status, "mismatch");

    assert.equal(evaluateNicheRelevance("Nail Salon", "Nail salon", "Polished").status, "match");
    assert.equal(evaluateNicheRelevance("Nail Salon", "Beauty salon", "Polished").status, "mismatch");

    assert.equal(evaluateNicheRelevance("Chiropractic Clinic", "Chiropractor", "Align").status, "match");
    assert.equal(evaluateNicheRelevance("Chiropractic Clinic", "Physical therapist", "Align").status, "mismatch");
    assert.equal(evaluateNicheRelevance("Physical Therapy", "Physical therapist", "Motion PT").status, "match");

    assert.equal(evaluateNicheRelevance("Plumbing", "Plumber", "Roto Pro").status, "match");
    assert.equal(evaluateNicheRelevance("Plumbing", "Plumbing supply store", "Roto Supply").status, "mismatch");

    assert.equal(evaluateNicheRelevance("Bar & Lounge", "Cocktail bar", "Velvet").status, "match");
    assert.equal(evaluateNicheRelevance("Bar & Lounge", "Espresso bar", "Velvet").status, "mismatch");

    assert.equal(evaluateNicheRelevance("Restaurant", "Italian restaurant", "Osteria").status, "match");
    assert.equal(evaluateNicheRelevance("Restaurant", "Coffee shop", "Cafe Bistro").status, "mismatch");
    assert.equal(evaluateNicheRelevance("Restaurant", "Health food store", "Fresh").status, "mismatch");

    assert.equal(evaluateNicheRelevance("Auto Repair", "Auto repair shop", "Joe's").status, "match");
    assert.equal(evaluateNicheRelevance("Auto Repair", "Car dealer", "Joe's Auto").status, "mismatch");
    assert.equal(evaluateNicheRelevance("Auto Repair", "Auto parts store", "Joe's Parts").status, "mismatch");

    // Custom user-typed niche outside catalog
    assert.equal(evaluateNicheRelevance("Solar Panel Installer", "Solar energy contractor", "SunPower").status, "match");
    assert.equal(evaluateNicheRelevance("Solar Panel Installer", "Roofing contractor", "RoofCo").status, "mismatch");
  });

  it("rejects .comv and common single-letter .com typo TLDs while accepting valid emails", () => {
    assert.equal(isValidEmail("info@goodearthcoffee.comv"), false);
    assert.equal(isValidEmail("hello@cafe.comn"), false);
    assert.equal(isValidEmail("hello@cafe.comb"), false);
    assert.equal(isValidEmail("info@goodearthcoffee.com"), true);
  });

  it("eliminates overlapping Downtown synonyms from DEFAULT_SUB_AREAS and curates Tier-2 US cities", () => {
    assert.equal(DEFAULT_SUB_AREAS.includes("City Center"), false);
    assert.equal(DEFAULT_SUB_AREAS.includes("Central"), false);
    assert.equal(DEFAULT_SUB_AREAS.includes("Business District"), false);
    assert.ok((getAreasForCity("US", "Boise") ?? []).length >= 8);
    assert.ok((getAreasForCity("US", "Des Moines") ?? []).length >= 8);
    assert.ok((getAreasForCity("US", "Cleveland") ?? []).length >= 8);
    assert.ok((getAreasForCity("US", "Charleston") ?? []).length >= 8);
  });

  it("tracks seenPlaceIds across the plan in PlanBrandState for 0ms intra-run dedup", () => {
    const planId = "test-plan-seen-place-ids";
    clearPlanBrandState(planId);
    const state = getOrCreatePlanBrandState(planId);
    assert.equal(state.seenPlaceIds.size, 0);
    state.seenPlaceIds.add("ChIJTestPlace1");
    assert.equal(getOrCreatePlanBrandState(planId).seenPlaceIds.has("ChIJTestPlace1"), true);
    clearPlanBrandState(planId);
    assert.equal(getOrCreatePlanBrandState(planId).seenPlaceIds.size, 0);
    clearPlanBrandState(planId);
  });

  it("counts healthy 0-accepted areas (even with rejected discoveries) toward zero_yield_limit fairness", async () => {
    const areas = ["Area-1", "Area-2", "Area-3", "Area-4"];
    let idx = 0;
    const res = await runAreaWorkerPool({
      configuredWorkers: 1,
      totalCuratedAreas: areas.length,
      availableCapacity: 1,
      maxConsecutiveZeroYieldAreas: 2,
      claimNextArea: async () => areas[idx++],
      runArea: async () => ({
        discovered: 25,
        accepted: 0,
        rejected: 25,
        duplicates: 0,
        exhausted: true,
        failed: false,
      }),
    });

    assert.equal(res.stoppedReason, "zero_yield_limit");
    assert.equal(res.areasProcessed.length, 2);
    assert.equal(res.consecutiveZeroYieldCount, 2);
  });
});
