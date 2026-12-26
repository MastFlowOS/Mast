/**
 * MAST — Phase 4.3: UI Export Integrity & CRM Selected-Row Export Tests (Vitest)
 *
 * Tests real user-facing export workflows:
 * 1. Relationships CRM bulk selected-row CSV export exports ONLY selected IDs.
 * 2. Import/Export page disables export on empty scoped filters, honors archive/disqualified exclusion by default,
 *    generates real OOXML .xlsx binary (not raw CSV bytes), and aborts cleanly without success toast on pagination failure.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Lead } from "@/lib/api";
import { parseRfc4180Csv } from "@/lib/leadExport";

const h = vi.hoisted(() => ({
  leads: [] as Lead[],
  getLeadsMock: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  downloads: [] as Array<{ blob: Blob; filename: string }>,
  plan: "starter" as string,
  stableSettings: {},
  stableMeStarter: { user: { id: "user-1", fullName: "Tester", email: "t@test.com", plan: "starter" } },
  stableMeFree: { user: { id: "user-1", fullName: "Tester", email: "t@test.com", plan: "free" } },
}));

vi.mock("sonner", () => ({
  toast: {
    success: h.toastSuccess,
    error: h.toastError,
    warning: h.toastWarning,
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
    getLeads: (...args: any[]) => h.getLeadsMock(...args),
    updateSettings: vi.fn(async () => ({})),
  };
});

vi.mock("@/hooks/use-mast-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-mast-api")>();
  return {
    ...actual,
    useMe: () => ({ data: h.plan === "free" ? h.stableMeFree : h.stableMeStarter }),
    useSettings: () => ({ data: h.stableSettings }),
    useTeamWorkspace: () => ({ data: null }),
    useLeads: () => ({
      data: {
        leads: h.leads,
        pagination: { page: 1, limit: 5000, total: h.leads.length, totalPages: 1, hasMore: false, nextPage: null, nextCursor: null },
      },
      isLoading: false,
    }),
    useBulkImportLeads: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useBulkUpdateLeads: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useBulkDeleteLeads: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useCreateLead: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useEnrichOwnersBatch: () => ({ mutateAsync: vi.fn(), isPending: false }),
  };
});

import { Relationships } from "@/routes/dashboard.relationships";
import { ImportExportPage } from "@/routes/dashboard.import";

function makeLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: 1,
    businessId: "biz-1",
    placeId: "ChIJTest1",
    businessName: "Alpha Coffee",
    category: "Coffee shop",
    secondaryCategories: ["Coffee shop", "Cafe"],
    niche: "Coffee Shop",
    address: "100 Congress Ave, Austin, TX",
    location: "100 Congress Ave, Austin, TX",
    city: "Austin",
    region: "Texas",
    countryCode: "US",
    rating: 4.8,
    reviewsCount: 250,
    isDisqualified: false,
    archivedAt: null,
    website: "https://alphacoffee.com",
    email: "hello@alphacoffee.com",
    phone: "+15125550101",
    instagramHandle: "https://www.instagram.com/alphacoffee/",
    instagram: "https://www.instagram.com/alphacoffee/",
    websiteReachable: true,
    addressStatus: "verified",
    contactProvenance: {
      website: { status: "verified", confidence: 95, reason: "owned_domain", verifiedAt: "2026-12-20T00:00:00Z" },
      email: { status: "verified", confidence: 95, reason: "owned_domain", verifiedAt: "2026-12-20T00:00:00Z" },
      phone: { status: "verified", confidence: 90, reason: "maps_match", verifiedAt: "2026-12-20T00:00:00Z" },
      instagram: { status: "verified", confidence: 90, reason: "website_linked", verifiedAt: "2026-12-20T00:00:00Z" },
      address: { status: "verified", confidence: 95, reason: "maps_match", verifiedAt: "2026-12-20T00:00:00Z" },
    },
    status: "new",
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function renderWithQuery(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return await new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

describe("Phase 4.3 — UI Export Workflows & CRM Selected-Row Export", () => {
  let origCreateObjectURL: typeof URL.createObjectURL;
  let origRevokeObjectURL: typeof URL.revokeObjectURL;

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    h.downloads = [];
    h.plan = "starter";
    HTMLElement.prototype.scrollTo = vi.fn();
    origCreateObjectURL = global.URL.createObjectURL;
    origRevokeObjectURL = global.URL.revokeObjectURL;

    let lastBlob: Blob | null = null;
    global.URL.createObjectURL = vi.fn((blob: Blob) => {
      lastBlob = blob;
      return "blob:test-export";
    });
    global.URL.revokeObjectURL = vi.fn();

    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      if (lastBlob) {
        h.downloads.push({ blob: lastBlob, filename: this.download });
      }
    });
  });

  afterEach(() => {
    cleanup();
    global.URL.createObjectURL = origCreateObjectURL;
    global.URL.revokeObjectURL = origRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it("CRM Relationships exports ONLY explicitly selected rows as CSV", async () => {
    h.leads = [
      makeLead({ id: 101, businessName: "Alpha Coffee", placeId: "ChIJAlpha" }),
      makeLead({ id: 102, businessName: "Beta Roasters", placeId: "ChIJBeta" }),
      makeLead({ id: 103, businessName: "Gamma Espresso", placeId: "ChIJGamma" }),
    ];

    renderWithQuery(<Relationships />);

    // Select only Alpha Coffee (101) and Gamma Espresso (103)
    fireEvent.click(screen.getByLabelText("Select Alpha Coffee"));
    fireEvent.click(screen.getByLabelText("Select Gamma Espresso"));

    const exportBtn = screen.getByRole("button", { name: /Export CSV/i });
    fireEvent.click(exportBtn);

    await waitFor(() => {
      expect(h.downloads.length).toBe(1);
    });

    expect(h.downloads[0].filename).toMatch(/^mast-selected-leads-2-\d{4}-\d{2}-\d{2}\.csv$/);
    const bytes = await blobToUint8Array(h.downloads[0].blob);
    const csvText = new TextDecoder().decode(bytes);
    const parsed = parseRfc4180Csv(csvText);

    // Header + 2 selected rows ONLY (Beta Roasters 102 MUST NOT appear)
    expect(parsed.length).toBe(3);
    const nameCol = parsed[0].indexOf("Business Name");
    const placeIdCol = parsed[0].indexOf("Google Maps Place ID");
    expect(parsed[1][nameCol]).toBe("Alpha Coffee");
    expect(parsed[1][placeIdCol]).toBe("ChIJAlpha");
    expect(parsed[2][nameCol]).toBe("Gamma Espresso");
    expect(parsed[2][placeIdCol]).toBe("ChIJGamma");
    expect(csvText).not.toContain("Beta Roasters");
  });

  it("Import/Export page disables export when scoped filter is empty, exports genuine OOXML .xlsx binary, and excludes archived/disqualified by default", async () => {
    h.leads = [
      makeLead({ id: 1, businessName: "Active Roasters", isDisqualified: false, archivedAt: null }),
      makeLead({ id: 2, businessName: "Archived Roasters", archivedAt: "2026-12-01T00:00:00Z", archivedReason: "duplicate" }),
      makeLead({ id: 3, businessName: "Disqualified Roasters", isDisqualified: true, disqualifyReason: "closed" }),
    ];
    h.getLeadsMock.mockResolvedValue({
      leads: h.leads,
      pagination: { page: 1, limit: 500, total: 3, totalPages: 1, hasMore: false, nextPage: null, nextCursor: null },
    });

    renderWithQuery(<ImportExportPage />);

    // Switch to Export tab
    fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));

    // By default only 1 active lead is ready (2 inactive excluded)
    expect(screen.getByText(/Excluded by default: 2 inactive records/i)).toBeTruthy();

    // Selecting "By Status" with empty filter MUST disable export button and show clear reason
    fireEvent.click(screen.getByRole("button", { name: /By Status/i }));
    const exportBtn = screen.getByRole("button", { name: /Export Opportunities/i }) as HTMLButtonElement;
    expect(exportBtn.disabled).toBe(true);
    expect(screen.getAllByText(/Select a status before exporting\./i).length).toBeGreaterThanOrEqual(1);

    // Switch back to "All Opportunities", select Excel (.xlsx), and export
    fireEvent.click(screen.getByRole("button", { name: /All Opportunities/i }));
    fireEvent.click(screen.getByRole("button", { name: /Excel \(\.xlsx\)/i }));
    fireEvent.click(screen.getByRole("button", { name: /Export Opportunities/i }));

    await waitFor(() => {
      expect(h.downloads.length).toBe(1);
    });

    expect(h.downloads[0].filename).toMatch(/\.xlsx$/);
    const bytes = await blobToUint8Array(h.downloads[0].blob);
    // Genuine PKZIP OOXML header (PK\x03\x04), NOT raw CSV text!
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);
    const rawStr = new TextDecoder().decode(bytes);
    expect(rawStr).toContain("Active Roasters");
    expect(rawStr).not.toContain("Archived Roasters");
    expect(rawStr).not.toContain("Disqualified Roasters");
  });

  it("Import/Export page aborts with error toast and downloads NO file when cursor pagination fails mid-export", async () => {
    h.leads = [makeLead({ id: 1, businessName: "Active Roasters" })];
    h.getLeadsMock
      .mockResolvedValueOnce({
        leads: [makeLead({ id: 1, businessName: "Active Roasters" })],
        pagination: { page: 1, limit: 500, total: 1000, totalPages: 2, hasMore: true, nextPage: 2, nextCursor: "cur:1" },
      })
      .mockRejectedValueOnce(new Error("Gateway timeout on page 2"));

    renderWithQuery(<ImportExportPage />);
    fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Export Opportunities/i }));

    await waitFor(() => {
      expect(h.toastError).toHaveBeenCalledWith(
        expect.stringContaining("Gateway timeout on page 2"),
      );
    });

    expect(h.toastSuccess).not.toHaveBeenCalled();
    expect(h.downloads.length).toBe(0);
  });
});
