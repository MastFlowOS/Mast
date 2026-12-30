import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Lead, LeadsResponse } from "@/lib/api";
import { patchLeadsInCache, pickLeadCachePatch, removeLeadsFromCache } from "@/lib/leadCache";

const mocks = vi.hoisted(() => ({
  sendLeadEmail: vi.fn(),
  createLeadActivity: vi.fn(),
  updateLead: vi.fn(),
  bulkUpdateLeads: vi.fn(),
  bulkDeleteLeads: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    sendLeadEmail: (...args: any[]) => mocks.sendLeadEmail(...args),
    createLeadActivity: (...args: any[]) => mocks.createLeadActivity(...args),
    updateLead: (...args: any[]) => mocks.updateLead(...args),
    bulkUpdateLeads: (...args: any[]) => mocks.bulkUpdateLeads(...args),
    bulkDeleteLeads: (...args: any[]) => mocks.bulkDeleteLeads(...args),
  };
});

import {
  queryKeys,
  useBulkDeleteLeads,
  useBulkUpdateLeads,
  useRecordLeadActivity,
  useSendLeadEmail,
  useUpdateLead,
} from "@/hooks/use-mast-api";

function makeLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: 101,
    businessId: "biz-101",
    placeId: "ChIJKeepHydrated101",
    businessName: "Northstar Coffee",
    email: "hello@northstar.co",
    status: "new",
    rating: 4.9,
    reviewsCount: 320,
    websiteReachable: true,
    contactProvenance: {
      email: { status: "verified", confidence: 95, reason: "owned_domain", verifiedAt: "2026-12-20T00:00:00Z" },
    },
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
    lastContactedAt: null,
    ...overrides,
  };
}

function makeLeadsResponse(leads: Lead[]): LeadsResponse {
  return {
    leads,
    pagination: {
      page: 1,
      limit: 5000,
      total: leads.length,
      totalPages: 1,
      hasMore: false,
      nextPage: null,
      nextCursor: null,
    },
  };
}

