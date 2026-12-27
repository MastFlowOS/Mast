import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Lead } from "@/lib/api";
import {
  DesktopDeepAuditQueueManager,
  reconcilePersistedQueue,
  type PersistedDeepAuditQueue,
} from "@/lib/desktop/deepAuditQueue";
import { DeepAuditQueuePanel } from "@/components/mast/desktop/DeepAuditQueuePanel";
import type { DeepInvestigationResult } from "@/opportunityIntelligence/deepInvestigation";

const mocks = vi.hoisted(() => ({
  isDesktop: false,
  invokeMock: vi.fn(),
  queueStore: new Map<string, string>(),
  deepAuditData: null as any,
  councilData: null as any,
  runDeepAuditMutateAsync: vi.fn(),
  runDeepAuditPending: false,
  leadsList: [] as Lead[],
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
  },
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => mocks.isDesktop,
  invoke: (...args: any[]) => mocks.invokeMock(...args),
}));

vi.mock("@/lib/desktop", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/desktop")>();
  return {
    ...actual,
    isDesktopApp: () => mocks.isDesktop,
    cancelDesktopDeepAudit: async () => {
      mocks.invokeMock("cancel_deep_audit_desktop");
    },
    getDesktopDeepAuditQueueState: async (key: string) => mocks.queueStore.get(key) ?? null,
    setDesktopDeepAuditQueueState: async (key: string, val: string) => {
      if (!val) mocks.queueStore.delete(key);
      else mocks.queueStore.set(key, val);
    },
  };
});

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => () => ({ useSearch: () => ({}), useParams: () => ({}) }),
  Link: ({ children, ...rest }: any) => React.createElement("a", rest, children),
  useNavigate: () => vi.fn(),
}));

vi.mock("@/hooks/use-mast-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-mast-api")>();
  return {
    ...actual,
    useMe: () => ({ data: { user: { id: "u1", fullName: "Alex", email: "alex@example.com" } } }),
    useTeamWorkspace: () => ({ data: null }),
    useLeads: () => ({ data: { leads: mocks.leadsList }, isLoading: false }),
    useCreateLead: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useBulkUpdateLeads: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useBulkDeleteLeads: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useEnrichOwnersBatch: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useLeadOpportunityAudit: () => ({ data: mocks.councilData, isLoading: false }),
    useLeadDeepAudit: () => ({ data: mocks.deepAuditData, isLoading: false }),
    useRunLeadDeepAudit: () => ({
      mutateAsync: (...args: any[]) => mocks.runDeepAuditMutateAsync(...args),
      isPending: mocks.runDeepAuditPending,
    }),
  };
});

import { OpportunityCouncilPanel } from "@/components/mast/workspace/OpportunityCouncilPanel";
import { Relationships } from "@/routes/dashboard.relationships";

function makeLead(id: number, name: string): Lead {
  return {
    id,
    businessId: `biz-${id}`,
    businessName: name,
    status: "new",
    priority: "normal",
    website: `https://${name.toLowerCase().replace(/\s+/g, "")}.example.com`,
    email: `hi@${name.toLowerCase().replace(/\s+/g, "")}.example.com`,
    phone: "+1-555-0100",
    instagramHandle: name.toLowerCase().replace(/\s+/g, ""),
    niche: "Restaurant",
    location: "Chicago, IL",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    opportunityScore: 68,
    opportunityAuditStatus: "scored",
    opportunityScoreSource: "baseline_v2",
  } as Lead;
}

