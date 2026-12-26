/**
 * src/server/routes/leads.ts
 *
 * Authoritative, workspace-scoped server-side lead read endpoints:
 *   - GET /v1/leads
 *   - GET /v1/leads/:leadId
 *
 * Uses service_role strictly behind `requireAuth` + `resolveWorkspaceContext`
 * so `public.leads` rows can be hydrated with authoritative `public.businesses`
 * identity, branch metadata, contacts, quality metrics, and a strictly
 * allowlisted projection of `field_provenance`, `signals.website_reachable`,
 * and `raw_data.{categories,city}` — WITHOUT widening authenticated RLS grants
 * or exposing raw `signals` / `raw_data` / `field_provenance` JSON blobs.
 */

import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { createRateLimiter } from "../../middleware/rateLimit.js";
import { supabaseAdmin } from "../../lib/supabaseAdmin.js";
import { resolveWorkspaceContext } from "../../lib/workspaceContext.js";
import {
  decodeLeadsCursor,
  encodeLeadsCursor,
  hydrateLeadRowWithBusiness,
  type BusinessHydrationRow,
} from "../../lib/leadHydration.js";

export const leadsRouter = Router();

export const DEFAULT_LEADS_PAGE_LIMIT = 100;
/**
 * Hard per-page server ceiling, intentionally kept well below Supabase
 * PostgREST's default `max_rows = 1000` limit so no single query can silently
 * truncate rows.
 */
export const MAX_LEADS_PAGE_LIMIT = 500;
const BUSINESS_BATCH_SIZE = 150;
const MAX_IDS_FILTER = 100;

/** Explicit allowlist of columns read from `public.leads`. */
export const LEAD_SELECT_COLUMNS = [
  "id",
  "user_id",
  "business_id",
  "business_name",
  "instagram_handle",
  "email",
  "website",
  "phone",
  "niche",
  "category",
  "location",
  "status",
  "ig_followers",
  "ig_bio",
  "ig_last_post",
  "ig_post_description",
  "branding_notes",
  "website_notes",
  "priority",
  "tags",
  "notes",
  "source",
  "created_at",
  "updated_at",
  "last_contacted_at",
  "follow_up_at",
  "opportunity_score",
  "opportunity_reason",
  "opportunity_audit_status",
  "opportunity_score_source",
  "opportunity_audit_id",
  "service_profile_hash",
  "recommended_services",
  "profession_slug",
  "estimated_value",
  "assigned_to",
  "owner_profile",
  "owner_enriched_at",
  "scrape_job_id",
].join(", ");

/**
 * Explicit allowlist of columns read from `public.businesses` on service_role.
 * `field_provenance`, `signals`, and `raw_data` are consumed strictly inside
 * `hydrateLeadRowWithBusiness()` to extract allowlisted sanitized fields and
 * are NEVER returned on HTTP responses.
 */
export const BUSINESS_HYDRATION_COLUMNS = [
  "id",
  "place_id",
  "name",
  "category",
  "niche",
  "address",
  "region",
  "country_code",
  "website",
  "email",
  "phone",
  "instagram",
  "reviews_rating",
  "reviews_count",
  "is_disqualified",
  "disqualify_reason",
  "archived_at",
  "archived_reason",
  "field_provenance",
  "signals",
  "raw_data",
].join(", ");

const leadsReadLimiter = createRateLimiter({ windowMs: 60_000, max: 180 });

export const leadsDeps = {
  db: supabaseAdmin as any,
  resolveWorkspaceContext,
};

export function resetLeadsRateLimiter(): void {
  leadsReadLimiter.reset();
}

function sanitizePostgrestSearch(raw: string): string {
  // Strip PostgREST `.or()` structural delimiters so search input cannot alter
  // filter syntax or escape out of the intended ilike clauses.
  return raw.replace(/[,()]/g, " ").trim().slice(0, 120);
}

/**
 * Batched lookup of `businesses` rows for ONLY the `business_id`s already
 * proven to belong to the requesting workspace's leads. Zero N+1 queries.
 */
async function fetchBusinessesByIds(
  db: any,
  businessIds: string[],
): Promise<Map<string, BusinessHydrationRow>> {
  const uniqueIds = Array.from(new Set(businessIds.filter((id) => typeof id === "string" && id.trim().length > 0)));
  const map = new Map<string, BusinessHydrationRow>();
  if (uniqueIds.length === 0) return map;

  for (let offset = 0; offset < uniqueIds.length; offset += BUSINESS_BATCH_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + BUSINESS_BATCH_SIZE);
    const { data, error } = await db
      .from("businesses")
      .select(BUSINESS_HYDRATION_COLUMNS)
      .in("id", chunk);

    if (error) throw error;
    for (const row of (data ?? []) as BusinessHydrationRow[]) {
      if (row && typeof row.id === "string") {
        map.set(row.id, row);
      }
    }
  }

  return map;
}

