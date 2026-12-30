import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import React from "react";
import type { Lead } from "@/lib/api";

const { enrichBatchMock, hoistedLead, useLeadsSpy } = vi.hoisted(() => ({
  enrichBatchMock: vi.fn(async () => ({
    cachedCount: 0,
    queuedCount: 0,
    desktopCompletedCount: 1,
    desktopFoundCount: 1,
    results: [],
  })),
  useLeadsSpy: vi.fn(),
  hoistedLead: {
    id: 42,
    businessName: "Acme Design Co",
    website: "https://acmedesign.com",
    email: "hello@acmedesign.com",
    phone: "+15551234567",
    address: "123 Main St",
    city: "Austin",
    state: "TX",
    status: "new",
    category: "Design",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as Lead,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => () => ({
    useSearch: () => ({}),
    useParams: () => ({}),
  }),
  Link: ({ children, to, ...rest }: any) =>
    React.createElement("a", { href: typeof to === "string" ? to : "#", ...rest }, children),
  useNavigate: () => vi.fn(),
}));

vi.mock("@/hooks/use-mast-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-mast-api")>();
  return {
    ...actual,
    useMe: () => ({
      data: { user: { id: "u1", fullName: "Test User", email: "test@example.com" } },
    }),
    useTeamWorkspace: () => ({ data: null }),
    useLeads: (params?: Record<string, string | number | undefined>) => {
      useLeadsSpy(params);
      if (params?.status === "dead") {
        return {
          data: [{ ...hoistedLead, id: 99, businessName: "Closed Bakery", status: "dead" }],
          isLoading: false,
        };
      }
      return { data: [hoistedLead], isLoading: false };
    },
    useCreateLead: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useBulkUpdateLeads: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useBulkDeleteLeads: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useEnrichOwnersBatch: () => ({ mutateAsync: enrichBatchMock, isPending: false }),
  };
});

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

import { RelationshipRow, Relationships } from "./dashboard.relationships";

const mockLead: Lead = {
  id: 42,
  businessName: "Acme Design Co",
  status: "new",
  priority: "normal",
  niche: "design",
  location: "San Francisco, CA",
  email: "hello@acmedesign.com",
  createdAt: "2026-10-14T10:00:00Z",
  updatedAt: "2026-10-14T10:00:00Z",
};

describe("RelationshipRow — Outside Lead 3-Dot Actions Menu", () => {
  afterEach(() => {
    cleanup();
  });
  it("renders 3-dot menu matching the workspace inside menu with real actions", () => {
    const onOpen = vi.fn();
    const onToggleSelect = vi.fn();
    const onToggleStar = vi.fn();
    const onExport = vi.fn();
    const onArchive = vi.fn();
    const onDuplicate = vi.fn();
    const onDelete = vi.fn();

    render(
      <RelationshipRow
        lead={mockLead}
        selected={false}
        starred={false}
        onOpen={onOpen}
        onToggleSelect={onToggleSelect}
        onToggleStar={onToggleStar}
        onExport={onExport}
        onArchive={onArchive}
        onDuplicate={onDuplicate}
        onDelete={onDelete}
      />,
    );

    const trigger = screen.getByRole("button", { name: `More actions for ${mockLead.businessName}` });
    fireEvent.pointerDown(trigger, { button: 0 });

    // Verify all 4 actions matching the inside workspace menu
    expect(screen.getByText("Export this lead")).toBeTruthy();
    expect(screen.getByText("Download this lead as CSV")).toBeTruthy();

    expect(screen.getByText("Close Opportunity")).toBeTruthy();
    expect(screen.getByText("Mark as no longer active")).toBeTruthy();

    expect(screen.getByText("Duplicate")).toBeTruthy();
    expect(screen.getByText("Create a copy of this opportunity")).toBeTruthy();

    expect(screen.getByText("Remove")).toBeTruthy();
    expect(screen.getByText("Permanently remove")).toBeTruthy();

    // Verify redundant items are removed
    expect(screen.queryByText("Open relationship")).toBeNull();
    expect(screen.queryByText("Star relationship")).toBeNull();
    expect(screen.queryByText("Remove from starred")).toBeNull();
  });

  it("calls onExport when 'Export this lead' is clicked", () => {
    const onExport = vi.fn();
    render(
      <RelationshipRow
        lead={mockLead}
        selected={false}
        starred={false}
        onOpen={vi.fn()}
        onToggleSelect={vi.fn()}
        onToggleStar={vi.fn()}
        onExport={onExport}
        onArchive={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: `More actions for ${mockLead.businessName}` }), { button: 0 });
    fireEvent.click(screen.getByText("Export this lead"));

    expect(onExport).toHaveBeenCalledWith(mockLead);
  });

  it("calls onArchive when 'Close Opportunity' is clicked", () => {
    const onArchive = vi.fn();
    render(
      <RelationshipRow
        lead={mockLead}
        selected={false}
        starred={false}
        onOpen={vi.fn()}
        onToggleSelect={vi.fn()}
        onToggleStar={vi.fn()}
        onExport={vi.fn()}
        onArchive={onArchive}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: `More actions for ${mockLead.businessName}` }), { button: 0 });
    fireEvent.click(screen.getByText("Close Opportunity"));

    expect(onArchive).toHaveBeenCalledWith(mockLead);
  });

  it("calls onDuplicate when 'Duplicate' is clicked", () => {
    const onDuplicate = vi.fn();
    render(
      <RelationshipRow
        lead={mockLead}
        selected={false}
        starred={false}
        onOpen={vi.fn()}
        onToggleSelect={vi.fn()}
        onToggleStar={vi.fn()}
        onExport={vi.fn()}
        onArchive={vi.fn()}
        onDuplicate={onDuplicate}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: `More actions for ${mockLead.businessName}` }), { button: 0 });
    fireEvent.click(screen.getByText("Duplicate"));

    expect(onDuplicate).toHaveBeenCalledWith(mockLead);
  });

  it("calls onDelete when 'Remove' is clicked", () => {
    const onDelete = vi.fn();
    render(
      <RelationshipRow
        lead={mockLead}
        selected={false}
        starred={false}
        onOpen={vi.fn()}
        onToggleSelect={vi.fn()}
        onToggleStar={vi.fn()}
        onExport={vi.fn()}
        onArchive={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={onDelete}
      />,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: `More actions for ${mockLead.businessName}` }), { button: 0 });
    fireEvent.click(screen.getByText("Remove"));

    expect(onDelete).toHaveBeenCalledWith(mockLead);
  });
});