function makeDeepResult(leadId: number, outcome: DeepInvestigationResult["outcome"] = "opportunity_identified"): DeepInvestigationResult {
  return {
    investigationId: `deep-${leadId}`,
    leadId,
    businessId: `biz-${leadId}`,
    executionTarget: "desktop",
    rubricVersion: "deep_investigation_v1",
    auditVersion: "deep_investigation_v1",
    outcome,
    score: outcome === "insufficient_evidence" || outcome === "failed" ? null : outcome === "no_opportunity" ? 0 : 78,
    scoreBreakdown: null,
    confidence: outcome === "insufficient_evidence" ? "low" : "high",
    confidenceScore: outcome === "insufficient_evidence" ? 0 : 0.85,
    summary: outcome === "insufficient_evidence" ? "Website blocked automated access." : "Missing direct online ordering journey.",
    findings:
      outcome === "opportunity_identified"
        ? [
            {
              id: "deep:missing_online_ordering",
              problemKey: "missing_online_ordering",
              title: "No visible online ordering journey",
              category: "booking_ordering",
              observation: "The menu page was inspected, but no online ordering flow was identified.",
              evidence: "Inspected homepage and /menu.",
              sourceUrl: "https://restauranta.example.com/menu",
              observedAt: "2026-12-27T01:00:00.000Z",
              confidence: "high",
              confidenceScore: 0.88,
              potentialImpact: "Customers may need to call or switch channels to order.",
              recommendedService: "Online ordering integration",
              suggestedConversationAngle: "Do customers currently order directly on your website?",
              status: "observed",
              evidenceRefs: ["ev_deep_pages_inspected"],
            },
          ]
        : [],
    talkingPoints:
      outcome === "opportunity_identified"
        ? [
            {
              id: "tp_1",
              topic: "Direct Online Ordering",
              observed: "Menu is listed without an online ordering checkout flow.",
              whyItMatters: "Customers browsing online may drop off or rely on third-party apps.",
              conversationStarter: "Do customers currently have a way to order directly through your website, or do most orders come through other channels?",
              relevantService: "Online ordering integration",
              evidenceRef: "ev_deep_pages_inspected",
              sourceUrl: "https://restauranta.example.com/menu",
              confidence: "high",
            },
          ]
        : [],
    limitations: outcome === "insufficient_evidence" ? ["Homepage blocked automated inspection (HTTP 403)."] : [],
    unknowns: outcome === "insufficient_evidence" ? ["Could not inspect site navigation."] : [],
    inspectedSources: [
      {
        url: "https://restauranta.example.com/menu",
        kind: "internal_page",
        status: outcome === "insufficient_evidence" ? "blocked" : "inspected",
        checkedAt: "2026-12-27T01:00:00.000Z",
      },
    ],
    websiteAudit: {
      homepageUrl: "https://restauranta.example.com",
      pagesInspected: outcome === "insufficient_evidence" ? 0 : 2,
      mobileViewport: true,
      mobileOverflowX: false,
      navigationItems: ["Home", "Menu"],
      brokenLinks: [],
      ctaLabels: ["Menu"],
      outdatedSignals: [],
      contactAccessibility: ["Email visible"],
    },
    publicPresence: {
      instagramHandle: "restauranta",
      instagramAccessible: true,
      instagramBio: null,
      instagramFollowers: 500,
      instagramLastPostDays: 10,
      websiteToSocialLinked: true,
      brandingConsistencyNotes: [],
      otherProfiles: [],
    },
    businessOffering: {
      servicesAndProducts: ["Dinner Menu"],
      pricingSignals: ["$18"],
      bookingFlows: [],
      orderingFlows: [],
      inquiryFlows: [],
    },
    councilReview: {
      verdict: outcome === "insufficient_evidence" ? "insufficient_evidence" : "scored",
      acceptedCount: outcome === "opportunity_identified" ? 1 : 0,
      rejectedCount: 0,
      evidenceCoverage: outcome === "insufficient_evidence" ? 0.25 : 1,
      criticsRun: ["website_ux_conversion"],
      contradictions: [],
    },
    recommendedServices: outcome === "opportunity_identified" ? ["Online ordering integration"] : [],
    serviceProfileHash: "prof-hash",
    evidenceHash: "ev-hash",
    investigatedAt: "2026-12-27T01:00:00.000Z",
    durationMs: 1200,
    failureReason: null,
  };
}