/**
 * GET /v1/leads
 *
 * Workspace-scoped, hydrated, paginated lead listing.
 * Supports:
 * - `page` (>= 1, default 1) & `limit` (1..500, default 100)
 * - `cursor` (opaque keyset cursor for drift-free multi-page iteration)
 * - `search`, `status`, `niche`, `scrapeJobId`, `ids` (comma-separated <= 100)
 * - `order` ("desc" default | "asc")
 */
leadsRouter.get("/", requireAuth, leadsReadLimiter, async (req, res, next) => {
  try {
    const { workspaceOwnerId } = await leadsDeps.resolveWorkspaceContext(req.user!.id, leadsDeps.db);

    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : DEFAULT_LEADS_PAGE_LIMIT;
    const pageLimit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_LEADS_PAGE_LIMIT, Math.floor(rawLimit)))
      : DEFAULT_LEADS_PAGE_LIMIT;

    const rawPage = req.query.page !== undefined ? Number(req.query.page) : 1;
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;

    const ascending = String(req.query.order ?? "desc").toLowerCase() === "asc";
    const rawSearch = typeof req.query.search === "string" ? sanitizePostgrestSearch(req.query.search) : "";
    const status = typeof req.query.status === "string" && req.query.status.trim() ? req.query.status.trim() : null;
    const niche = typeof req.query.niche === "string" && req.query.niche.trim() ? req.query.niche.trim() : null;
    const scrapeJobId =
      typeof req.query.scrapeJobId === "string" && req.query.scrapeJobId.trim()
        ? req.query.scrapeJobId.trim()
        : null;

    let idsFilter: number[] | null = null;
    if (typeof req.query.ids === "string" && req.query.ids.trim()) {
      const parsedIds = req.query.ids
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (parsedIds.length === 0) {
        return res.status(400).json({ code: "invalid_ids", message: "ids must contain positive integers." });
      }
      idsFilter = Array.from(new Set(parsedIds)).slice(0, MAX_IDS_FILTER);
    }

    const rawCursor = typeof req.query.cursor === "string" && req.query.cursor.trim() ? req.query.cursor.trim() : null;
    const decodedCursor = rawCursor ? decodeLeadsCursor(rawCursor) : null;
    if (rawCursor && !decodedCursor) {
      return res.status(400).json({ code: "invalid_cursor", message: "Malformed pagination cursor." });
    }

    // ALWAYS constrain to the authenticated workspace owner on service_role.
    let query = leadsDeps.db
      .from("leads")
      .select(LEAD_SELECT_COLUMNS, { count: "exact" })
      .eq("user_id", workspaceOwnerId);

    if (status) query = query.eq("status", status);
    if (niche) query = query.eq("niche", niche);
    if (scrapeJobId) query = query.eq("scrape_job_id", scrapeJobId);
    if (idsFilter) query = query.in("id", idsFilter);

    const useKeysetCursor = Boolean(decodedCursor && !rawSearch);
    if (rawSearch) {
      const s = `%${rawSearch}%`;
      query = query.or(`business_name.ilike.${s},email.ilike.${s},instagram_handle.ilike.${s}`);
    } else if (useKeysetCursor && decodedCursor) {
      const op = ascending ? "gt" : "lt";
      query = query.or(
        `created_at.${op}.${decodedCursor.createdAt},and(created_at.eq.${decodedCursor.createdAt},id.${op}.${decodedCursor.id})`,
      );
    }

    // Deterministic tie-broken ordering prevents duplicate/missing rows across pages.
    query = query.order("created_at", { ascending }).order("id", { ascending });

    if (useKeysetCursor) {
      query = query.limit(pageLimit + 1);
    } else {
      const offset = (page - 1) * pageLimit;
      query = query.range(offset, offset + pageLimit);
    }

    const { data, error, count } = await query;
    if (error) throw error;

    const fetchedRows = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
    const hasMoreFromOverfetch = fetchedRows.length > pageLimit;
    const pageRows = hasMoreFromOverfetch ? fetchedRows.slice(0, pageLimit) : fetchedRows;

    const businessIds = pageRows
      .map((r) => (typeof r.business_id === "string" ? r.business_id : ""))
      .filter(Boolean);
    const businessById = await fetchBusinessesByIds(leadsDeps.db, businessIds);

    const leads = pageRows.map((row) => {
      const bizId = typeof row.business_id === "string" ? row.business_id : null;
      const business = bizId ? (businessById.get(bizId) ?? null) : null;
      return hydrateLeadRowWithBusiness(row, business);
    });

    const total =
      typeof count === "number" && Number.isFinite(count)
        ? count
        : useKeysetCursor
          ? pageRows.length + (hasMoreFromOverfetch ? 1 : 0)
          : (page - 1) * pageLimit + pageRows.length + (hasMoreFromOverfetch ? 1 : 0);

    const hasMore = useKeysetCursor
      ? hasMoreFromOverfetch
      : hasMoreFromOverfetch || (typeof count === "number" && (page - 1) * pageLimit + pageRows.length < count);

    const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
    const nextCursor =
      hasMore && lastRow && typeof lastRow.created_at === "string" && Number.isInteger(Number(lastRow.id))
        ? encodeLeadsCursor({ createdAt: lastRow.created_at, id: Number(lastRow.id) })
        : null;

    const totalPages = Math.max(1, Math.ceil(total / pageLimit));

    return res.json({
      leads,
      pagination: {
        page,
        limit: pageLimit,
        total,
        totalPages,
        hasMore,
        nextPage: hasMore ? page + 1 : null,
        nextCursor,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Normalize legacy and canonical lead status values for workspace summary
 * and pipeline aggregation (mirrors `src/lib/lead-workspace.ts`).
 */
function normalizeSummaryLeadStatus(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (s) {
    case "new":
    case "email_sent":
    case "called":
    case "instagram_sent":
    case "replied":
    case "meeting_booked":
    case "closed":
    case "dead":
      return s;
    case "discovered":
    case "ready":
    case "crm":
    case "priority":
    case "warm":
      return "new";
    case "outreach":
    case "contacted":
    case "contact_form_sent":
      return "email_sent";
    case "conversation":
    case "proposal":
    case "negotiation":
    case "interested":
    case "follow_up_due":
      return "replied";
    case "meeting":
      return "meeting_booked";
    case "closed_won":
    case "won":
      return "closed";
    case "closed_lost":
    case "lost":
      return "dead";
    default:
      return "new";
  }
}

/**
 * GET /v1/leads/summary
 *
 * Server-side workspace aggregation across the FULL authorized workspace
 * dataset (never capped by PostgREST's 1,000-row default limit). Paginates
 * `public.leads` in bounded 500-row chunks and batches `businesses` state
 * lookups (`is_disqualified`, `archived_at`) without exposing raw JSON.
 */
leadsRouter.get("/summary", requireAuth, leadsReadLimiter, async (req, res, next) => {
  try {
    const { workspaceOwnerId } = await leadsDeps.resolveWorkspaceContext(req.user!.id, leadsDeps.db);

    const SUMMARY_CHUNK = MAX_LEADS_PAGE_LIMIT; // 500 (strictly below PostgREST 1,000-row cap)
    const MAX_SUMMARY_ROWS = 200_000;

    type SummaryLeadRow = {
      id: number;
      business_id?: string | null;
      status?: string | null;
      follow_up_at?: string | null;
      last_contacted_at?: string | null;
    };

    const allRows: SummaryLeadRow[] = [];
    const seenLeadIds = new Set<number>();
    let offset = 0;

    while (allRows.length < MAX_SUMMARY_ROWS) {
      const { data, error } = await leadsDeps.db
        .from("leads")
        .select("id, business_id, status, follow_up_at, last_contacted_at")
        .eq("user_id", workspaceOwnerId)
        .order("id", { ascending: true })
        .range(offset, offset + SUMMARY_CHUNK - 1);

      if (error) throw error;
      const batch = Array.isArray(data) ? (data as SummaryLeadRow[]) : [];
      for (const row of batch) {
        if (!seenLeadIds.has(row.id)) {
          seenLeadIds.add(row.id);
          allRows.push(row);
        }
      }
      if (batch.length < SUMMARY_CHUNK) break;
      offset += batch.length;
    }

    // Batched lookup of authoritative business archive/disqualification flags
    const uniqueBizIds = Array.from(
      new Set(
        allRows
          .map((r) => (typeof r.business_id === "string" && r.business_id.trim() ? r.business_id.trim() : ""))
          .filter(Boolean),
      ),
    );
    const bizStateById = new Map<string, { isDisqualified: boolean; isArchived: boolean }>();
    for (let i = 0; i < uniqueBizIds.length; i += BUSINESS_BATCH_SIZE) {
      const chunk = uniqueBizIds.slice(i, i + BUSINESS_BATCH_SIZE);
      const { data: bizRows, error: bizErr } = await leadsDeps.db
        .from("businesses")
        .select("id, is_disqualified, archived_at")
        .in("id", chunk);
      if (bizErr) throw bizErr;
      for (const b of (bizRows ?? []) as Array<{ id?: string; is_disqualified?: boolean | null; archived_at?: string | null }>) {
        if (b && typeof b.id === "string") {
          bizStateById.set(b.id, {
            isDisqualified: b.is_disqualified === true,
            isArchived: Boolean(b.archived_at && String(b.archived_at).trim()),
          });
        }
      }
    }

    const weekAgoIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const statusCounts = new Map<string, number>();
    const stageCounts = { new: 0, contacted: 0, replied: 0, meeting: 0, won: 0, dead: 0 };

    let contacted = 0;
    let replied = 0;
    let interested = 0;
    let meetingBooked = 0;
    let closed = 0;
    let dead = 0;
    let followupsDue = 0;
    let messagesThisWeek = 0;
    let archivedCount = 0;
    let disqualifiedCount = 0;
    let activeLeads = 0;

    for (const row of allRows) {
      const norm = normalizeSummaryLeadStatus(row.status);
      statusCounts.set(norm, (statusCounts.get(norm) ?? 0) + 1);

      if (norm === "new") stageCounts.new += 1;
      else if (norm === "email_sent" || norm === "called" || norm === "instagram_sent") stageCounts.contacted += 1;
      else if (norm === "replied") stageCounts.replied += 1;
      else if (norm === "meeting_booked") stageCounts.meeting += 1;
      else if (norm === "closed") stageCounts.won += 1;
      else if (norm === "dead") stageCounts.dead += 1;

      if (
        norm === "email_sent" ||
        norm === "called" ||
        norm === "instagram_sent" ||
        norm === "replied" ||
        norm === "meeting_booked" ||
        norm === "closed"
      ) {
        contacted += 1;
      }
      if (norm === "replied" || norm === "meeting_booked" || norm === "closed") {
        replied += 1;
        interested += 1;
      }
      if (norm === "meeting_booked" || norm === "closed") {
        meetingBooked += 1;
      }
      if (norm === "closed") closed += 1;
      if (norm === "dead") dead += 1;
      if (row.follow_up_at) followupsDue += 1;
      if (row.last_contacted_at && row.last_contacted_at >= weekAgoIso) {
        messagesThisWeek += 1;
      }

      const bizState = row.business_id ? bizStateById.get(row.business_id) : undefined;
      if (bizState?.isArchived) archivedCount += 1;
      if (bizState?.isDisqualified) disqualifiedCount += 1;
      if (norm !== "dead" && !bizState?.isArchived && !bizState?.isDisqualified) {
        activeLeads += 1;
      }
    }

    const totalLeads = allRows.length;
    const replyRate = contacted > 0 ? Math.round((replied / contacted) * 100) : 0;
    const pipelineStats = Array.from(statusCounts.entries()).map(([status, count]) => ({
      status,
      count,
    }));

    return res.json({
      summary: {
        totalLeads,
        activeLeads,
        archivedCount,
        disqualifiedCount,
        contacted,
        replied,
        interested,
        meetingBooked,
        closed,
        dead,
        followupsDue,
        messagesThisWeek,
        replyRate,
      },
      pipelineStats,
      stageCounts,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /v1/leads/:leadId
 *
 * Workspace-scoped single-lead authoritative hydrated read.
 * Returns 404 for both nonexistent leads and leads belonging to another
 * workspace (never leaks cross-tenant existence).
 */
leadsRouter.get("/:leadId", requireAuth, leadsReadLimiter, async (req, res, next) => {
  try {
    const leadId = Number(req.params.leadId);
    if (!Number.isInteger(leadId) || leadId <= 0) {
      return res.status(400).json({ code: "invalid_lead_id", message: "leadId must be a positive integer." });
    }

    const { workspaceOwnerId } = await leadsDeps.resolveWorkspaceContext(req.user!.id, leadsDeps.db);

    const { data: leadRow, error: leadError } = await leadsDeps.db
      .from("leads")
      .select(LEAD_SELECT_COLUMNS)
      .eq("id", leadId)
      .eq("user_id", workspaceOwnerId)
      .maybeSingle();

    if (leadError) throw leadError;
    if (!leadRow) {
      return res.status(404).json({ code: "not_found", message: "Lead not found." });
    }

    let businessRow: BusinessHydrationRow | null = null;
    const bizId = typeof leadRow.business_id === "string" && leadRow.business_id.trim() ? leadRow.business_id.trim() : null;
    if (bizId) {
      const { data: biz, error: bizError } = await leadsDeps.db
        .from("businesses")
        .select(BUSINESS_HYDRATION_COLUMNS)
        .eq("id", bizId)
        .maybeSingle();
      if (bizError) throw bizError;
      businessRow = (biz as BusinessHydrationRow | null) ?? null;
    }

    return res.json({
      lead: hydrateLeadRowWithBusiness(leadRow as Record<string, unknown>, businessRow),
    });
  } catch (err) {
    next(err);
  }
});
