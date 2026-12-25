import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processDiscoveredCandidate } from "../../discovery/candidatePipeline.js";
import { buildContactUpdate } from "../contactMerge.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * In-memory simulator of Migration 063's `upsert_business_from_fingerprints`
 * identity hierarchy + per-identity async mutex (mirroring pg_advisory_xact_lock).
 */
class BranchUpsertStore {
  private rows: Array<{
    id: string;
    name: string;
    place_id: string | null;
    website: string | null;
    phone: string | null;
    email: string | null;
    fingerprints: string[];
  }> = [];
  private locks = new Map<string, Promise<void>>();
  private seq = 0;
  public transientFailuresRemaining = 0;

  private async withLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(keys)].sort();
    const releases: Array<() => void> = [];
    for (const k of sorted) {
      while (this.locks.has(k)) {
        await this.locks.get(k);
      }
      let release!: () => void;
      const p = new Promise<void>((res) => {
        release = res;
      });
      this.locks.set(k, p);
      releases.push(() => {
        this.locks.delete(k);
        release();
      });
    }
    try {
      return await fn();
    } finally {
      for (const rel of releases.reverse()) rel();
    }
  }

  async upsert(params: {
    name: string;
    place_id: string | null;
    website?: string | null;
    phone?: string | null;
    email?: string | null;
    fingerprints: string[];
  }): Promise<{ business_id: string | null; action: "inserted" | "updated" | "ambiguous" }> {
    if (this.transientFailuresRemaining > 0) {
      this.transientFailuresRemaining -= 1;
      throw new Error("transient connection reset");
    }

    const fps = [...new Set(params.fingerprints)].sort();
    if (params.place_id && !fps.includes(`place:${params.place_id.toLowerCase()}`)) {
      fps.push(`place:${params.place_id.toLowerCase()}`);
      fps.sort();
    }

    return this.withLocks(fps, async () => {
      // Yield once so concurrent callers truly interleave on the lock
      await Promise.resolve();

      let matches: typeof this.rows = [];
      if (params.place_id) {
        matches = this.rows.filter((r) => r.place_id === params.place_id);
        if (matches.length === 0) {
          const fpKey = `place:${params.place_id.toLowerCase()}`;
          matches = this.rows.filter((r) => r.place_id === null && r.fingerprints.includes(fpKey));
        }
      } else {
        matches = this.rows.filter((r) => r.fingerprints.some((f) => fps.includes(f)));
      }

      if (matches.length > 1) {
        return { business_id: null, action: "ambiguous" };
      }

      if (matches.length === 1) {
        const row = matches[0];
        if (!params.place_id && row.place_id !== null) {
          return { business_id: null, action: "ambiguous" };
        }
        if (!row.place_id && params.place_id) row.place_id = params.place_id;
        row.fingerprints = [...new Set([...row.fingerprints, ...fps])].sort();
        const contactPatch = buildContactUpdate(row, params, { countryCode: "US" });
        if (typeof contactPatch.email === "string") row.email = contactPatch.email;
        if (typeof contactPatch.phone === "string") row.phone = contactPatch.phone;
        if (typeof contactPatch.website === "string") row.website = contactPatch.website;
        return { business_id: row.id, action: "updated" };
      }

      this.seq += 1;
      const id = `biz-${this.seq}`;
      this.rows.push({
        id,
        name: params.name,
        place_id: params.place_id,
        website: params.website ?? null,
        phone: params.phone ?? null,
        email: params.email ?? null,
        fingerprints: fps,
      });
      return { business_id: id, action: "inserted" };
    });
  }

  getAll() {
    return this.rows;
  }
}

test("Identity: same Place ID updates; different Place IDs sharing website/phone remain distinct branches", async () => {
  const store = new BranchUpsertStore();

  // Branch A
  const b1 = await store.upsert({
    name: "Urth Caffé Santa Monica",
    place_id: "0x80c2bad4:0x1",
    website: "https://urthcaffe.com",
    phone: "+1 (310) 314-7040",
    fingerprints: ["web:urthcaffe.com", "tel:3103147040"],
  });
  assert.equal(b1.action, "inserted");

  // Same Place ID + same website -> updates same branch
  const b1Again = await store.upsert({
    name: "Urth Caffé Santa Monica",
    place_id: "0x80c2bad4:0x1",
    website: "https://urthcaffe.com",
    phone: "+1 (310) 314-7040",
    email: "sm@urthcaffe.com",
    fingerprints: ["web:urthcaffe.com", "tel:3103147040"],
  });
  assert.equal(b1Again.action, "updated");
  assert.equal(b1Again.business_id, b1.business_id);

  // Different Place ID + same website -> distinct branch
  const b2 = await store.upsert({
    name: "Urth Caffé DTLA",
    place_id: "0x80c2c63b:0x2",
    website: "https://urthcaffe.com",
    phone: "+1 (213) 797-4534",
    fingerprints: ["web:urthcaffe.com", "tel:2137974534"],
  });
  assert.equal(b2.action, "inserted");
  assert.notEqual(b2.business_id, b1.business_id);

  // Different Place ID + same phone + same website -> distinct branch
  const b3 = await store.upsert({
    name: "Urth Caffé Beverly Hills",
    place_id: "0x80c2bb00:0x3",
    website: "https://urthcaffe.com",
    phone: "+1 (310) 314-7040",
    fingerprints: ["web:urthcaffe.com", "tel:3103147040"],
  });
  assert.equal(b3.action, "inserted");
  assert.notEqual(b3.business_id, b1.business_id);
  assert.notEqual(b3.business_id, b2.business_id);

  // Branch with no website & missing/changed phone
  const b4 = await store.upsert({
    name: "Local Alley Espresso",
    place_id: "0x80c2cc00:0x4",
    website: null,
    phone: null,
    fingerprints: ["name:local alley espresso|los angeles"],
  });
  assert.equal(b4.action, "inserted");

  // Place-ID-less upsert matching multiple branches returns ambiguous
  const amb = await store.upsert({
    name: "Urth Caffé",
    place_id: null,
    fingerprints: ["web:urthcaffe.com"],
  });
  assert.equal(amb.action, "ambiguous");
  assert.equal(store.getAll().length, 4);
});

