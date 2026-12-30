import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { Lead, LeadsResponse } from "@/lib/api";
import { normalizeLeadStatus } from "@/lib/lead-workspace";

/**
 * Mutable `public.leads` fields that can safely be merged onto an existing
 * hydrated `Lead` in React Query cache without ever stripping or clobbering
 * authoritative `public.businesses` fields (`placeId`, `contactProvenance`,
 * `websiteReachable`, `addressStatus`, `isDisqualified`, `archivedAt`,
 * `rating`, `reviewsCount`, etc.).
 */
const SAFE_LEAD_PATCH_KEYS = [
  "status",
  "lastContactedAt",
  "updatedAt",
  "priority",
  "notes",
  "assignedTo",
  "followUpAt",
  "estimatedValue",
  "tags",
  "businessName",
  "email",
  "phone",
  "website",
  "instagramHandle",
  "niche",
  "location",
] as const;

export type SafeLeadPatchKey = (typeof SAFE_LEAD_PATCH_KEYS)[number];
export type LeadCachePatch = Partial<Pick<Lead, SafeLeadPatchKey>>;

export interface LeadCachePatchEntry {
  id: number;
  patch: LeadCachePatch;
  /** Optional already-hydrated lead object used when inserting into a matching status list cache. */
  fallbackLead?: Lead;
}

/**
 * Picks only defined allowlisted `leads`-table fields from an arbitrary patch.
 * Returns `null` if no safe fields are present.
 */
export function pickLeadCachePatch(raw: Partial<Lead> | null | undefined): LeadCachePatch | null {
  if (!raw || typeof raw !== "object") return null;
  const out: Record<string, unknown> = {};
  let hasAny = false;
  for (const key of SAFE_LEAD_PATCH_KEYS) {
    if (key in raw && raw[key] !== undefined) {
      out[key] = raw[key];
      hasAny = true;
    }
  }
  return hasAny ? (out as LeadCachePatch) : null;
}

function isLeadsListQueryKey(queryKey: QueryKey): boolean {
  if (!Array.isArray(queryKey) || queryKey.length < 2) return false;
  if (queryKey[0] !== "mast" || queryKey[1] !== "leads") return false;
  // Exclude `["mast", "leads", "stage-activity", ...]` and any other non-list subkeys
  if (queryKey.length >= 3 && typeof queryKey[2] === "string") return false;
  return true;
}

function getLeadsQueryParams(queryKey: QueryKey): Record<string, string | number | undefined> {
  if (Array.isArray(queryKey) && queryKey.length >= 3 && queryKey[2] && typeof queryKey[2] === "object") {
    return queryKey[2] as Record<string, string | number | undefined>;
  }
  return {};
}

function leadMatchesQuerySearch(lead: Lead, search: string): boolean {
  if (!search) return true;
  const needle = search.toLowerCase();
  return (
    (lead.businessName ?? "").toLowerCase().includes(needle) ||
    (lead.email ?? "").toLowerCase().includes(needle) ||
    (lead.instagramHandle ?? "").toLowerCase().includes(needle)
  );
}

function compareLeadsByQueryOrder(a: Lead, b: Lead, ascending: boolean): number {
  const timeA = a.createdAt ? Date.parse(a.createdAt) : 0;
  const timeB = b.createdAt ? Date.parse(b.createdAt) : 0;
  if (timeA !== timeB) {
    return ascending ? timeA - timeB : timeB - timeA;
  }
  return ascending ? a.id - b.id : b.id - a.id;
}

function extractLeadsArray(data: unknown): Lead[] | null {
  if (Array.isArray(data)) return data as Lead[];
  if (data && typeof data === "object" && Array.isArray((data as LeadsResponse).leads)) {
    return (data as LeadsResponse).leads;
  }
  return null;
}

function rebuildLeadsPayload(prevData: unknown, nextLeads: Lead[], prevCount: number): unknown {
  if (Array.isArray(prevData)) {
    return nextLeads;
  }
  const res = prevData as LeadsResponse;
  const delta = nextLeads.length - prevCount;
  if (!res.pagination || delta === 0) {
    return { ...res, leads: nextLeads };
  }
  const nextTotal = Math.max(0, (res.pagination.total ?? prevCount) + delta);
  const limit = res.pagination.limit || Math.max(1, nextLeads.length);
  return {
    ...res,
    leads: nextLeads,
    pagination: {
      ...res.pagination,
      total: nextTotal,
      totalPages: Math.max(1, Math.ceil(nextTotal / limit)),
    },
  };
}

/**
 * Synchronously patches one or more leads across:
 *   1. Single-lead caches: `["mast", "lead", String(id)]`
 *   2. All lead list caches: `["mast", "leads", params]`
 *
 * Preserves 100% of existing hydrated `businesses` fields on every cached `Lead`.
 * For status-filtered list caches (`params.status`):
 *   - Removes leads whose updated status no longer matches the filter.
 *   - Inserts leads whose updated status now matches the filter (when a hydrated copy is available).
 *
 * Returns a rollback function that restores every modified query cache entry.
 */
