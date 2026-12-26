/**
 * MAST — Phase 4.4: Business-to-Lead Synchronization, Server Summary (>1,000 Rows),
 * and Legacy Trust Endpoint Hardening Integration Tests
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { env } from "../../../config/env.js";
import { leadsRouter, leadsDeps, resetLeadsRateLimiter } from "../leads.js";
import {
  intelligenceRouter,
  trustDeps,
  resetIntelligenceRateLimiters,
} from "../intelligence.js";
import { leadsToCSV, leadsToXLSX, parseRfc4180Csv } from "../../../lib/leadExport.js";
import type { Lead } from "../../../lib/api.js";

type MockLeadRow = Record<string, unknown>;
type MockBizRow = Record<string, unknown>;

function createMockDb(initialLeads: MockLeadRow[], initialBusinesses: MockBizRow[]) {
  const leads = initialLeads;
  const businesses = initialBusinesses;

  return {
    leads,
    businesses,
    from(table: string) {
      let rows: Record<string, unknown>[] =
        table === "leads"
          ? [...leads]
          : table === "businesses"
            ? [...businesses]
            : [];

      const builder: any = {
        select() {
          return builder;
        },
        eq(col: string, val: unknown) {
          rows = rows.filter((r) => r[col] === val);
          return builder;
        },
        in(col: string, vals: unknown[]) {
          const set = new Set(vals);
          rows = rows.filter((r) => set.has(r[col]));
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          const asc = opts?.ascending !== false;
          rows = [...rows].sort((a, b) => {
            const av = a[col] as any;
            const bv = b[col] as any;
            if (av === bv) return 0;
            return (av < bv ? -1 : 1) * (asc ? 1 : -1);
          });
          return builder;
        },
        range(fromIdx: number, toIdx: number) {
          rows = rows.slice(fromIdx, toIdx + 1);
          return builder;
        },
        limit(n: number) {
          rows = rows.slice(0, n);
          return builder;
        },
        maybeSingle: async () => ({
          data: rows[0] ?? null,
          error: null,
        }),
        single: async () => ({
          data: rows[0] ?? null,
          error: rows[0] ? null : { message: "not found" },
        }),
        then(resolve: any, reject: any) {
          return Promise.resolve({ data: rows, error: null, count: rows.length }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

function makeTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/v1/leads", leadsRouter);
  app.use("/v1/intelligence", intelligenceRouter);
  app.use((err: any, _req: any, res: any, _next: any) => {
    res.status(500).json({ error: err?.message ?? "internal" });
  });
  return app;
}

describe("Phase 4.4 — Business-to-Lead Sync, Summary Pagination (>1,000 Rows) & Hardened Trust Projection", () => {
  const origLeadsDb = leadsDeps.db;
  const origLeadsCtx = leadsDeps.resolveWorkspaceContext;
  const origTrustDb = trustDeps.db;
  const origTrustCtx = trustDeps.resolveWorkspaceContext;

  const tokenUserA = jwt.sign({ sub: "user-a", email: "a@test.com" }, env.SUPABASE_JWT_SECRET, { algorithm: "HS256" });
  const tokenUserB = jwt.sign({ sub: "user-b", email: "b@test.com" }, env.SUPABASE_JWT_SECRET, { algorithm: "HS256" });

  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    resetLeadsRateLimiter();
    resetIntelligenceRateLimiters();
    const app = makeTestApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    leadsDeps.db = origLeadsDb;
    leadsDeps.resolveWorkspaceContext = origLeadsCtx;
    trustDeps.db = origTrustDb;
    trustDeps.resolveWorkspaceContext = origTrustCtx;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("1. GET /v1/leads/summary aggregates 1,450 workspace leads (beyond 1,000-row PostgREST cap) with exact archive/disqualified/stage counts and strict workspace isolation", async () => {
    const TOTAL_A = 1450;
    const nowIso = new Date().toISOString();
    const leadsA: MockLeadRow[] = [];
    const businesses: MockBizRow[] = [];

    for (let i = 1; i <= TOTAL_A; i += 1) {
      const bizId = `biz-a-${i}`;
      const status =
        i <= 400
          ? "discovered" // legacy -> new
          : i <= 750
            ? "called" // contacted
            : i <= 1050
              ? "replied"
              : i <= 1250
                ? "meeting_booked"
                : i <= 1350
                  ? "won" // legacy -> closed
                  : "dead";
      leadsA.push({
        id: i,
        user_id: "user-a",
        business_id: bizId,
        business_name: `Biz A ${i}`,
        status,
        follow_up_at: i <= 50 ? nowIso : null,
        last_contacted_at: i <= 100 ? nowIso : null,
        created_at: nowIso,
        updated_at: nowIso,
      });
      businesses.push({
        id: bizId,
        is_disqualified: i > 1350 && i <= 1380, // 30 disqualified
        archived_at: i <= 25 ? nowIso : null, // 25 archived
      });
    }

    // Add 300 leads belonging to another workspace (user-b) that MUST NEVER appear in user-a's summary
    const leadsB: MockLeadRow[] = Array.from({ length: 300 }, (_, idx) => ({
      id: 9000 + idx,
      user_id: "user-b",
      business_id: null,
      business_name: `Biz B ${idx}`,
      status: "closed",
      follow_up_at: nowIso,
      last_contacted_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    }));

    const db = createMockDb([...leadsA, ...leadsB], businesses);
    leadsDeps.db = db;
    leadsDeps.resolveWorkspaceContext = async (uid: string) => ({
      workspaceOwnerId: uid,
      isOwner: true,
      role: "owner",
    });

    const resA = await fetch(`${baseUrl}/v1/leads/summary`, {
      headers: { Authorization: `Bearer ${tokenUserA}` },
    });
    assert.equal(resA.status, 200);
    const bodyA = (await resA.json()) as any;

    assert.equal(bodyA.summary.totalLeads, 1450);
    assert.equal(bodyA.summary.archivedCount, 25);
    assert.equal(bodyA.summary.disqualifiedCount, 30);
    assert.equal(bodyA.summary.dead, 100);
    // 1450 - 100 dead (which includes the 30 disqualified) - 25 archived = 1325 active
    assert.equal(bodyA.summary.activeLeads, 1325);
    assert.equal(bodyA.summary.closed, 100);
    assert.equal(bodyA.summary.meetingBooked, 300); // 200 meeting_booked + 100 closed
    assert.equal(bodyA.summary.replied, 600); // 300 replied + 200 meeting + 100 closed
    assert.equal(bodyA.summary.contacted, 950); // 350 called + 600 replied+
    assert.equal(bodyA.summary.followupsDue, 50);
    assert.equal(bodyA.summary.messagesThisWeek, 100);
    assert.deepEqual(bodyA.stageCounts, {
      new: 400,
      contacted: 350,
      replied: 300,
      meeting: 200,
      won: 100,
      dead: 100,
    });

    // User B sees ONLY their own 300 leads
    const resB = await fetch(`${baseUrl}/v1/leads/summary`, {
      headers: { Authorization: `Bearer ${tokenUserB}` },
    });
    assert.equal(resB.status, 200);
    const bodyB = (await resB.json()) as any;
    assert.equal(bodyB.summary.totalLeads, 300);
    assert.equal(bodyB.summary.closed, 300);
  });

  it("2. business mutations (verified->conflicting, unreachable website, disqualified, archived->restored, insufficient_evidence) immediately synchronize across /v1/leads/:id, /v1/intelligence/trust/:id, CSV, and XLSX without leaking raw JSON", async () => {
    const bizRow: MockBizRow = {
      id: "biz-sync-1",
      place_id: "ChIJSyncCoffee1",
      name: "Sync Coffee Co",
      category: "Coffee shop",
      niche: "Coffee Shop",
      address: "100 Main St, Austin, TX 78701",
      region: "Texas",
      country_code: "US",
      website: "https://synccoffee.com",
      email: "hello@synccoffee.com",
      phone: "+15125550199",
      instagram: "https://www.instagram.com/synccoffee/",
      emails: ["hello@synccoffee.com"],
      phones: ["+15125550199"],
      linkedin: null,
      reviews_rating: 4.8,
      reviews_count: 240,
      confidence: 92,
      is_disqualified: false,
      disqualify_reason: null,
      archived_at: null,
      archived_reason: null,
      signals: {
        website_reachable: true,
        secret_internal_scraper_dump: "MUST_NEVER_BE_EXPOSED",
      },
      raw_data: {
        city: "Austin",
        categories: ["Coffee shop", "Cafe"],
        raw_html: "<html>SECRET</html>",
      },
      field_provenance: {
        email: { status: "verified", confidence: 95, reason: "owned_domain", source: "website", verified_at: "2026-12-20T00:00:00Z", raw_debug_blob: "LEAK_TEST" },
        website: { status: "verified", confidence: 96, reason: "owned_domain_reachable", source: "google_maps", verified_at: "2026-12-20T00:00:00Z" },
        phone: { status: "verified", confidence: 90, reason: "maps_match", source: "google_maps", verified_at: "2026-12-20T00:00:00Z" },
        instagram: { status: "verified", confidence: 90, reason: "website_backlink", source: "website", verified_at: "2026-12-20T00:00:00Z" },
        address: { status: "verified", confidence: 95, reason: "maps_match", source: "google_maps", verified_at: "2026-12-20T00:00:00Z" },
        internal_unallowlisted_key: { foo: "bar" },
      },
    };

    const leadRow: MockLeadRow = {
      id: 77,
      user_id: "user-a",
      business_id: "biz-sync-1",
      business_name: "Sync Coffee Co",
      email: "hello@synccoffee.com",
      phone: "+15125550199",
      website: "https://synccoffee.com",
      instagram_handle: "https://www.instagram.com/synccoffee/",
      niche: "Coffee Shop",
      category: "Coffee shop",
      location: "100 Main St, Austin, TX 78701",
      status: "replied",
      opportunity_score: 84,
      opportunity_audit_status: "scored",
      opportunity_score_source: "council_v1",
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-20T00:00:00Z",
    };

    const db = createMockDb([leadRow], [bizRow]);
    leadsDeps.db = db;
    trustDeps.db = db;
    const ctx = async (uid: string) => ({ workspaceOwnerId: uid, isOwner: true, role: "owner" as const });
    leadsDeps.resolveWorkspaceContext = ctx;
    trustDeps.resolveWorkspaceContext = ctx;

    // Cross-workspace isolation on /v1/intelligence/trust/:leadId
    const crossTrustRes = await fetch(`${baseUrl}/v1/intelligence/trust/77`, {
      headers: { Authorization: `Bearer ${tokenUserB}` },
    });
    assert.equal(crossTrustRes.status, 404);

    // Mutate authoritative business + audit state after delivery:
    // 1) email verified -> conflicting, 2) website unreachable, 3) disqualified, 4) archived, 5) audit -> insufficient_evidence
    (bizRow.field_provenance as any).email = {
      status: "conflicting",
      confidence: 50,
      reason: "domain_mismatch_after_reverify",
      source: "reverify",
      verified_at: "2026-12-26T00:00:00Z",
      raw_debug_blob: "LEAK_TEST",
    };
    (bizRow.signals as any).website_reachable = false;
    bizRow.is_disqualified = true;
    bizRow.disqualify_reason = "permanently_closed";
    bizRow.archived_at = "2026-12-26T10:00:00Z";
    bizRow.archived_reason = "repeated_verification_failures";
    leadRow.opportunity_audit_status = "insufficient_evidence";

    const [leadRes, trustRes] = await Promise.all([
      fetch(`${baseUrl}/v1/leads/77`, { headers: { Authorization: `Bearer ${tokenUserA}` } }),
      fetch(`${baseUrl}/v1/intelligence/trust/77`, { headers: { Authorization: `Bearer ${tokenUserA}` } }),
    ]);
    assert.equal(leadRes.status, 200);
    assert.equal(trustRes.status, 200);

    const hydratedLead = ((await leadRes.json()) as { lead: Lead }).lead;
    const trustJson = (await trustRes.json()) as any;
    const trustRawStr = JSON.stringify(trustJson);

    // Zero raw JSON leakage on hardened /v1/intelligence/trust/:leadId
    assert.equal(trustRawStr.includes("LEAK_TEST"), false);
    assert.equal(trustRawStr.includes("MUST_NEVER_BE_EXPOSED"), false);
    assert.equal(trustRawStr.includes("internal_unallowlisted_key"), false);

    // Hydrated Lead & Trust endpoint agree 100% on every mutated authoritative field
    assert.equal(hydratedLead.contactProvenance?.email?.status, "conflicting");
    assert.equal(trustJson.fieldTrust.email.status, "conflicting");
    assert.equal(hydratedLead.websiteReachable, false);
    assert.equal(trustJson.websiteReachable, false);
    assert.equal(hydratedLead.isDisqualified, true);
    assert.equal(trustJson.isDisqualified, true);
    assert.equal(hydratedLead.archivedAt, "2026-12-26T10:00:00Z");
    assert.equal(trustJson.archivedAt, "2026-12-26T10:00:00Z");
    assert.equal(trustJson.archivedReason, "repeated_verification_failures");

    // CSV & XLSX exports reflect the exact same mutated state (conflicting email, unverified unreachable website, disqualified, archived, blank score)
    const parsedCsv = parseRfc4180Csv(leadsToCSV([hydratedLead]));
    const getCsv = (col: string) => parsedCsv[1][parsedCsv[0].indexOf(col)];
    assert.equal(getCsv("Email Status"), "conflicting");
    assert.equal(getCsv("Website Reachable"), "false");
    assert.equal(getCsv("Website Status"), "unverified");
    assert.equal(getCsv("Disqualified"), "true");
    assert.equal(getCsv("Archived"), "true");
    assert.equal(getCsv("Opportunity Score"), "");
    assert.equal(getCsv("Opportunity Audit Status"), "insufficient_evidence");

    const xlsxStr = new TextDecoder().decode(leadsToXLSX([hydratedLead]));
    assert.ok(xlsxStr.includes("conflicting"));
    assert.ok(xlsxStr.includes("permanently_closed"));
    assert.ok(xlsxStr.includes("insufficient_evidence"));
    assert.equal(xlsxStr.includes(">84</v>"), false); // Stale score 84 must NOT appear

    // Now restore the business (unarchive + reinstate) and verify immediate propagation
    bizRow.archived_at = null;
    bizRow.archived_reason = null;
    bizRow.is_disqualified = false;
    bizRow.disqualify_reason = null;

    const [restoredLeadRes, restoredTrustRes] = await Promise.all([
      fetch(`${baseUrl}/v1/leads/77`, { headers: { Authorization: `Bearer ${tokenUserA}` } }),
      fetch(`${baseUrl}/v1/intelligence/trust/77`, { headers: { Authorization: `Bearer ${tokenUserA}` } }),
    ]);
    const restoredLead = ((await restoredLeadRes.json()) as { lead: Lead }).lead;
    const restoredTrust = (await restoredTrustRes.json()) as any;
    assert.equal(restoredLead.archivedAt, null);
    assert.equal(restoredTrust.archivedAt, null);
    assert.equal(restoredLead.isDisqualified, false);
    assert.equal(restoredTrust.isDisqualified, false);
  });
});