describe("Relationships — Full Page Render & Bulk Find Owners", () => {
  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    enrichBatchMock.mockClear();
    useLeadsSpy.mockClear();
  });

  it("mounts without crashing, renders leads, and triggers bulk Find Owners", async () => {
    if (typeof Element !== "undefined" && !Element.prototype.scrollTo) {
      Element.prototype.scrollTo = vi.fn();
    }
    render(<Relationships />);

    expect(screen.getByText("Acme Design Co")).toBeTruthy();

    const rowCheckbox = screen.getByRole("checkbox", { name: "Select Acme Design Co" });
    fireEvent.click(rowCheckbox);

    const findOwnersBtn = screen.getByRole("button", { name: /find owners/i });
    fireEvent.click(findOwnersBtn);

    await waitFor(() => {
      expect(enrichBatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          leadIds: [42],
          refresh: false,
        }),
      );
    });
  });

  it("persists the selected status filter in sessionStorage across navigating away and back", () => {
    if (typeof Element !== "undefined" && !Element.prototype.scrollTo) {
      Element.prototype.scrollTo = vi.fn();
    }
    sessionStorage.setItem("mast_relationships_status_filter", "new");

    const firstRender = render(<Relationships />);
    expect(useLeadsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "new" }),
    );
    expect(screen.getByRole("combobox", { name: "Filter by status" }).textContent).toContain("New");

    // Simulate navigating into a business workspace (unmount) and coming back (remount)
    firstRender.unmount();
    useLeadsSpy.mockClear();

    render(<Relationships />);
    expect(useLeadsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "new" }),
    );
    expect(screen.getByRole("combobox", { name: "Filter by status" }).textContent).toContain("New");
  });

  it("falls back to All Statuses when sessionStorage is empty or holds an invalid status", () => {
    if (typeof Element !== "undefined" && !Element.prototype.scrollTo) {
      Element.prototype.scrollTo = vi.fn();
    }
    sessionStorage.setItem("mast_relationships_status_filter", "not_a_real_status");

    render(<Relationships />);
    expect(useLeadsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: undefined }),
    );
    expect(screen.getByRole("combobox", { name: "Filter by status" }).textContent).toContain("All Statuses");
  });

  it("shows dead leads when the Dead status filter is selected", () => {
    if (typeof Element !== "undefined" && !Element.prototype.scrollTo) {
      Element.prototype.scrollTo = vi.fn();
    }
    sessionStorage.setItem("mast_relationships_status_filter", "dead");

    render(<Relationships />);
    expect(screen.getByText("Closed Bakery")).toBeTruthy();
  });
});