describe("Phase 9 — Desktop Sequential Deep Audit Queue", () => {
  beforeEach(() => {
    mocks.isDesktop = true;
    mocks.invokeMock.mockReset();
    mocks.queueStore.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("executes 5 leads in exact sequential order with max 1 active at any moment and prevents duplicates", async () => {
    const executionOrder: number[] = [];
    const manager = new DesktopDeepAuditQueueManager({
      storage: { load: async () => null, save: async () => undefined },
      cancelHook: async () => undefined,
      executor: async (item, { onStage }) => {
        executionOrder.push(item.leadId);
        onStage("inspecting_website", "Inspecting website");
        await new Promise((r) => setTimeout(r, 15));
        return { deepAudit: makeDeepResult(item.leadId) };
      },
    });

    const leads = [1, 2, 3, 4, 5].map((id) => makeLead(id, `Restaurant ${id}`));
    const first = manager.enqueue(leads);
    expect(first.addedCount).toBe(5);
    expect(first.skippedDuplicates).toBe(0);

    // Enqueue duplicates while running/waiting -> prevented!
    const dup = manager.enqueue([leads[0], leads[2]]);
    expect(dup.addedCount).toBe(0);
    expect(dup.skippedDuplicates).toBe(2);

    await waitFor(() => {
      expect(manager.getSnapshot().completedCount).toBe(5);
    });

    expect(executionOrder).toEqual([1, 2, 3, 4, 5]);
    expect(manager.getMaxObservedConcurrent()).toBe(1);
    expect(manager.getSnapshot().activeExecutionCount).toBe(0);
  });

  it("supports pause, resume, cancellation cleanup, failure isolation, and safe retry without duplicating completed items", async () => {
    const cancelSpy = vi.fn(async () => undefined);
    let failLead2 = true;
    let releaseLead1!: () => void;

    const manager = new DesktopDeepAuditQueueManager({
      storage: { load: async () => null, save: async () => undefined },
      cancelHook: cancelSpy,
      executor: async (item, { signal }) => {
        if (item.leadId === 1) {
          await new Promise<void>((resolve, reject) => {
            releaseLead1 = resolve;
            signal.addEventListener("abort", () => reject(new Error("Deep audit cancelled")), { once: true });
          });
        }
        if (item.leadId === 2 && failLead2) {
          throw new Error("Temporary network glitch on lead 2");
        }
        return { deepAudit: makeDeepResult(item.leadId) };
      },
    });

    manager.enqueue([makeLead(1, "Lead 1"), makeLead(2, "Lead 2"), makeLead(3, "Lead 3")]);
    await waitFor(() => expect(manager.getSnapshot().runningItem?.leadId).toBe(1));

    // Pause before cancelling so Lead 2 waits until resumed
    manager.pause();
    await manager.cancelCurrent();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().items.find((i) => i.leadId === 1)?.status).toBe("cancelled");
    expect(manager.getSnapshot().items.find((i) => i.leadId === 2)?.status).toBe("waiting");

    // Resume: Lead 2 fails, Lead 3 still completes (failed audit does not block later items!)
    manager.resume();
    await waitFor(() => {
      const snap = manager.getSnapshot();
      expect(snap.completedCount).toBe(1);
      expect(snap.failedCount).toBe(1);
    });
    expect(manager.getSnapshot().items.find((i) => i.leadId === 3)?.status).toBe("completed");

    // Retry failed/cancelled without duplicating completed Lead 3
    failLead2 = false;
    const retried = manager.retryFailed();
    expect(retried).toBe(2); // Lead 1 (cancelled) + Lead 2 (failed)
    // Release Lead 1 cleanly on retry
    await waitFor(() => expect(manager.getSnapshot().runningItem?.leadId).toBe(1));
    releaseLead1();

    await waitFor(() => expect(manager.getSnapshot().completedCount).toBe(3));
    expect(manager.getSnapshot().totalQueued).toBe(3);
  });

  it("reconciles interrupted running audits on restart without marking them completed", () => {
    const persisted: PersistedDeepAuditQueue = {
      version: 1,
      isPaused: false,
      savedAt: "2026-12-27T01:00:00.000Z",
      items: [
        {
          leadId: 1,
          businessName: "Done Cafe",
          website: null,
          instagramHandle: null,
          leadSnapshot: { id: 1, businessName: "Done Cafe" },
          status: "completed",
          stage: "finalizing_report",
          stageLabel: "Finalizing report",
          progressPct: 100,
          outcome: "opportunity_identified",
          score: 75,
          findingsCount: 2,
          error: null,
          enqueuedAt: "2026-12-27T00:55:00.000Z",
          startedAt: "2026-12-27T00:55:01.000Z",
          completedAt: "2026-12-27T00:56:00.000Z",
          durationMs: 59000,
        },
        {
          leadId: 2,
          businessName: "Mid Crash Bakery",
          website: null,
          instagramHandle: null,
          leadSnapshot: { id: 2, businessName: "Mid Crash Bakery" },
          status: "running",
          stage: "inspecting_website",
          stageLabel: "Inspecting website",
          progressPct: 29,
          outcome: null,
          score: null,
          findingsCount: null,
          error: null,
          enqueuedAt: "2026-12-27T00:55:00.000Z",
          startedAt: "2026-12-27T00:56:01.000Z",
          completedAt: null,
          durationMs: null,
        },
      ],
    };

    const reconciled = reconcilePersistedQueue(persisted);
    expect(reconciled.isPaused).toBe(true);
    expect(reconciled.items[0].status).toBe("completed");
    expect(reconciled.items[1].status).toBe("interrupted");
    expect(reconciled.items[1].error).toContain("Interrupted");
  });
});

describe("Phase 9 — Deep Audit UI, Multi-Select & Desktop-Only Queue Visibility", () => {
  afterEach(() => {
    cleanup();
    mocks.deepAuditData = null;
    mocks.councilData = null;
    mocks.leadsList = [];
  });

  it("shows 'Run Deep Audits' multi-select action in Desktop app and hides it on Web", () => {
    const qc = new QueryClient();
    mocks.leadsList = [makeLead(1, "Alpha Cafe"), makeLead(2, "Beta Grill")];

    // 1. Web app: desktop bulk deep audit button MUST NOT appear
    mocks.isDesktop = false;
    const webRender = render(
      <QueryClientProvider client={qc}>
        <Relationships />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByLabelText("Select Alpha Cafe"));
    expect(screen.queryByTestId("bulk-run-deep-audits-btn")).toBeNull();
    webRender.unmount();

    // 2. Desktop app: multi-select reveals 'Run Deep Audits (2)'
    mocks.isDesktop = true;
    render(
      <QueryClientProvider client={qc}>
        <Relationships />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByLabelText("Select Alpha Cafe"));
    fireEvent.click(screen.getByLabelText("Select Beta Grill"));
    const btn = screen.getByTestId("bulk-run-deep-audits-btn");
    expect(btn.textContent).toContain("Run Deep Audits (2)");
  });

  it("renders DeepAuditQueuePanel with accurate running, waiting, and completed counts", () => {
    render(
      <DeepAuditQueuePanel
        snapshot={{
          items: [
            {
              leadId: 1,
              businessName: "Restaurant A",
              website: null,
              instagramHandle: null,
              leadSnapshot: { id: 1, businessName: "Restaurant A" },
              status: "running",
              stage: "inspecting_website",
              stageLabel: "Inspecting website",
              progressPct: 29,
              outcome: null,
              score: null,
              findingsCount: null,
              error: null,
              enqueuedAt: "",
              startedAt: "",
              completedAt: null,
              durationMs: null,
            },
            {
              leadId: 2,
              businessName: "Restaurant B",
              website: null,
              instagramHandle: null,
              leadSnapshot: { id: 2, businessName: "Restaurant B" },
              status: "waiting",
              stage: null,
              stageLabel: null,
              progressPct: null,
              outcome: null,
              score: null,
              findingsCount: null,
              error: null,
              enqueuedAt: "",
              startedAt: null,
              completedAt: null,
              durationMs: null,
            },
          ],
          isPaused: false,
          isProcessing: true,
          totalQueued: 2,
          runningItem: {
            leadId: 1,
            businessName: "Restaurant A",
            website: null,
            instagramHandle: null,
            leadSnapshot: { id: 1, businessName: "Restaurant A" },
            status: "running",
            stage: "inspecting_website",
            stageLabel: "Inspecting website",
            progressPct: 29,
            outcome: null,
            score: null,
            findingsCount: null,
            error: null,
            enqueuedAt: "",
            startedAt: "",
            completedAt: null,
            durationMs: null,
          },
          completedCount: 0,
          failedCount: 0,
          cancelledCount: 0,
          interruptedCount: 0,
          waitingCount: 1,
          currentStage: "inspecting_website",
          currentStageLabel: "Inspecting website",
          activeProgressPct: 29,
          estimatedRemainingMs: null,
          activeExecutionCount: 1,
        }}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onCancelCurrent={vi.fn()}
        onRemoveItem={vi.fn()}
        onClearRemaining={vi.fn()}
        onClearFinished={vi.fn()}
        onRetryFailed={vi.fn()}
      />,
    );

    const panel = screen.getByTestId("desktop-deep-audit-queue");
    expect(panel.textContent).toContain("Running: Restaurant A");
    expect(panel.textContent).toContain("Inspecting website (29%)");
    expect(panel.textContent).toContain("Restaurant B");
    expect(panel.textContent).toContain("Waiting");
  });

  it("renders completed Deep Audit findings & talking points and distinguishes insufficient_evidence (never 0/100)", () => {
    const qc = new QueryClient();
    const lead = makeLead(10, "Restaurant A");

    // Case 1: Opportunity identified
    mocks.deepAuditData = {
      deepAudit: makeDeepResult(10, "opportunity_identified"),
      history: [],
      discoverySummary: { score: 68, status: "scored", source: "baseline_v2", reason: "Discovery" },
      profile: null,
      staleForCurrentProfile: false,
    };

    const r1 = render(
      <QueryClientProvider client={qc}>
        <OpportunityCouncilPanel lead={lead} />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("deep-opportunity-panel").textContent).toContain("68/100");
    expect(screen.getByTestId("deep-opportunity-panel").textContent).toContain("78/100");
    expect(screen.getByTestId("deep-opportunity-panel").textContent).toContain("Direct Online Ordering");
    expect(screen.getByTestId("deep-opportunity-panel").textContent).toContain(
      "Do customers currently have a way to order directly through your website",
    );
    r1.unmount();

    // Case 2: Insufficient evidence -> MUST show '—', NEVER '0/100'
    mocks.deepAuditData = {
      deepAudit: makeDeepResult(10, "insufficient_evidence"),
      history: [],
      discoverySummary: { score: 68, status: "scored", source: "baseline_v2", reason: "Discovery" },
      profile: null,
      staleForCurrentProfile: false,
    };

    render(
      <QueryClientProvider client={qc}>
        <OpportunityCouncilPanel lead={lead} />
      </QueryClientProvider>,
    );
    const txt = screen.getByTestId("deep-opportunity-panel").textContent ?? "";
    expect(txt).toContain("Insufficient evidence");
    expect(txt).toContain("Homepage blocked automated inspection");
    expect(txt).not.toContain("0/100");
  });

  it("runLeadDeepAudit in Desktop mode uses execution_target='desktop' and NEVER falls back to cloud /run on local failure", async () => {
    mocks.isDesktop = true;
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }));
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as any;
    mocks.invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "run_deep_audit_desktop") {
        throw new Error("Local Playwright browser unavailable");
      }
      return null;
    });

    try {
      const { runLeadDeepAudit } = await import("@/lib/api");
      await expect(
        runLeadDeepAudit(99, { lead: makeLead(99, "Local Only Cafe") }),
      ).rejects.toThrow("Local Playwright browser unavailable");

      // Confirm NO HTTP call to /v1/intelligence/deep-audit/99/run occurred
      const cloudRunCalls = (fetchSpy.mock.calls as any[]).filter((call) =>
        String(call[0]).includes("/deep-audit/99/run"),
      );
      expect(cloudRunCalls.length).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("preserves locally collected evidence when /finalize fails and reuses the same evidence & investigationId on retry", async () => {
    mocks.isDesktop = true;
    localStorage.clear();

    const { supabase } = await import("@/lib/supabase");
    const sessionSpy = supabase
      ? vi.spyOn(supabase.auth, "getSession").mockResolvedValue({
          data: { session: { access_token: "test-jwt-token" } as any },
          error: null,
        })
      : null;

    let finalizeCalls = 0;
    const sentPayloads: any[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: any, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.includes("/deep-audit/77/finalize")) {
        finalizeCalls += 1;
        sentPayloads.push(JSON.parse(String(init?.body ?? "{}")));
        if (finalizeCalls === 1) {
          return new Response(JSON.stringify({ error: "Simulated API outage" }), { status: 503 });
        }
        return new Response(JSON.stringify({ deepAudit: makeDeepResult(77) }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as any;

    let localCrawlCount = 0;
    mocks.invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "run_deep_audit_desktop") {
        localCrawlCount += 1;
        return {
          executionTarget: "desktop",
          collectedAt: "2026-12-27T02:00:00.000Z",
          durationMs: 950,
          business: { id: "biz-77", leadId: 77, name: "Recovery Bakery" },
          websitePages: [
            {
              url: "https://recoverybakery.example.com",
              finalUrl: "https://recoverybakery.example.com/",
              kind: "homepage",
              status: "inspected",
              statusCode: 200,
              https: true,
              hasMobileViewport: false,
            },
          ],
          publicPresence: { instagramStatus: "missing" },
        };
      }
      return null;
    });

    try {
      const { runLeadDeepAudit } = await import("@/lib/api");
      const lead = makeLead(77, "Recovery Bakery");

      // Attempt 1: local crawl succeeds, /finalize fails with 503 -> error thrown, evidence preserved
      await expect(runLeadDeepAudit(77, { lead })).rejects.toThrow(/Simulated API outage/i);
      expect(localCrawlCount).toBe(1);
      expect(mocks.queueStore.has("mast_desktop_pending_deep_evidence_v1:77")).toBe(true);

      // Attempt 2 (retry): reuses preserved local evidence WITHOUT re-crawling and sends same investigationId
      const retryRes = await runLeadDeepAudit(77, { lead });
      expect(retryRes.deepAudit.leadId).toBe(77);
      expect(localCrawlCount).toBe(1);
      expect(finalizeCalls).toBe(2);
      expect(sentPayloads[0].investigationId).toBeTruthy();
      expect(sentPayloads[1].investigationId).toBe(sentPayloads[0].investigationId);
      expect(mocks.queueStore.has("mast_desktop_pending_deep_evidence_v1:77")).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      sessionSpy?.mockRestore();
      localStorage.clear();
    }
  });
});
