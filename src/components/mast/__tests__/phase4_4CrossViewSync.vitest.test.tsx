/**
 * MAST — Phase 4.4: Cross-View Consistency, Realtime Refresh, Cache Invalidation
 * & Failed Mutation Rollback Tests (Vitest)
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Lead } from "@/lib/api";
import { leadsToCSV, leadsToXLSX, parseRfc4180Csv } from "@/lib/leadExport";

const h = vi.hoisted(() => ({
  trustData: null as any,
  analyticsData: null as any,
  pipelineStats: [] as any[],
  leadsList: [] as Lead[],
  sendLeadEmailMock: vi.fn(),
  createLeadActivityMock: vi.fn(),
  updateLeadMock: vi.fn(),
  bulkUpdateLeadsMock: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    success: h.toastSuccess,
    error: h.toastError,
    info: vi.fn(),
  },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => () => ({ useSearch: () => ({}), useParams: () => ({}) }),
  Link: ({ children, ...rest }: any) => React.createElement("a", rest, children),
  useNavigate: () => vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    sendLeadEmail: (...args: any[]) => h.sendLeadEmailMock(...args),
    createLeadActivity: (...args: any[]) => h.createLeadActivityMock(...args),
    updateLead: (...args: any[]) => h.updateLeadMock(...args),
    bulkUpdateLeads: (...args: any[]) => h.bulkUpdateLeadsMock(...args),
    getAnalyticsSummary: async () => h.analyticsData,
    getPipelineStats: async () => h.pipelineStats,
    getLeads: async () => ({
      leads: h.leadsList,
      pagination: { page: 1, limit: 1000, total: h.leadsList.length, totalPages: 1, hasMore: false, nextPage: null, nextCursor: null },
    }),
  };
});

vi.mock("@/hooks/use-mast-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-mast-api")>();
  return {
    ...actual,
    useLeadFollowups: () => ({ data: [], isLoading: false, isError: false }),
    useLeadActivities: () => ({ data: [], isLoading: false, isError: false }),
    useLeadTrust: () => ({ data: h.trustData, isLoading: false, isError: false }),
    useOpportunityInsight: () => ({ data: null, isLoading: false, isError: false }),
    useOpportunityExplanation: () => ({ data: null, isLoading: false, isError: false }),
    useLeadBusinessActivity: () => ({ data: undefined, isLoading: false, isError: false }),
    useLeadOpportunityAudit: () => ({ data: null, isLoading: false, isError: false }),
    useEnrichLeadOwner: () => ({ mutateAsync: vi.fn(), isPending: false }),
  };
});

import { LeftSidebar } from "../workspace/LeftSidebar";
import { LeadWorkspaceHeader } from "../workspace/LeadWorkspaceHeader";
import { KanbanColumn } from "../pipeline/PipelineKanbanView";
import { LeadDetailsDrawer } from "../LeadDetailsDrawer";
import { RelationshipRow } from "@/routes/dashboard.relationships";
import { AnalyticsPage } from "@/routes/dashboard.analytics";
import {
  queryKeys,
  useBulkUpdateLeads,
  useRecordLeadActivity,
  useSendLeadEmail,
} from "@/hooks/use-mast-api";
import { handleWorkspaceRealtimeLeadEvent } from "@/hooks/use-workspace-lead-sync";

function makeHydratedLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: 801,
    businessId: "biz-801",
    placeId: "ChIJCrossView801",
    businessName: "Vanguard Roastery",
    category: "Coffee shop",
    secondaryCategories: ["Coffee shop", "Cafe"],
    niche: "Coffee Shop",
    address: "500 Congress Ave, Austin, TX 78701",
    location: "500 Congress Ave, Austin, TX 78701",
    city: "Austin",
    region: "Texas",
    countryCode: "US",
    rating: 4.8,
    reviewsCount: 412,
    isDisqualified: false,
    disqualifyReason: null,
    archivedAt: null,
    archivedReason: null,
    website: "https://vanguardroastery.com",
    email: "hello@vanguardroastery.com",
    phone: "+15125550188",
    instagramHandle: "https://www.instagram.com/vanguardroastery/",
    instagram: "https://www.instagram.com/vanguardroastery/",
    websiteReachable: true,
    addressStatus: "verified",
    contactProvenance: {
      website: { status: "verified", confidence: 96, reason: "owned_domain_reachable", verifiedAt: "2026-12-20T00:00:00Z" },
      email: { status: "verified", confidence: 95, reason: "owned_domain_match", verifiedAt: "2026-12-20T00:00:00Z" },
      phone: { status: "verified", confidence: 92, reason: "maps_match", verifiedAt: "2026-12-20T00:00:00Z" },
      instagram: { status: "verified", confidence: 90, reason: "website_backlink", verifiedAt: "2026-12-20T00:00:00Z" },
      address: { status: "verified", confidence: 95, reason: "maps_match", verifiedAt: "2026-12-20T00:00:00Z" },
    },
    status: "replied",
    opportunityScore: 86,
    opportunityAuditStatus: "scored",
    opportunityScoreSource: "council_v1",
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-26T00:00:00Z",
    ...overrides,
  };
}

function renderWithQuery(ui: React.ReactElement, qc?: QueryClient) {
  const client =
    qc ??
    new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("Phase 4.4 — Cross-View Consistency, Realtime Refresh & Cache Integrity", () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    if (typeof globalThis.ResizeObserver === "undefined") {
      (globalThis as any).ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    h.trustData = null;
    h.analyticsData = {
      totalLeads: 1450,
      contacted: 950,
      replied: 600,
      interested: 600,
      meetingBooked: 300,
      closed: 100,
      dead: 100,
      followupsDue: 50,
      messagesThisWeek: 100,
      replyRate: 63,
    };
    h.pipelineStats = [
      { status: "new", count: 400 },
      { status: "called", count: 350 },
      { status: "replied", count: 300 },
      { status: "meeting_booked", count: 200 },
      { status: "closed", count: 100 },
    ];
    h.leadsList = [makeHydratedLead()];
  });

  afterEach(() => {
    cleanup();
  });

  it("1. CRM, Pipeline, Workspace, Drawer, CSV & XLSX all agree when email turns conflicting, website becomes unreachable, business is disqualified, and audit becomes insufficient_evidence", () => {
    const degradedLead = makeHydratedLead({
      websiteReachable: false,
      isDisqualified: true,
      disqualifyReason: "permanently_closed",
      opportunityScore: 86, // stale numeric score MUST be suppressed
      opportunityAuditStatus: "insufficient_evidence",
      contactProvenance: {
        website: { status: "unverified", confidence: 40, reason: "owned_domain_unreachable", verifiedAt: "2026-12-26T00:00:00Z" },
        email: { status: "conflicting", confidence: 50, reason: "domain_conflict", verifiedAt: "2026-12-26T00:00:00Z" },
        phone: { status: "verified", confidence: 92, reason: "maps_match", verifiedAt: "2026-12-26T00:00:00Z" },
        instagram: { status: "verified", confidence: 90, reason: "website_backlink", verifiedAt: "2026-12-26T00:00:00Z" },
        address: { status: "verified", confidence: 95, reason: "maps_match", verifiedAt: "2026-12-26T00:00:00Z" },
      },
    });

    // CRM Row
    const crm = renderWithQuery(
      <ul>
        <RelationshipRow
          lead={degradedLead}
          selected={false}
          starred={false}
          onOpen={vi.fn()}
          onToggleSelect={vi.fn()}
          onToggleStar={vi.fn()}
          onExport={vi.fn()}
          onArchive={vi.fn()}
          onDuplicate={vi.fn()}
          onDelete={vi.fn()}
        />
      </ul>,
    );
    expect(crm.container.textContent).toContain("Disqualified");
    expect(crm.container.textContent).toContain("Site unreachable");
    crm.unmount();

    // Pipeline Kanban Card
    const kanban = renderWithQuery(
      <KanbanColumn
        node={{ stage: "replied", label: "Replied", color: "#4f6bff", count: 1, toNextPct: 0, nextLabel: "Meeting", alert: null }}
        count={1}
        leads={[degradedLead]}
        loading={false}
        shown={5}
        pageSize={5}
        loadedTotal={1}
        density="comfortable"
        draggingId={null}
        isOver={false}
        onShowMore={vi.fn()}
        onShowLess={vi.fn()}
        onViewAll={vi.fn()}
        onOpenLead={vi.fn()}
        onMoveLead={vi.fn()}
        onDragStartLead={vi.fn()}
        onDragEnd={vi.fn()}
        onDragOver={vi.fn()}
        onDragLeave={vi.fn()}
        onDrop={vi.fn()}
      />,
    );
    expect(screen.getByLabelText("Insufficient Evidence")).toBeTruthy();
    expect(kanban.container.textContent).toContain("Disqualified");
    expect(screen.queryByText("86")).toBeNull();
    kanban.unmount();

    // Workspace LeftSidebar
    const sidebar = renderWithQuery(<LeftSidebar lead={degradedLead} channel="email" setChannel={vi.fn()} />);
    expect(sidebar.container.textContent).toContain("Conflicting");
    expect(sidebar.container.textContent).toContain("Website unreachable");
    expect(sidebar.container.textContent).toContain("Disqualified:");
    sidebar.unmount();

    // LeadDetailsDrawer
    renderWithQuery(<LeadDetailsDrawer lead={degradedLead} isOpen={true} onClose={vi.fn()} />);
    const drawerText = document.body.textContent ?? "";
    expect(drawerText).toContain("Conflicting");
    expect(drawerText).toContain("Website unreachable");
    expect(drawerText).toContain("Disqualified:");
    expect(drawerText).toContain("Insufficient Evidence");

    // CSV & XLSX Export
    const parsedCsv = parseRfc4180Csv(leadsToCSV([degradedLead]));
    const getCsv = (col: string) => parsedCsv[1][parsedCsv[0].indexOf(col)];
    expect(getCsv("Email Status")).toBe("conflicting");
    expect(getCsv("Website Reachable")).toBe("false");
    expect(getCsv("Disqualified")).toBe("true");
    expect(getCsv("Opportunity Score")).toBe("");
    expect(getCsv("Opportunity Audit Status")).toBe("insufficient_evidence");

    const xlsxText = new TextDecoder().decode(leadsToXLSX([degradedLead]));
    expect(xlsxText).toContain("conflicting");
    expect(xlsxText).toContain("insufficient_evidence");
    expect(xlsxText).not.toContain(">86</v>");
  });

  it("2. archived -> restored transition clears archive warnings consistently across views", () => {
    const archivedLead = makeHydratedLead({
      archivedAt: "2026-12-25T00:00:00Z",
      archivedReason: "verification_failed",
    });
    const restoredLead = makeHydratedLead({
      archivedAt: null,
      archivedReason: null,
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container, rerender } = render(
      <QueryClientProvider client={qc}>
        <LeftSidebar lead={archivedLead} channel="email" setChannel={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(container.textContent).toContain("Archived");

    rerender(
      <QueryClientProvider client={qc}>
        <LeftSidebar lead={restoredLead} channel="email" setChannel={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(container.textContent).not.toContain("Archived");
  });

  it("3. Analytics renders full-workspace totals (>1,000 rows) from server summary rather than truncating to the client sample", async () => {
    renderWithQuery(<AnalyticsPage />);
    await waitFor(() => {
      expect(screen.getByText("1,450")).toBeTruthy();
    });
    expect(screen.getByText("950")).toBeTruthy();
    expect(screen.getByText("600")).toBeTruthy();
    expect(screen.getByText("300")).toBeTruthy();
    expect(screen.getByText("63%")).toBeTruthy();
  });

  it("4. Realtime event lacking business hydration fields invalidates targeted queries instead of writing an unhydrated Lead, and enforces workspace isolation", () => {
    const qc = new QueryClient();
    const originalHydrated = makeHydratedLead({ id: 801, placeId: "ChIJKeepMe801" });
    qc.setQueryData(queryKeys.lead(801), originalHydrated);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const setDataSpy = vi.spyOn(qc, "setQueryData");

    // Cross-workspace event MUST be ignored completely
    const crossResult = handleWorkspaceRealtimeLeadEvent(
      qc,
      { eventType: "UPDATE", new: { id: 801, user_id: "other-workspace", status: "dead" } },
      "workspace-owner-1",
    );
    expect(crossResult.applied).toBe(false);
    expect(crossResult.reason).toBe("workspace_mismatch");
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Same-workspace partial `leads` UPDATE event MUST invalidate hydrated queries and NEVER overwrite cache with partial data
    const sameResult = handleWorkspaceRealtimeLeadEvent(
      qc,
      { eventType: "UPDATE", new: { id: 801, user_id: "workspace-owner-1", status: "meeting_booked" } },
      "workspace-owner-1",
    );
    expect(sameResult.applied).toBe(true);
    expect(setDataSpy).not.toHaveBeenCalled();
    // Cached hydrated lead retains authoritative Place ID until hydrated refetch resolves
    expect((qc.getQueryData(queryKeys.lead(801)) as Lead).placeId).toBe("ChIJKeepMe801");

    const invalidatedKeys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(invalidatedKeys).toContain(JSON.stringify(queryKeys.lead(801)));
    expect(invalidatedKeys).toContain(JSON.stringify(queryKeys.leadTrust(801)));
    expect(invalidatedKeys).toContain(JSON.stringify(["mast", "leadOpportunityAudit", 801]));
    expect(invalidatedKeys).toContain(JSON.stringify(["mast", "leads"]));
    expect(invalidatedKeys).toContain(JSON.stringify(queryKeys.analytics));
    expect(invalidatedKeys).toContain(JSON.stringify(queryKeys.pipeline));
    expect(invalidatedKeys).not.toContain(JSON.stringify(queryKeys.me));
  });

  it("5. useSendLeadEmail, useRecordLeadActivity & useBulkUpdateLeads never strip hydrated business fields from cache and invalidate open lead/pipeline/analytics views", async () => {
    const qc = new QueryClient();
    const hydrated = makeHydratedLead({ id: 801, placeId: "ChIJHydratedIntact" });
    qc.setQueryData(queryKeys.lead(801), hydrated);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");

    // Mock unhydrated `leads` table return (no placeId, no contactProvenance)
    const unhydratedReturn = { id: 801, businessName: "Vanguard Roastery", status: "email_sent" } as Lead;
    h.sendLeadEmailMock.mockResolvedValue({ success: true, lead: unhydratedReturn });
    h.createLeadActivityMock.mockResolvedValue({ id: "act-1", leadId: 801, type: "status_changed", timestamp: "2026-12-26T00:00:00Z" });
    h.updateLeadMock.mockResolvedValue(unhydratedReturn);
    h.bulkUpdateLeadsMock.mockResolvedValue({ updated: 2 });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result: sendHook } = renderHook(() => useSendLeadEmail(), { wrapper });
    await sendHook.current.mutateAsync({ leadId: 801, body: { subject: "Hi", body: "Hello" } });
    // Hydrated business fields MUST NOT have been wiped by unhydratedReturn
    expect((qc.getQueryData(queryKeys.lead(801)) as Lead).placeId).toBe("ChIJHydratedIntact");
    let keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(queryKeys.lead(801)));
    expect(keys).toContain(JSON.stringify(queryKeys.pipeline));
    expect(keys).toContain(JSON.stringify(queryKeys.analytics));

    invalidateSpy.mockClear();
    const { result: actHook } = renderHook(() => useRecordLeadActivity(), { wrapper });
    await actHook.current.mutateAsync({
      lead: hydrated,
      activity: { type: "status_changed", content: "Moved to meeting" },
      patch: { status: "meeting_booked" },
    });
    expect((qc.getQueryData(queryKeys.lead(801)) as Lead).placeId).toBe("ChIJHydratedIntact");
    keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(queryKeys.pipeline));
    expect(keys).toContain(JSON.stringify(queryKeys.leadTrust(801)));

    invalidateSpy.mockClear();
    const { result: bulkHook } = renderHook(() => useBulkUpdateLeads(), { wrapper });
    await bulkHook.current.mutateAsync({ ids: [801, 802], updates: { status: "closed" } });
    keys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(queryKeys.lead(801)));
    expect(keys).toContain(JSON.stringify(queryKeys.lead(802)));
    expect(keys).toContain(JSON.stringify(queryKeys.pipeline));
    expect(keys).toContain(JSON.stringify(queryKeys.analytics));
  });

  it("6. failed mutation in LeadWorkspaceHeader does NOT leave UI in a false Sent/success state", async () => {
    const lead = makeHydratedLead({ id: 801, status: "new" });
    h.createLeadActivityMock.mockRejectedValue(new Error("DB write failed"));
    h.updateLeadMock.mockRejectedValue(new Error("DB write failed"));

    renderWithQuery(<LeadWorkspaceHeader lead={lead} channel="email" />);

    const sendBtn = screen.getByRole("button", { name: /Mark as sent/i });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(h.toastError).toHaveBeenCalled();
    });
    expect(h.toastSuccess).not.toHaveBeenCalled();
    // Button MUST remain "Mark as sent" (never flipped to "Sent" on failure)
    expect(screen.getByRole("button", { name: /Mark as sent/i })).toBeTruthy();
  });
});