describe("leadCache — Instant Hydrated-Safe Lead Status Sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("pickLeadCachePatch keeps only allowlisted mutable fields and drops undefined/hydrated keys", () => {
    const patch = pickLeadCachePatch({
      status: "email_sent",
      lastContactedAt: "2026-12-30T10:00:00.000Z",
      placeId: undefined,
      rating: 1.0,
      isDisqualified: true,
    } as Partial<Lead>);

    expect(patch).toEqual({
      status: "email_sent",
      lastContactedAt: "2026-12-30T10:00:00.000Z",
    });
    expect(pickLeadCachePatch({})).toBeNull();
  });

  it("patchLeadsInCache updates single lead, unfiltered list, removes from old status list, inserts into matching status list, and preserves hydrated fields", () => {
    const qc = new QueryClient();
    const lead1 = makeLead({ id: 101, businessName: "Northstar Coffee", status: "new", createdAt: "2026-12-22T10:00:00.000Z" });
    const lead2 = makeLead({ id: 102, businessName: "Oak Bakery", status: "new", createdAt: "2026-12-21T10:00:00.000Z" });
    const lead3 = makeLead({ id: 103, businessName: "Studio Volt", status: "email_sent", createdAt: "2026-12-20T10:00:00.000Z" });

    const allKey = queryKeys.leads({ search: "", status: undefined, limit: 5000 });
    const newKey = queryKeys.leads({ search: "", status: "new", limit: 5000 });
    const sentKey = queryKeys.leads({ search: "", status: "email_sent", limit: 5000 });
    const stageActivityKey = ["mast", "leads", "stage-activity", "new", "101,102"] as const;

    qc.setQueryData(queryKeys.lead(101), lead1);
    qc.setQueryData(allKey, makeLeadsResponse([lead1, lead2, lead3]));
    qc.setQueryData(newKey, makeLeadsResponse([lead1, lead2]));
    qc.setQueryData(sentKey, makeLeadsResponse([lead3]));
    qc.setQueryData(stageActivityKey, [{ id: "act-1" }]);

    const sentAt = "2026-12-30T11:00:00.000Z";
    const rollback = patchLeadsInCache(qc, [
      { id: 101, patch: { status: "email_sent", lastContactedAt: sentAt } },
    ]);

    // 1. Single lead updated immediately while preserving hydrated business fields
    const cachedSingle = qc.getQueryData<Lead>(queryKeys.lead(101))!;
    expect(cachedSingle.status).toBe("email_sent");
    expect(cachedSingle.lastContactedAt).toBe(sentAt);
    expect(cachedSingle.placeId).toBe("ChIJKeepHydrated101");
    expect(cachedSingle.contactProvenance?.email?.status).toBe("verified");

    // 2. Unfiltered list updated in place
    const cachedAll = qc.getQueryData<LeadsResponse>(allKey)!;
    expect(cachedAll.leads.find((l) => l.id === 101)?.status).toBe("email_sent");
    expect(cachedAll.leads.find((l) => l.id === 101)?.placeId).toBe("ChIJKeepHydrated101");
    expect(cachedAll.pagination.total).toBe(3);

    // 3. Status="new" list immediately removes lead 101
    const cachedNew = qc.getQueryData<LeadsResponse>(newKey)!;
    expect(cachedNew.leads.map((l) => l.id)).toEqual([102]);
    expect(cachedNew.pagination.total).toBe(1);

    // 4. Status="email_sent" list immediately includes hydrated lead 101 in descending createdAt order
    const cachedSent = qc.getQueryData<LeadsResponse>(sentKey)!;
    expect(cachedSent.leads.map((l) => l.id)).toEqual([101, 103]);
    expect(cachedSent.leads[0].placeId).toBe("ChIJKeepHydrated101");
    expect(cachedSent.pagination.total).toBe(2);

    // 5. Non-list subkey ("stage-activity") is untouched
    expect(qc.getQueryData(stageActivityKey)).toEqual([{ id: "act-1" }]);

    // 6. Rollback restores every modified query exactly
    rollback();
    expect(qc.getQueryData<Lead>(queryKeys.lead(101))?.status).toBe("new");
    expect(qc.getQueryData<LeadsResponse>(newKey)?.leads.map((l) => l.id)).toEqual([101, 102]);
    expect(qc.getQueryData<LeadsResponse>(sentKey)?.leads.map((l) => l.id)).toEqual([103]);
  });

  it("useSendLeadEmail immediately patches Relationships & single-lead caches upon send without stripping hydrated fields", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const lead = makeLead({ id: 201, status: "new", placeId: "ChIJHydrated201" });
    const allKey = queryKeys.leads({ search: "", status: undefined, limit: 5000 });
    const newKey = queryKeys.leads({ search: "", status: "new", limit: 5000 });

    qc.setQueryData(queryKeys.lead(201), lead);
    qc.setQueryData(allKey, makeLeadsResponse([lead]));
    qc.setQueryData(newKey, makeLeadsResponse([lead]));

    const sentAt = "2026-12-30T11:30:00.000Z";
    // Simulate unhydrated DB return row (no placeId)
    mocks.sendLeadEmail.mockResolvedValue({
      success: true,
      lead: { id: 201, businessName: "Northstar Coffee", status: "email_sent", lastContactedAt: sentAt },
    });

    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: qc }, children);

    const { result } = renderHook(() => useSendLeadEmail(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ leadId: 201, body: { subject: "Hi", body: "Hello" } });
    });

    // Immediately updated before any background refetch resolves
    const single = qc.getQueryData<Lead>(queryKeys.lead(201))!;
    expect(single.status).toBe("email_sent");
    expect(single.lastContactedAt).toBe(sentAt);
    expect(single.placeId).toBe("ChIJHydrated201");

    expect(qc.getQueryData<LeadsResponse>(allKey)!.leads[0].status).toBe("email_sent");
    expect(qc.getQueryData<LeadsResponse>(newKey)!.leads).toHaveLength(0);
  });

  it("useRecordLeadActivity patches optimistically and rolls back cleanly if DB writes fail", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const lead = makeLead({ id: 301, status: "new", placeId: "ChIJHydrated301" });
    const newKey = queryKeys.leads({ search: "", status: "new", limit: 5000 });

    qc.setQueryData(queryKeys.lead(301), lead);
    qc.setQueryData(newKey, makeLeadsResponse([lead]));

    let rejectActivity!: (err: Error) => void;
    let rejectUpdate!: (err: Error) => void;
    mocks.createLeadActivity.mockImplementation(
      () => new Promise((_resolve, reject) => { rejectActivity = reject; }),
    );
    mocks.updateLead
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => { rejectUpdate = reject; }),
      )
      .mockRejectedValue(new Error("DB write failed"));

    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: qc }, children);

    const { result } = renderHook(() => useRecordLeadActivity(), { wrapper });

    let caughtError: Error | null = null;
    let mutationPromise!: Promise<unknown>;
    await act(async () => {
      mutationPromise = result.current
        .mutateAsync({
          lead,
          activity: { type: "email_sent", channel: "email", content: "Marked sent" },
          patch: { status: "email_sent", lastContactedAt: "2026-12-30T11:45:00.000Z" },
        })
        .catch((err) => {
          caughtError = err as Error;
        });
      // Allow async onMutate to complete while DB calls are still pending
      await Promise.resolve();
      await Promise.resolve();
    });

    // Optimistically updated while DB calls are still pending
    expect(qc.getQueryData<Lead>(queryKeys.lead(301))?.status).toBe("email_sent");
    expect(qc.getQueryData<Lead>(queryKeys.lead(301))?.placeId).toBe("ChIJHydrated301");
    expect(qc.getQueryData<LeadsResponse>(newKey)?.leads).toHaveLength(0);

    // Reject DB calls and confirm rollback restores original status & list membership
    await act(async () => {
      rejectActivity(new Error("DB write failed"));
      rejectUpdate(new Error("DB write failed"));
      await mutationPromise;
    });

    expect(caughtError?.message).toBe("DB write failed");
    expect(qc.getQueryData<Lead>(queryKeys.lead(301))?.status).toBe("new");
    expect(qc.getQueryData<LeadsResponse>(newKey)?.leads.map((l) => l.id)).toEqual([301]);
  });

  it("useUpdateLead, useBulkUpdateLeads, and useBulkDeleteLeads update list caches immediately", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const l1 = makeLead({ id: 401, status: "new" });
    const l2 = makeLead({ id: 402, status: "new" });
    const newKey = queryKeys.leads({ search: "", status: "new", limit: 5000 });
    const allKey = queryKeys.leads({ search: "", status: undefined, limit: 5000 });

    qc.setQueryData(queryKeys.lead(401), l1);
    qc.setQueryData(newKey, makeLeadsResponse([l1, l2]));
    qc.setQueryData(allKey, makeLeadsResponse([l1, l2]));

    mocks.updateLead.mockResolvedValue({ id: 401, status: "called", updatedAt: "2026-12-30T12:00:00.000Z" });
    mocks.bulkUpdateLeads.mockResolvedValue({ updated: 1 });
    mocks.bulkDeleteLeads.mockResolvedValue({ deleted: 1 });

    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: qc }, children);

    const { result: updateHook } = renderHook(() => useUpdateLead(), { wrapper });
    await act(async () => {
      await updateHook.current.mutateAsync({ id: 401, body: { status: "called" } });
    });
    expect(qc.getQueryData<LeadsResponse>(newKey)!.leads.map((l) => l.id)).toEqual([402]);
    expect(qc.getQueryData<LeadsResponse>(allKey)!.leads.find((l) => l.id === 401)?.status).toBe("called");

    const { result: bulkHook } = renderHook(() => useBulkUpdateLeads(), { wrapper });
    await act(async () => {
      await bulkHook.current.mutateAsync({ ids: [402], updates: { status: "email_sent" } });
    });
    expect(qc.getQueryData<LeadsResponse>(newKey)!.leads).toHaveLength(0);
    expect(qc.getQueryData<LeadsResponse>(allKey)!.leads.find((l) => l.id === 402)?.status).toBe("email_sent");

    const { result: delHook } = renderHook(() => useBulkDeleteLeads(), { wrapper });
    await act(async () => {
      await delHook.current.mutateAsync({ ids: [401] });
    });
    expect(qc.getQueryData<LeadsResponse>(allKey)!.leads.map((l) => l.id)).toEqual([402]);
  });

  it("removeLeadsFromCache rolls back cleanly", () => {
    const qc = new QueryClient();
    const l1 = makeLead({ id: 501 });
    const l2 = makeLead({ id: 502 });
    const key = queryKeys.leads({ limit: 5000 });
    qc.setQueryData(key, makeLeadsResponse([l1, l2]));

    const rollback = removeLeadsFromCache(qc, [501]);
    expect(qc.getQueryData<LeadsResponse>(key)!.leads.map((l) => l.id)).toEqual([502]);
    expect(qc.getQueryData<LeadsResponse>(key)!.pagination.total).toBe(1);

    rollback();
    expect(qc.getQueryData<LeadsResponse>(key)!.leads.map((l) => l.id)).toEqual([501, 502]);
    expect(qc.getQueryData<LeadsResponse>(key)!.pagination.total).toBe(2);
  });
});
