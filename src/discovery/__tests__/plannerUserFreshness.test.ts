import test from "node:test";
import assert from "node:assert/strict";
import {
  computeUserCityFreshnessMultiplier,
  rankDiscoveryTargets,
  type DiscoveryScopeTarget,
  type UserCityExposure,
} from "../planner.js";
import type { CountryInfo } from "../../lib/geo/countries.js";

const US: CountryInfo = {
  code: "US",
  name: "United States",
  region: "North America",
  currency: "USD",
  incomeTier: "high",
  majorCities: ["New York", "Los Angeles", "Chicago", "Houston", "Philadelphia", "Austin", "Seattle"],
} as CountryInfo;

const targets: DiscoveryScopeTarget[] = US.majorCities.map((city) => ({ country: US, city }));

test("fresh user (zero exposure) still starts in highest-yield major hubs", () => {
  const stats = new Map<string, any>();
  const areaAgg = new Map<string, { accepted: number; discovered: number }>([
    ["US:New York", { accepted: 35, discovered: 100 }],
    ["US:Los Angeles", { accepted: 32, discovered: 100 }],
    ["US:Chicago", { accepted: 28, discovered: 100 }],
  ]);

  const ranked = rankDiscoveryTargets(targets, stats, areaAgg, new Map());
  assert.deepEqual(
    ranked.slice(0, 3).map((t) => t.city),
    ["New York", "Los Angeles", "Chicago"],
  );
});

test("repeat user with heavily mined NY/LA/Chicago/Houston automatically starts in untouched major metros", () => {
  const stats = new Map<string, any>();
  const areaAgg = new Map<string, { accepted: number; discovered: number }>([
    ["US:New York", { accepted: 302, discovered: 997 }],
    ["US:Los Angeles", { accepted: 261, discovered: 861 }],
    ["US:Chicago", { accepted: 197, discovered: 695 }],
    ["US:Houston", { accepted: 118, discovered: 600 }],
  ]);
  const userExp = new Map<string, UserCityExposure>([
    ["US:New York", { accepted: 302, discovered: 997, runs: 8, lastRunMs: 1000 }],
    ["US:Los Angeles", { accepted: 261, discovered: 861, runs: 9, lastRunMs: 900 }],
    ["US:Chicago", { accepted: 197, discovered: 695, runs: 8, lastRunMs: 800 }],
    ["US:Houston", { accepted: 118, discovered: 600, runs: 8, lastRunMs: 850 }],
  ]);

  const ranked = rankDiscoveryTargets(targets, stats, areaAgg, userExp);
  assert.deepEqual(
    ranked.slice(0, 3).map((t) => t.city),
    ["Philadelphia", "Austin", "Seattle"],
  );
  // Depleted cities remain in the queue at the back (never dropped or dead-ended)
  assert.equal(ranked.length, targets.length);
  assert.ok(ranked.slice(3).map((t) => t.city).includes("New York"));
});

test("power user who has cycled all cities returns to least-saturated cities first", () => {
  const stats = new Map<string, any>();
  const areaAgg = new Map<string, { accepted: number; discovered: number }>();
  const userExp = new Map<string, UserCityExposure>([
    ["US:New York", { accepted: 300, discovered: 900, runs: 8, lastRunMs: 5000 }],
    ["US:Los Angeles", { accepted: 250, discovered: 800, runs: 7, lastRunMs: 4000 }],
    ["US:Chicago", { accepted: 200, discovered: 700, runs: 6, lastRunMs: 3000 }],
    ["US:Houston", { accepted: 150, discovered: 600, runs: 5, lastRunMs: 2000 }],
    ["US:Philadelphia", { accepted: 40, discovered: 120, runs: 2, lastRunMs: 1500 }],
    ["US:Austin", { accepted: 20, discovered: 60, runs: 1, lastRunMs: 1200 }],
    ["US:Seattle", { accepted: 10, discovered: 30, runs: 1, lastRunMs: 1000 }],
  ]);

  const ranked = rankDiscoveryTargets(targets, stats, areaAgg, userExp);
  assert.deepEqual(
    ranked.slice(0, 3).map((t) => t.city),
    ["Seattle", "Austin", "Philadelphia"],
  );
  assert.ok(computeUserCityFreshnessMultiplier(userExp.get("US:New York")) > 0);
});
