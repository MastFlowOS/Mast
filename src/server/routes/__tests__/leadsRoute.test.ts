/**
 * MAST — Phase 4.1: Authoritative Lead Read & Business Hydration Tests
 *
 * Exercises the REAL Express `leadsRouter` (`GET /v1/leads`, `GET /v1/leads/:leadId`)
 * with real JWT `requireAuth` middleware and real `resolveWorkspaceContext()`
 * against an in-memory service-role DB stand-in that records every query and
 * asserts strict ownership scoping, zero N+1 batching, sanitized provenance
 * projection, multi-location branch integrity, and >1,000-row pagination.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import { env } from "../../../config/env.js";
import {
  leadsDeps,
  leadsRouter,
  MAX_LEADS_PAGE_LIMIT,
  resetLeadsRateLimiter,
} from "../leads.js";
import { resolveWorkspaceContext } from "../../../lib/workspaceContext.js";

interface RecordedQuery {
  table: string;
  columns: string;
  eqFilters: Record<string, unknown>;
  inFilters: Record<string, unknown[]>;
  orFilter: string | null;
  limitVal: number | null;
  rangeVal: [number, number] | null;
}

describe("Phase 4.1 — Authoritative Lead Read & Business Hydration (/v1/leads)", () => {
  let server: any;
  let baseUrl: string;

  const ownerA = "11111111-1111-1111-1111-111111111111";
  const memberA = "22222222-2222-2222-2222-222222222222";
  const revokedMemberA = "33333333-3333-3333-3333-333333333333";
  const ownerB = "44444444-4444-4444-4444-444444444444";

  const signToken = (sub: string, email: string) =>
    jwt.sign({ sub, email }, env.SUPABASE_JWT_SECRET, { algorithm: "HS256" });

  const tokenOwnerA = signToken(ownerA, "ownera@example.com");
  const tokenMemberA = signToken(memberA, "membera@example.com");
  const tokenRevokedA = signToken(revokedMemberA, "revokeda@example.com");
  const tokenOwnerB = signToken(ownerB, "ownerb@example.com");

  let leadsTable: Record<string, any>[] = [];
  let businessesTable: Record<string, any>[] = [];
  let workspaceMembersTable: Record<string, any>[] = [];
  let recordedQueries: RecordedQuery[] = [];

  function applyOrFilter(rows: Record<string, any>[], expr: string): Record<string, any>[] {
    // Handles both search `.or("business_name.ilike.%q%,email.ilike.%q%,instagram_handle.ilike.%q%")`
    // and keyset cursor `.or("created_at.lt.X,and(created_at.eq.X,id.lt.Y)")`.
    const cursorMatch = expr.match(
      /^created_at\.(lt|gt)\.([^,]+),and\(created_at\.eq\.([^,]+),id\.(lt|gt)\.(\d+)\)$/,
    );
    if (cursorMatch) {
      const op = cursorMatch[1];
      const ts = cursorMatch[2];
      const idNum = Number(cursorMatch[5]);
      return rows.filter((r) => {
        const rc = String(r.created_at ?? "");
        const rid = Number(r.id);
        if (op === "lt") {
          return rc < ts || (rc === ts && rid < idNum);
        }
        return rc > ts || (rc === ts && rid > idNum);
      });
    }

    const searchMatch = expr.match(/business_name\.ilike\.%([^%]+)%/);
    if (searchMatch) {
      const q = searchMatch[1].toLowerCase();
      return rows.filter(
        (r) =>
          String(r.business_name ?? "").toLowerCase().includes(q) ||
          String(r.email ?? "").toLowerCase().includes(q) ||
          String(r.instagram_handle ?? "").toLowerCase().includes(q),
      );
    }

    return rows;
  }

  function createMockServiceRoleDb() {
    return {
      from: (table: string) => {
        const state: {
          columns: string;
          eq: Record<string, unknown>;
          inFilters: Record<string, unknown[]>;
          orExpr: string | null;
          orders: Array<{ col: string; ascending: boolean }>;
          range: [number, number] | null;
          limit: number | null;
          wantCount: boolean;
        } = {
          columns: "",
          eq: {},
          inFilters: {},
          orExpr: null,
          orders: [],
          range: null,
          limit: null,
          wantCount: false,
        };

        const run = (): { data: Record<string, any>[]; count: number | null; error: null } => {
          recordedQueries.push({
            table,
            columns: state.columns,
            eqFilters: { ...state.eq },
            inFilters: { ...state.inFilters },
            orFilter: state.orExpr,
            limitVal: state.limit,
            rangeVal: state.range,
          });

          const source =
            table === "leads"
              ? leadsTable
              : table === "businesses"
                ? businessesTable
                : table === "workspace_members"
                  ? workspaceMembersTable
                  : [];

          let matched = source.filter((row) => {
            for (const [k, v] of Object.entries(state.eq)) {
              if (row[k] !== v) return false;
            }
            for (const [k, vals] of Object.entries(state.inFilters)) {
              if (!vals.includes(row[k])) return false;
            }
            return true;
          });

          if (state.orExpr) {
            matched = applyOrFilter(matched, state.orExpr);
          }

          const totalBeforeSlice = matched.length;

          if (state.orders.length > 0) {
            matched = [...matched].sort((a, b) => {
              for (const ord of state.orders) {
                const av = a[ord.col];
                const bv = b[ord.col];
                if (av === bv) continue;
                const cmp =
                  typeof av === "number" && typeof bv === "number"
                    ? av - bv
                    : String(av ?? "").localeCompare(String(bv ?? ""));
                return ord.ascending ? cmp : -cmp;
              }
              return 0;
            });
          }

          if (state.range) {
            matched = matched.slice(state.range[0], state.range[1] + 1);
          } else if (state.limit !== null) {
            matched = matched.slice(0, state.limit);
          }

          // Simulate PostgREST 1,000-row hard ceiling so any test trying to fetch >1000
          // rows in a single DB query would actually truncate!
          if (matched.length > 1000) {
            matched = matched.slice(0, 1000);
          }

          return {
            data: matched.map((r) => ({ ...r })),
            count: state.wantCount ? totalBeforeSlice : null,
            error: null,
          };
        };

        const builder: any = {
          select: (cols = "", opts?: { count?: string }) => {
            state.columns = String(cols);
            state.wantCount = opts?.count === "exact";
            return builder;
          },
          eq: (col: string, val: unknown) => {
            state.eq[col] = val;
            return builder;
          },
          in: (col: string, vals: unknown[]) => {
            state.inFilters[col] = [...vals];
            return builder;
          },
          or: (expr: string) => {
            state.orExpr = expr;
            return builder;
          },
          order: (col: string, opts?: { ascending?: boolean }) => {
            state.orders.push({ col, ascending: opts?.ascending !== false });
            return builder;
          },
          range: (from: number, to: number) => {
            state.range = [from, to];
            return builder;
          },
          limit: (n: number) => {
            state.limit = n;
            return builder;
          },
          maybeSingle: async () => {
            const res = run();
            return { data: res.data[0] ?? null, error: null };
          },
          single: async () => {
            const res = run();
            return res.data[0]
              ? { data: res.data[0], error: null }
              : { data: null, error: { code: "PGRST116", message: "Not found" } };
          },
          then: (resolve: any, reject: any) => Promise.resolve(run()).then(resolve, reject),
        };
        return builder;
      },
    };
  }

  async function apiGet(path: string, token?: string) {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use("/v1/leads", leadsRouter);
    app.use((err: any, _req: any, res: any, _next: any) => {
      res.status(err?.status ?? 500).json({ code: "error", message: err?.message ?? "internal error" });
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  beforeEach(() => {
    resetLeadsRateLimiter();
    leadsTable = [];
    businessesTable = [];
    workspaceMembersTable = [
      { owner_id: ownerA, member_id: memberA, role: "member", status: "active" },
      { owner_id: ownerA, member_id: revokedMemberA, role: "member", status: "revoked" },
    ];
    recordedQueries = [];
    leadsDeps.db = createMockServiceRoleDb();
    leadsDeps.resolveWorkspaceContext = resolveWorkspaceContext;
  });

  describe("1. Security & Workspace Authorization", () => {
    beforeEach(() => {
      businessesTable.push(
        {
          id: "biz-a-1",
          place_id: "ChIJOwnerABiz1",
          name: "Crude Craft Coffee Bar",
          category: "Coffee shop",
          niche: "Coffee Shop",
          address: "804 S Main St Ste 120, Fort Worth, TX 76104, United States",
          region: "North America",
          country_code: "US",
          website: "https://crudecoffeebar.com/",
          email: "hello@crudecoffeebar.com",
          phone: "+1 682-224-5541",
          instagram: "https://www.instagram.com/crudecraftcoffeebar/",
          reviews_rating: 4.8,
          reviews_count: 564,
          is_disqualified: false,
          disqualify_reason: null,
          archived_at: null,
          archived_reason: null,
          field_provenance: {
            email: {
              value: "hello@crudecoffeebar.com",
              status: "verified",
              confidence: 95,
              reason: "email_domain_matches_owned_website",
              verifiedAt: "2026-12-26T00:00:00.000Z",
              details: { internal_scraper_blob: "MUST_NOT_LEAK" },
              source: "https://internal.crawler/raw",
            },
            website: {
              value: "https://crudecoffeebar.com/",
              status: "verified",
              confidence: 98,
              reason: "owned_domain_brand_matched",
              verifiedAt: "2026-12-26T00:00:00.000Z",
            },
            secret_internal_channel: { status: "verified", confidence: 100, reason: "internal" },
          },
          signals: {
            website_reachable: true,
            contact_audit: { raw_html_snippet: "<html>SECRET_SCRAPER_DUMP</html>" },
            internal_crawler_metrics: { latency_ms: 420 },
          },
          raw_data: {
            city: "Fort Worth",
            categories: ["Coffee shop", "Cafe", "Coffee shop"],
            scraper_internal_debug: "MUST_NOT_LEAK",
          },
        },
        {
          id: "biz-b-secret",
          place_id: "ChIJOwnerBSecret",
          name: "Owner B Private Roasters",
          category: "Coffee shop",
          niche: "Coffee Shop",
          address: "999 Private Way, Austin, TX 78701, United States",
          region: "North America",
          country_code: "US",
          website: "https://ownerbsecret.com/",
          email: "secret@ownerbsecret.com",
          phone: "+1 512-555-0199",
          instagram: "https://www.instagram.com/ownerbsecret/",
          reviews_rating: 4.9,
          reviews_count: 220,
          is_disqualified: false,
          field_provenance: {},
          signals: { website_reachable: true },
          raw_data: { city: "Austin", categories: ["Coffee shop"] },
        },
      );

      leadsTable.push(
        {
          id: 101,
          user_id: ownerA,
          business_id: "biz-a-1",
          business_name: "Crude Craft Coffee Bar",
          niche: "Coffee Shop",
          status: "replied",
          notes: "Owner A private CRM note",
          created_at: "2026-12-26T10:00:00.000Z",
          updated_at: "2026-12-26T10:05:00.000Z",
        },
        {
          id: 202,
          user_id: ownerB,
          business_id: "biz-b-secret",
          business_name: "Owner B Private Roasters",
          niche: "Coffee Shop",
          status: "new",
          notes: "Owner B private CRM note",
          created_at: "2026-12-26T11:00:00.000Z",
          updated_at: "2026-12-26T11:00:00.000Z",
        },
      );
    });

    it("rejects unauthenticated requests with 401", async () => {
      const r1 = await apiGet("/v1/leads");
      const r2 = await apiGet("/v1/leads/101");
      assert.equal(r1.status, 401);
      assert.equal(r2.status, 401);
    });

    it("User A cannot retrieve User B's lead via list, guessed lead ID, or ids filter — and service-role queries always enforce user_id", async () => {
      const listRes = await apiGet("/v1/leads", tokenOwnerA);
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.leads.length, 1);
      assert.equal(listRes.body.leads[0].id, 101);

      // Guessed lead ID belonging to Owner B -> identical 404, never queries biz-b-secret
      const guessedRes = await apiGet("/v1/leads/202", tokenOwnerA);
      assert.equal(guessedRes.status, 404);
      assert.equal(guessedRes.body.code, "not_found");

      // Attempting to smuggle Owner B's lead ID via ?ids=101,202 returns only 101
      const smuggleRes = await apiGet("/v1/leads?ids=101,202", tokenOwnerA);
      assert.equal(smuggleRes.status, 200);
      assert.deepEqual(
        smuggleRes.body.leads.map((l: any) => l.id),
        [101],
      );

      // Every single `leads` query on service_role had explicit `user_id = ownerA`
      const leadQueries = recordedQueries.filter((q) => q.table === "leads");
      assert.ok(leadQueries.length >= 3);
      for (const q of leadQueries) {
        assert.equal(q.eqFilters.user_id, ownerA, "service-role leads query MUST always constrain user_id");
      }

      // `businesses` was NEVER queried for `biz-b-secret`
      const bizQueries = recordedQueries.filter((q) => q.table === "businesses");
      for (const q of bizQueries) {
        const queriedIds = [...(q.inFilters.id ?? []), ...(q.eqFilters.id ? [q.eqFilters.id] : [])];
        assert.ok(!queriedIds.includes("biz-b-secret"), "must never fetch unrelated workspace business");
      }
    });

    it("workspace membership policy: active member reads owner's leads, revoked member is isolated, cross-workspace is blocked", async () => {
      const memberList = await apiGet("/v1/leads", tokenMemberA);
      assert.equal(memberList.status, 200);
      assert.equal(memberList.body.leads.length, 1);
      assert.equal(memberList.body.leads[0].id, 101);
      assert.equal(memberList.body.leads[0].placeId, "ChIJOwnerABiz1");

      const memberSingle = await apiGet("/v1/leads/101", tokenMemberA);
      assert.equal(memberSingle.status, 200);
      assert.equal(memberSingle.body.lead.id, 101);

      // Active member of Workspace A still cannot read Workspace B's lead
      const crossWorkspace = await apiGet("/v1/leads/202", tokenMemberA);
      assert.equal(crossWorkspace.status, 404);

      // Revoked member cannot access Owner A's leads
      const revokedList = await apiGet("/v1/leads", tokenRevokedA);
      assert.equal(revokedList.status, 200);
      assert.equal(revokedList.body.leads.length, 0);

      const revokedSingle = await apiGet("/v1/leads/101", tokenRevokedA);
      assert.equal(revokedSingle.status, 404);
    });

    it("exposes ONLY allowlisted sanitized provenance fields and NEVER exposes raw signals, raw_data, or field_provenance", async () => {
      const res = await apiGet("/v1/leads/101", tokenOwnerA);
      assert.equal(res.status, 200);
      const lead = res.body.lead;

      // Raw JSON blobs must never appear on response
      assert.equal("signals" in lead, false);
      assert.equal("raw_data" in lead, false);
      assert.equal("field_provenance" in lead, false);
      assert.equal("fingerprints" in lead, false);
      const serialized = JSON.stringify(lead);
      assert.ok(!serialized.includes("MUST_NOT_LEAK"));
      assert.ok(!serialized.includes("SECRET_SCRAPER_DUMP"));
      assert.ok(!serialized.includes("secret_internal_channel"));

      // Sanitized provenance has ONLY { status, confidence, reason, verifiedAt }
      assert.deepEqual(lead.contactProvenance.email, {
        status: "verified",
        confidence: 95,
        reason: "email_domain_matches_owned_website",
        verifiedAt: "2026-12-26T00:00:00.000Z",
      });
      assert.deepEqual(Object.keys(lead.contactProvenance).sort(), [
        "address",
        "email",
        "instagram",
        "phone",
        "website",
      ]);
      assert.equal(lead.websiteReachable, true);
      assert.deepEqual(lead.secondaryCategories, ["Coffee shop", "Cafe"]);
      assert.equal(lead.city, "Fort Worth");
    });

    it("handles missing business records safely without cross-user leakage", async () => {
      leadsTable.push({
        id: 109,
        user_id: ownerA,
        business_id: "biz-missing-deleted",
        business_name: "Orphan Lead Cafe",
        email: "orphan@example.com",
        location: "123 Main St",
        status: "new",
        notes: "Keep CRM note",
        created_at: "2026-12-26T12:00:00.000Z",
        updated_at: "2026-12-26T12:00:00.000Z",
      });

      const res = await apiGet("/v1/leads/109", tokenOwnerA);
      assert.equal(res.status, 200);
      const lead = res.body.lead;
      assert.equal(lead.id, 109);
      assert.equal(lead.businessName, "Orphan Lead Cafe");
      assert.equal(lead.placeId, null);
      assert.equal(lead.rating, null);
      assert.equal(lead.reviewsCount, null);
      assert.equal(lead.contactProvenance, null);
      assert.equal(lead.websiteReachable, null);
      assert.equal(lead.isDisqualified, null);
      assert.equal(lead.notes, "Keep CRM note");
    });
  });

  describe("2. Data Integrity & Authoritative Business Hydration", () => {
    it("preserves distinct Place IDs, addresses, and branch phones for multi-location branches sharing brand contacts", async () => {
      businessesTable.push(
        {
          id: "biz-avoca-1",
          place_id: "ChIJAvocaMagnolia",
          name: "Avoca Coffee Roasters",
          category: "Coffee shop",
          address: "1311 W Magnolia Ave, Fort Worth, TX 76104, United States",
          region: "North America",
          country_code: "US",
          website: "https://avocacoffee.com/",
          email: "info@avocacoffee.com",
          phone: "+1 817-332-3900",
          instagram: "https://www.instagram.com/avocacoffeefw/",
          reviews_rating: 4.7,
          reviews_count: 850,
          is_disqualified: false,
          field_provenance: { address: { status: "verified", confidence: 95 } },
          signals: { website_reachable: true },
          raw_data: { city: "Fort Worth", categories: ["Coffee shop", "Coffee roasters"] },
        },
        {
          id: "biz-avoca-2",
          place_id: "ChIJAvocaFoch",
          name: "Avoca Coffee Roasters",
          category: "Coffee shop",
          address: "835 Foch St, Fort Worth, TX 76107, United States",
          region: "North America",
          country_code: "US",
          website: "https://avocacoffee.com/",
          email: "info@avocacoffee.com",
          phone: "+1 817-887-9166",
          instagram: "https://www.instagram.com/avocacoffeefw/",
          reviews_rating: 4.6,
          reviews_count: 410,
          is_disqualified: false,
          field_provenance: { address: { status: "partially_verified", confidence: 80 } },
          signals: { website_reachable: true },
          raw_data: { city: "Fort Worth", categories: ["Coffee shop", "Coffee roasters"] },
        },
      );

      leadsTable.push(
        {
          id: 301,
          user_id: ownerA,
          business_id: "biz-avoca-1",
          business_name: "Avoca Coffee Roasters",
          niche: "Coffee Shop",
          status: "new",
          created_at: "2026-12-26T10:00:00.000Z",
          updated_at: "2026-12-26T10:00:00.000Z",
        },
        {
          id: 302,
          user_id: ownerA,
          business_id: "biz-avoca-2",
          business_name: "Avoca Coffee Roasters",
          niche: "Coffee Shop",
          status: "email_sent",
          created_at: "2026-12-26T10:01:00.000Z",
          updated_at: "2026-12-26T10:01:00.000Z",
        },
      );

      const res = await apiGet("/v1/leads", tokenOwnerA);
      assert.equal(res.status, 200);
      const byId = new Map<number, any>(res.body.leads.map((l: any) => [l.id, l]));
      assert.equal(byId.get(301).placeId, "ChIJAvocaMagnolia");
      assert.equal(byId.get(301).phone, "+1 817-332-3900");
      assert.equal(byId.get(301).address, "1311 W Magnolia Ave, Fort Worth, TX 76104, United States");
      assert.equal(byId.get(302).placeId, "ChIJAvocaFoch");
      assert.equal(byId.get(302).phone, "+1 817-887-9166");
      assert.equal(byId.get(302).address, "835 Foch St, Fort Worth, TX 76107, United States");
    });

    it("reflects updated business contacts, websiteReachable, addressStatus, archived/disqualified state, and preserves CRM state", async () => {
      businessesTable.push({
        id: "biz-live-1",
        place_id: "ChIJLiveUpdate1",
        name: "Updated Roasters",
        category: "Cafe",
        niche: "Bakery", // different from user's discovery niche on `leads`
        address: "100 Main St, Columbus, OH 43215, United States",
        region: "North America",
        country_code: "us",
        website: "https://updatedroasters.com/",
        email: "newcontact@updatedroasters.com",
        phone: "+1 614-555-0144",
        instagram: "https://www.instagram.com/updatedroasters/",
        reviews_rating: 4.5,
        reviews_count: 128,
        is_disqualified: true,
        disqualify_reason: "permanently_closed",
        archived_at: "2026-12-26T09:00:00.000Z",
        archived_reason: "low_confidence_decay",
        field_provenance: {
          website: { status: "unverified", confidence: 45, reason: "owned_domain_unreachable", verifiedAt: "2026-12-26T08:00:00.000Z" },
          address: { status: "conflicting", confidence: 40, reason: "zip_mismatch", verifiedAt: "2026-12-26T08:00:00.000Z" },
        },
        signals: { website_reachable: false },
        raw_data: { categories: ["Cafe", "Bakery"] }, // intentionally no `city` -> must remain null!
      });

      leadsTable.push({
        id: 401,
        user_id: ownerA,
        business_id: "biz-live-1",
        business_name: "Stale Name",
        email: "old@stale.com",
        phone: "+1 000-000-0000",
        niche: "Coffee Shop",
        status: "meeting_booked",
        notes: "Meeting Tuesday at 3pm",
        tags: "vip,hot",
        priority: "high",
        follow_up_at: "2026-12-30T15:00:00.000Z",
        last_contacted_at: "2026-12-25T14:00:00.000Z",
        assigned_to: memberA,
        opportunity_score: 82,
        opportunity_audit_status: "scored",
        created_at: "2026-12-20T00:00:00.000Z",
        updated_at: "2026-12-25T14:00:00.000Z",
      });

      const res = await apiGet("/v1/leads/401", tokenOwnerA);
      assert.equal(res.status, 200);
      const lead = res.body.lead;

      // Authoritative business updates surfaced
      assert.equal(lead.businessName, "Updated Roasters");
      assert.equal(lead.email, "newcontact@updatedroasters.com");
      assert.equal(lead.phone, "+1 614-555-0144");
      assert.equal(lead.countryCode, "US");
      assert.equal(lead.rating, 4.5);
      assert.equal(lead.reviewsCount, 128);
      assert.equal(lead.websiteReachable, false);
      assert.equal(lead.addressStatus, "conflicting");
      assert.equal(lead.contactProvenance.website.status, "unverified");
      assert.equal(lead.contactProvenance.website.reason, "owned_domain_unreachable");
      assert.equal(lead.isDisqualified, true);
      assert.equal(lead.disqualifyReason, "permanently_closed");
      assert.equal(lead.archivedAt, "2026-12-26T09:00:00.000Z");
      assert.equal(lead.archivedReason, "low_confidence_decay");
      assert.deepEqual(lead.secondaryCategories, ["Cafe", "Bakery"]);
      // Missing structured city MUST remain null (never guessed from address string)
      assert.equal(lead.city, null);

      // CRM fields preserved untouched
      assert.equal(lead.niche, "Coffee Shop");
      assert.equal(lead.status, "meeting_booked");
      assert.equal(lead.notes, "Meeting Tuesday at 3pm");
      assert.equal(lead.tags, "vip,hot");
      assert.equal(lead.priority, "high");
      assert.equal(lead.followUpAt, "2026-12-30T15:00:00.000Z");
      assert.equal(lead.lastContactedAt, "2026-12-25T14:00:00.000Z");
      assert.equal(lead.assignedTo, memberA);
      assert.equal(lead.opportunityScore, 82);
      assert.equal(lead.opportunityAuditStatus, "scored");
    });

    it("keeps missing/invalid rating, reviewsCount, and unknown websiteReachable strictly null", async () => {
      businessesTable.push({
        id: "biz-nulls",
        place_id: "ChIJNullFields",
        name: "Minimal Coffee",
        category: "Coffee shop",
        address: "55 Elm St",
        website: "https://minimalcoffee.com/", // URL exists, but NO reachability signal!
        reviews_rating: 0,
        reviews_count: 0,
        is_disqualified: false,
        field_provenance: {},
        signals: {},
        raw_data: {},
      });
      leadsTable.push({
        id: 402,
        user_id: ownerA,
        business_id: "biz-nulls",
        business_name: "Minimal Coffee",
        status: "new",
        created_at: "2026-12-26T10:00:00.000Z",
        updated_at: "2026-12-26T10:00:00.000Z",
      });

      const res = await apiGet("/v1/leads/402", tokenOwnerA);
      assert.equal(res.status, 200);
      const lead = res.body.lead;
      assert.equal(lead.rating, null);
      assert.equal(lead.reviewsCount, null);
      assert.equal(lead.websiteReachable, null, "must never infer websiteReachable=true merely because URL exists");
      assert.equal(lead.city, null);
      assert.equal(lead.secondaryCategories, null);
      assert.equal(lead.addressStatus, null);
    });
  });

  describe("3. Pagination Beyond 1,000 Rows, Ordering Stability & Zero N+1", () => {
    it("paginates 1,250 leads (with tied timestamps) via keyset cursor with 0 duplicates, 0 gaps, bounded server chunking, and batched business queries", async () => {
      const totalRows = 1250;
      for (let i = 1; i <= totalRows; i++) {
        // Deliberately assign identical timestamps in blocks of 50 to test tie-breaking by `id`
        const bucketMinute = String(Math.floor((i - 1) / 50)).padStart(2, "0");
        const bizId = `biz-page-${i}`;
        businessesTable.push({
          id: bizId,
          place_id: `ChIJPage_${i}`,
          name: `Coffee Shop #${i}`,
          category: "Coffee shop",
          address: `${i} Main St, Dallas, TX 75201`,
          country_code: "US",
          reviews_rating: 4.6,
          reviews_count: 50 + i,
          is_disqualified: false,
          field_provenance: {},
          signals: { website_reachable: true },
          raw_data: { city: "Dallas", categories: ["Coffee shop"] },
        });
        leadsTable.push({
          id: i,
          user_id: ownerA,
          business_id: bizId,
          business_name: `Coffee Shop #${i}`,
          niche: i % 2 === 0 ? "Coffee Shop" : "Bakery",
          status: "new",
          created_at: `2026-12-26T10:${bucketMinute}:00.000Z`,
          updated_at: `2026-12-26T10:${bucketMinute}:00.000Z`,
        });
      }

      // Walk all 1,250 leads requesting limit=5000 (server enforces MAX_LEADS_PAGE_LIMIT=500 per page)
      const seenIds: number[] = [];
      let cursor: string | null = null;
      let pagesFetched = 0;

      while (true) {
        const qs = cursor ? `?limit=5000&cursor=${encodeURIComponent(cursor)}` : `?limit=5000`;
        const res = await apiGet(`/v1/leads${qs}`, tokenOwnerA);
        assert.equal(res.status, 200);
        assert.equal(res.body.pagination.limit, MAX_LEADS_PAGE_LIMIT);
        assert.ok(res.body.leads.length <= MAX_LEADS_PAGE_LIMIT);

        for (const l of res.body.leads) {
          seenIds.push(l.id);
          assert.equal(l.placeId, `ChIJPage_${l.id}`);
          assert.equal(l.city, "Dallas");
        }
        pagesFetched += 1;
        if (!res.body.pagination.hasMore) break;
        assert.ok(res.body.pagination.nextCursor, "hasMore=true must supply nextCursor");
        cursor = res.body.pagination.nextCursor;
      }

      assert.equal(pagesFetched, 3); // 500 + 500 + 250 = 1,250
      assert.equal(seenIds.length, totalRows);
      assert.equal(new Set(seenIds).size, totalRows, "must have zero duplicate rows across pages");

      // Zero N+1 verification: 3 pages of 500/500/250 rows batched at 150 IDs/query => 4 + 4 + 2 = 10 business queries (NEVER 1,250!)
      const bizQueries = recordedQueries.filter((q) => q.table === "businesses");
      assert.ok(bizQueries.length <= 12, `expected batched business queries, got ${bizQueries.length}`);

      // Filter preservation across pages (`niche=Coffee Shop` -> 625 matching rows across 2 pages)
      const filteredIds: number[] = [];
      let fCursor: string | null = null;
      while (true) {
        const qs = fCursor
          ? `?niche=${encodeURIComponent("Coffee Shop")}&limit=500&cursor=${encodeURIComponent(fCursor)}`
          : `?niche=${encodeURIComponent("Coffee Shop")}&limit=500`;
        const res = await apiGet(`/v1/leads${qs}`, tokenOwnerA);
        assert.equal(res.status, 200);
        for (const l of res.body.leads) {
          assert.equal(l.niche, "Coffee Shop");
          filteredIds.push(l.id);
        }
        if (!res.body.pagination.hasMore) break;
        fCursor = res.body.pagination.nextCursor;
      }
      assert.equal(filteredIds.length, 625);
      assert.equal(new Set(filteredIds).size, 625);
    });
  });
});