export function patchLeadsInCache(
  queryClient: QueryClient,
  entries: LeadCachePatchEntry[],
): () => void {
  const snapshots: Array<{ queryKey: QueryKey; data: unknown }> = [];
  const normalizedEntries = new Map<number, { patch: LeadCachePatch; fallbackLead?: Lead }>();

  for (const entry of entries) {
    const cleanPatch = pickLeadCachePatch(entry.patch);
    if (!cleanPatch) continue;
    normalizedEntries.set(entry.id, {
      patch: cleanPatch,
      fallbackLead: entry.fallbackLead,
    });
  }

  if (normalizedEntries.size === 0) {
    return () => {};
  }

  // Track the best hydrated updated lead for each patched ID so we can also
  // insert it into any cached status-filtered list that now matches.
  const resolvedUpdatedLeads = new Map<number, Lead>();

  // 1. Patch single-lead caches first (`["mast", "lead", String(id)]`)
  for (const [id, { patch, fallbackLead }] of normalizedEntries.entries()) {
    const singleKey: QueryKey = ["mast", "lead", String(id)];
    const existing = queryClient.getQueryData<Lead>(singleKey);
    if (existing) {
      const updated: Lead = { ...existing, ...patch };
      snapshots.push({ queryKey: singleKey, data: existing });
      queryClient.setQueryData<Lead>(singleKey, updated);
      resolvedUpdatedLeads.set(id, updated);
    } else if (fallbackLead) {
      resolvedUpdatedLeads.set(id, { ...fallbackLead, ...patch });
    }
  }

  // 2. Scan list caches once to harvest hydrated leads for any IDs not in single-lead cache
  const listQueries = queryClient.getQueriesData({ queryKey: ["mast", "leads"] });
  for (const [queryKey, data] of listQueries) {
    if (!isLeadsListQueryKey(queryKey)) continue;
    const leads = extractLeadsArray(data);
    if (!leads) continue;
    for (const lead of leads) {
      const entry = normalizedEntries.get(lead.id);
      if (entry && !resolvedUpdatedLeads.has(lead.id)) {
        resolvedUpdatedLeads.set(lead.id, { ...lead, ...entry.patch });
      }
    }
  }

  // 3. Patch every matching list cache
  for (const [queryKey, data] of listQueries) {
    if (!isLeadsListQueryKey(queryKey)) continue;
    const prevLeads = extractLeadsArray(data);
    if (!prevLeads) continue;

    const params = getLeadsQueryParams(queryKey);
    const queryStatus =
      typeof params.status === "string" && params.status.trim()
        ? normalizeLeadStatus(params.status)
        : null;
    const querySearch = typeof params.search === "string" ? params.search.trim() : "";
    const queryNiche = typeof params.niche === "string" && params.niche.trim() ? params.niche.trim() : null;
    const ascending = String(params.order ?? "desc").toLowerCase() === "asc";
    const canInsert = !params.scrapeJobId && !params.ids;

    let changed = false;
    const presentIds = new Set<number>();
    const nextLeads: Lead[] = [];

    for (const lead of prevLeads) {
      const entry = normalizedEntries.get(lead.id);
      if (!entry) {
        nextLeads.push(lead);
        continue;
      }

      const updated: Lead = { ...lead, ...entry.patch };
      changed = true;

      if (queryStatus && normalizeLeadStatus(updated.status) !== queryStatus) {
        // Lead moved out of this status-filtered list
        continue;
      }

      presentIds.add(updated.id);
      nextLeads.push(updated);
    }

    // If a lead moved INTO this status-filtered list, insert it in sorted order
    if (queryStatus && canInsert) {
      let inserted = false;
      for (const [id] of normalizedEntries.entries()) {
        if (presentIds.has(id)) continue;
        const candidate = resolvedUpdatedLeads.get(id);
        if (!candidate) continue;
        if (normalizeLeadStatus(candidate.status) !== queryStatus) continue;
        if (querySearch && !leadMatchesQuerySearch(candidate, querySearch)) continue;
        if (queryNiche && candidate.niche !== queryNiche) continue;

        nextLeads.push(candidate);
        presentIds.add(id);
        inserted = true;
        changed = true;
      }
      if (inserted) {
        nextLeads.sort((a, b) => compareLeadsByQueryOrder(a, b, ascending));
      }
    }

    if (changed) {
      snapshots.push({ queryKey, data });
      queryClient.setQueryData(queryKey, rebuildLeadsPayload(data, nextLeads, prevLeads.length));
    }
  }

  return () => {
    for (const { queryKey, data } of snapshots) {
      queryClient.setQueryData(queryKey, data);
    }
  };
}

/**
 * Synchronously removes deleted lead IDs from all cached `["mast", "leads", ...]`
 * lists and returns a rollback function.
 */
export function removeLeadsFromCache(queryClient: QueryClient, ids: number[]): () => void {
  if (ids.length === 0) return () => {};
  const idSet = new Set(ids);
  const snapshots: Array<{ queryKey: QueryKey; data: unknown }> = [];
  const listQueries = queryClient.getQueriesData({ queryKey: ["mast", "leads"] });

  for (const [queryKey, data] of listQueries) {
    if (!isLeadsListQueryKey(queryKey)) continue;
    const prevLeads = extractLeadsArray(data);
    if (!prevLeads) continue;

    const nextLeads = prevLeads.filter((lead) => !idSet.has(lead.id));
    if (nextLeads.length !== prevLeads.length) {
      snapshots.push({ queryKey, data });
      queryClient.setQueryData(queryKey, rebuildLeadsPayload(data, nextLeads, prevLeads.length));
    }
  }

  return () => {
    for (const { queryKey, data } of snapshots) {
      queryClient.setQueryData(queryKey, data);
    }
  };
}
