/**
 * MAST — Phase 4.2: Truthful Verification UI, Cross-View Consistency & Cache Invalidation Tests
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Lead } from "@/lib/api";

const h = vi.hoisted(() => ({
  trustData: null as any,
  explanationData: null as any,
  triggerAuditMock: vi.fn(async () => ({ outcome: "scheduled" })),
  runWebsiteAuditMock: vi.fn(async () => ({ audit: { id: "a1" } })),
  checkIgMock: vi.fn(async () => ({ activity: { instagram: { status: "active" } } })),
  generateLeadsMock: vi.fn(async () => ({ leads: [], delivered: 0, requested: 10, shortfall: 10, status: "queued", generated: 0, cost: 0, source: "live", credits: { limit: 100, used: 0, remaining: 100 }, jobId: "j1", mode: "scrape", pending: true })),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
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
    triggerLeadOpportunityAudit: h.triggerAuditMock,
    runLeadWebsiteAudit: h.runWebsiteAuditMock,
    checkLeadInstagramActivity: h.checkIgMock,
    generateLeads: h.generateLeadsMock,
  };
});

vi.mock("@/hooks/use-mast-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-mast-api")>();
  return {
    ...actual,
    useUpdateLead: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useCreateFollowup: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useUpdateFollowup: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useRecordLeadActivity: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useLeadFollowups: () => ({ data: [], isLoading: false, isError: false }),
    useLeadActivities: () => ({ data: [], isLoading: false, isError: false }),
    useLeadTrust: () => ({ data: h.trustData, isLoading: false, isError: false }),
    useOpportunityInsight: () => ({ data: null, isLoading: false, isError: false }),
    useOpportunityExplanation: () => ({ data: h.explanationData, isLoading: false, isError: false }),
    useLeadBusinessActivity: () => ({ data: undefined, isLoading: false, isError: false }),
    useLeadOpportunityAudit: () => ({ data: null, isLoading: false, isError: false }),
    useEnrichLeadOwner: () => ({ mutateAsync: vi.fn(), isPending: false }),
  };
});

import { LeftSidebar } from "../workspace/LeftSidebar";
import { KanbanColumn } from "../pipeline/PipelineKanbanView";
import { scoreBandOf } from "../pipeline/kanbanHelpers";
import { LeadDetailsDrawer } from "../LeadDetailsDrawer";
import { RelationshipRow } from "@/routes/dashboard.relationships";
import {
  queryKeys,
  useCheckLeadInstagramActivity,
  useGenerateLeads,
  useRunLeadWebsiteAudit,
  useTriggerLeadOpportunityAudit,
} from "@/hooks/use-mast-api";

function renderWithQuery(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

function makeHydratedLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: 501,
    businessId: "biz-501",
    placeId: "ChIJLondonCoffee1",
    businessName: "Thames Roasters",
    email: "events@venuehost.co.uk",
    phone: "+44 20 7946 0958",
    website: "https://thamesroasters.co.uk",
    instagramHandle: "https://www.instagram.com/thamesroasters/",
    instagram: "https://www.instagram.com/thamesroasters/",
    niche: "Coffee Shop",
    category: "Coffee shop",
    secondaryCategories: ["Coffee shop", "Cafe"],
    address: "10 Fleet St, London EC4Y 1AA, UK",
    location: "10 Fleet St, London EC4Y 1AA, UK",
    city: "London",
    region: "Europe",
    countryCode: "GB",
    rating: 4.7,
    reviewsCount: 312,
    isDisqualified: false,
    disqualifyReason: null,
    archivedAt: null,
    archivedReason: null,
    websiteReachable: false,
    addressStatus: "conflicting",
    contactProvenance: {
      email: { status: "unverified", confidence: 35, reason: "venue_operator_role", verifiedAt: "2026-12-26T00:00:00Z" },
      phone: { status: "conflicting", confidence: 50, reason: "maps_vs_website_phone_conflict", verifiedAt: "2026-12-26T00:00:00Z" },
      instagram: { status: "partially_verified", confidence: 75, reason: "brand_handle_match", verifiedAt: "2026-12-26T00:00:00Z" },
      website: { status: "unverified", confidence: 45, reason: "owned_domain_unreachable", verifiedAt: "2026-12-26T00:00:00Z" },
      address: { status: "conflicting", confidence: 40, reason: "zip_mismatch", verifiedAt: "2026-12-26T00:00:00Z" },
    },
    status: "new",
    opportunityScore: 55,
    opportunityAuditStatus: "insufficient_evidence",
    opportunityScoreSource: "council_v1",
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
    ...overrides,
  };
}

describe("Phase 4.2 — Truthful Verification UI & Cross-View Consistency", () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    h.trustData = null;
    h.explanationData = {
      score: 55,
      professionSlug: "web_designer",
      professionMatch: "moderate",
      summary: "Check website availability.",
      reasons: [],
    };
  });

  afterEach(() => {
    cleanup();
  });

  it("LeftSidebar shows truthful non-Verified badges, no fabricated /contact URL, no hardcoded 🇺🇸, and real quality warnings", () => {
    const lead = makeHydratedLead({
      isDisqualified: true,
      disqualifyReason: "permanently_closed",
      archivedAt: "2026-12-26T09:00:00Z",
      archivedReason: "low_confidence",
    });

    const { container } = renderWithQuery(<LeftSidebar lead={lead} channel="email" setChannel={vi.fn()} />);

    // Correct UK flag, NEVER hardcoded US flag
    expect(container.textContent).toContain("London, GB 🇬🇧");
    expect(container.textContent).not.toContain("🇺🇸");

    // No fabricated `/contact` URL
    expect(container.textContent).toContain("https://thamesroasters.co.uk");
    expect(container.textContent).not.toContain("thamesroasters.co.uk/contact");

    // Authoritative rating, reviews, Place ID, unreachable website, address conflict, disqualified & archived warnings
    expect(container.textContent).toContain("★ 4.7");
    expect(container.textContent).toContain("312 reviews");
    expect(container.textContent).toContain("Website unreachable");
    expect(container.textContent).toContain("Address conflict");
    expect(container.textContent).toContain("Disqualified:");
    expect(container.textContent).toContain("permanently_closed");
    expect(container.textContent).toContain("Archived");
    expect(container.textContent).toContain("ID: ChIJLondonCoff");

    // Contact badges must NEVER show "Verified" for unverified(35/45), conflicting(50), or partially_verified(75)
    expect(screen.getAllByText("Unverified").length).toBeGreaterThanOrEqual(2); // email + website
    expect(screen.getByText("Conflicting")).toBeTruthy(); // phone
    expect(screen.getByText("Partially Verified")).toBeTruthy(); // instagram
    expect(screen.queryByText("Verified")).toBeNull();

    // Expand "Why This Opportunity" and verify no hardcoded "Direct email verified" / "Custom domain discovered"
    fireEvent.click(screen.getByRole("button", { name: /Why This Opportunity/i }));
    expect(container.textContent).not.toContain("Direct email verified");
    expect(container.textContent).not.toContain("Custom domain discovered");
    expect(container.textContent).not.toContain("Active domain registered");
  });

  it("omits rating/reviews and country flag cleanly when missing (never fabricates values)", () => {
    const bareLead = makeHydratedLead({
      rating: null,
      reviewsCount: null,
      countryCode: null,
      city: null,
      placeId: null,
      websiteReachable: null,
      addressStatus: null,
      contactProvenance: null,
      isDisqualified: false,
      archivedAt: null,
    });

    const { container } = renderWithQuery(<LeftSidebar lead={bareLead} channel="email" setChannel={vi.fn()} />);
    expect(container.textContent).not.toContain("🇺🇸");
    expect(container.textContent).not.toContain("★");
    expect(container.textContent).not.toContain("reviews");
    expect(container.textContent).not.toContain("verified outreach opportunities");
  });

  it("Pipeline Kanban suppresses stale numeric ScoreRing for insufficient_evidence and failed audits", () => {
    const insufficientLead = makeHydratedLead({
      id: 601,
      opportunityScore: 55,
      opportunityAuditStatus: "insufficient_evidence",
    });
    const failedLead = makeHydratedLead({
      id: 602,
      opportunityScore: 71,
      opportunityAuditStatus: "failed",
    });
    const scoredLead = makeHydratedLead({
      id: 603,
      opportunityScore: 84,
      opportunityAuditStatus: "scored",
      opportunityScoreSource: "council_v1",
    });

    expect(scoreBandOf(55, { auditStatus: "insufficient_evidence" })).toBe("unscored");
    expect(scoreBandOf(71, { auditStatus: "failed" })).toBe("unscored");
    expect(scoreBandOf(84, { auditStatus: "scored", scoreSource: "council_v1" })).toBe("hot");

    render(
      <KanbanColumn
        node={{ stage: "new", label: "New", color: "#4f6bff", count: 3, toNextPct: 0, nextLabel: "Contacted", alert: null }}
        count={3}
        leads={[insufficientLead, failedLead, scoredLead]}
        loading={false}
        shown={5}
        pageSize={5}
        loadedTotal={3}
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
    expect(screen.getByLabelText("Audit Failed")).toBeTruthy();
    expect(screen.getByLabelText("Opportunity score 84")).toBeTruthy();
    // Stale numeric scores 55 and 71 must NOT appear
    expect(screen.queryByText("55")).toBeNull();
    expect(screen.queryByText("71")).toBeNull();
  });

  it("LeadDetailsDrawer renders identical authoritative rating, Place ID, warnings, and non-Verified contact badges", () => {
    const lead = makeHydratedLead({
      isDisqualified: true,
      disqualifyReason: "permanently_closed",
    });
    renderWithQuery(
      <LeadDetailsDrawer lead={lead} isOpen={true} onClose={vi.fn()} />,
    );
    const drawerText = document.body.textContent ?? "";
    expect(drawerText).toContain("★ 4.7");
    expect(drawerText).toContain("312 reviews");
    expect(drawerText).toContain("Place ID: ChIJLondonCoffee1");
    expect(drawerText).toContain("Website unreachable");
    expect(drawerText).toContain("Address conflict");
    expect(drawerText).toContain("Disqualified:");
    expect(drawerText).toContain("Insufficient Evidence");
    expect(screen.queryByText("Verified")).toBeNull();
  });

  it("CRM (RelationshipRow) and Lead Workspace (LeftSidebar) display identical authoritative rating, country, and warning signals for the same lead", () => {
    const lead = makeHydratedLead({
      isDisqualified: true,
      disqualifyReason: "permanently_closed",
    });

    const crmRender = render(
      <ul>
        <RelationshipRow
          lead={lead}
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
    const crmText = crmRender.container.textContent ?? "";
    expect(crmText).toContain("Thames Roasters");
    expect(crmText).toContain("London, GB 🇬🇧");
    expect(crmText).not.toContain("🇺🇸");
    expect(crmText).toContain("★ 4.7");
    expect(crmText).toContain("312 reviews");
    expect(crmText).toContain("Disqualified");
    expect(crmText).toContain("Site unreachable");
    expect(crmText).toContain("Address conflict");
    crmRender.unmount();

    const wsRender = renderWithQuery(<LeftSidebar lead={lead} channel="email" setChannel={vi.fn()} />);
    const wsText = wsRender.container.textContent ?? "";
    expect(wsText).toContain("Thames Roasters");
    expect(wsText).toContain("London, GB 🇬🇧");
    expect(wsText).toContain("★ 4.7");
    expect(wsText).toContain("312 reviews");
    expect(wsText).toContain("Disqualified");
    expect(wsText).toContain("Website unreachable");
    expect(wsText).toContain("Address conflict");
  });

  it("targeted query cache invalidation refreshes lead, trust, leads list, and pipeline after audits/checks/discovery without wiping unrelated keys", async () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result: auditHook } = renderHook(() => useTriggerLeadOpportunityAudit(501), { wrapper });
    await auditHook.current.mutateAsync(true);
    const auditKeys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(auditKeys).toContain(JSON.stringify(queryKeys.lead(501)));
    expect(auditKeys).toContain(JSON.stringify(queryKeys.leadTrust(501)));
    expect(auditKeys).toContain(JSON.stringify(["mast", "leads"]));
    expect(auditKeys).not.toContain(JSON.stringify(queryKeys.me));

    invalidateSpy.mockClear();
    const { result: webAuditHook } = renderHook(() => useRunLeadWebsiteAudit(501), { wrapper });
    await webAuditHook.current.mutateAsync();
    const webKeys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(webKeys).toContain(JSON.stringify(queryKeys.lead(501)));
    expect(webKeys).toContain(JSON.stringify(queryKeys.leadTrust(501)));
    expect(webKeys).toContain(JSON.stringify(["mast", "leads"]));

    invalidateSpy.mockClear();
    const { result: igHook } = renderHook(() => useCheckLeadInstagramActivity(501), { wrapper });
    await igHook.current.mutateAsync();
    const igKeys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(igKeys).toContain(JSON.stringify(queryKeys.lead(501)));
    expect(igKeys).toContain(JSON.stringify(queryKeys.leadTrust(501)));
    expect(igKeys).toContain(JSON.stringify(["mast", "leads"]));

    invalidateSpy.mockClear();
    const { result: genHook } = renderHook(() => useGenerateLeads(), { wrapper });
    await genHook.current.mutateAsync({ quantity: 10, region: "United States", niche: "Coffee Shop", mode: "scrape", channels: ["email"] });
    const genKeys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(genKeys).toContain(JSON.stringify(["mast", "leads"]));
    expect(genKeys).toContain(JSON.stringify(queryKeys.pipeline));
  });
});