test("Concurrency: same Place ID, different branches sharing website, cross-user sharing, and transient retry", async () => {
  const store = new BranchUpsertStore();

  // Two workers upserting the SAME Place ID simultaneously -> 1 insert, 1 update, zero duplicates
  const [r1, r2] = await Promise.all([
    store.upsert({
      name: "Think Coffee Tribeca",
      place_id: "0x89c25a20:0x1",
      website: "https://thinkcoffee.com",
      fingerprints: ["web:thinkcoffee.com"],
    }),
    store.upsert({
      name: "Think Coffee Tribeca",
      place_id: "0x89c25a20:0x1",
      website: "https://thinkcoffee.com",
      fingerprints: ["web:thinkcoffee.com"],
    }),
  ]);
  assert.equal(r1.business_id, r2.business_id);
  assert.deepEqual([r1.action, r2.action].sort(), ["inserted", "updated"]);

  // Two workers upserting DIFFERENT branches sharing a website simultaneously -> 2 distinct rows
  const [c1, c2] = await Promise.all([
    store.upsert({
      name: "Think Coffee Mercer",
      place_id: "0x89c25998:0x2",
      website: "https://thinkcoffee.com",
      fingerprints: ["web:thinkcoffee.com"],
    }),
    store.upsert({
      name: "Think Coffee Bowery",
      place_id: "0x89c25999:0x3",
      website: "https://thinkcoffee.com",
      fingerprints: ["web:thinkcoffee.com"],
    }),
  ]);
  assert.equal(c1.action, "inserted");
  assert.equal(c2.action, "inserted");
  assert.notEqual(c1.business_id, c2.business_id);
  assert.equal(store.getAll().length, 3);

  // Transient DB failure followed by retry succeeds cleanly
  store.transientFailuresRemaining = 1;
  await assert.rejects(
    () =>
      store.upsert({
        name: "Think Coffee Mercer",
        place_id: "0x89c25998:0x2",
        website: "https://thinkcoffee.com",
        fingerprints: ["web:thinkcoffee.com"],
      }),
    /transient connection reset/,
  );
  const retryRes = await store.upsert({
    name: "Think Coffee Mercer",
    place_id: "0x89c25998:0x2",
    website: "https://thinkcoffee.com",
    fingerprints: ["web:thinkcoffee.com"],
  });
  assert.equal(retryRes.action, "updated");
  assert.equal(retryRes.business_id, c1.business_id);
});

test("candidatePipeline handles ambiguous upsert cleanly without system_error_upsert_failed", async () => {
  const events: any[] = [];
  const res = await processDiscoveredCandidate(
    {
      lead: {
        name: "Ambiguous Chain",
        address: "100 Main St, NY",
        maps_link: "https://www.google.com/maps/place/?q=place_id:place_amb_1",
        place_id: "place_amb_1",
        rating: 4.6,
        reviews: 45,
        website: "https://chain.com",
        phone: "+1 (312) 783-8373",
      } as any,
      planId: "plan-amb",
      effectiveScoutId: 1,
      requestedChannels: ["website", "phone"],
      userId: "user-1",
      region: "United States",
      scrapeJobId: "job-1",
    },
    {
      db: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null }),
              eq: () => ({ maybeSingle: async () => ({ data: null }) }),
            }),
          }),
        }),
      } as any,
      upsertBusinessFromEngineLead: async () => {
        throw new Error('Ambiguous business match for candidate "Ambiguous Chain"');
      },
      publishDiscoveryLiveEvent: (ev: any) => {
        events.push(ev);
      },
    },
  );
  assert.deepEqual(res, { outcome: "rejected", reason: "ambiguous_business_match" });
  assert.ok(events.some((e) => e.type === "candidate_rejected" && e.reason === "ambiguous_business_match"));

  const planJobSrc = readFileSync(path.join(here, "../../jobs/discoveryPlanJob.ts"), "utf8");
  assert.match(planJobSrc, /message\.includes\("Ambiguous business match"\)/);
});
