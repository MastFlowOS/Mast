import type { Lead } from "./api";
import { normalizeInstagram } from "./instagram";
import { classifySharedEmails, evaluateLeadContactQuality } from "./contactQuality";

/**
 * Converts an array of Lead objects into CSV formatted string.
 * Mirrors the canonical field mapping and escaping used in MAST import/export.
 *
 * Preserves all original columns in order for backwards compatibility, and
 * includes authoritative persisted opportunity intelligence fields (never
 * fabricating a numeric score when audit status is insufficient_evidence or failed).
 */
export function leadsToCSV(leads: Lead[]): string {
  const headers = [
    "Mast ID",
    "Business ID",
    "Business Name",
    "Instagram Handle",
    "Email",
    "Website",
    "Phone",
    "Niche",
    "Location",
    "Status",
    "IG Followers",
    "IG Bio",
    "Tags",
    "Priority",
    "Notes",
    "Created At",
    "Business Category",
    "Email Status",
    "Shared Email",
    "Instagram Status",
    "Phone Status",
    "Opportunity Score",
    "Opportunity Reason",
    "Audit Status",
    "Score Source",
    "Recommended Services",
  ];

  const sharedEmailMap = classifySharedEmails(
    leads.map((lead, idx) => ({
      id: lead.id ?? idx,
      businessName: lead.businessName,
      website: lead.website,
      email: lead.email,
    })),
  );

  const rows = leads.map((lead, idx) => {
    const normalizedIg = normalizeInstagram(lead.instagramHandle);
    const quality = evaluateLeadContactQuality({
      email: lead.email,
      instagram: lead.instagramHandle,
      phone: lead.phone,
      website: lead.website,
      businessName: lead.businessName,
    });
    const sharedStatus = lead.email ? (sharedEmailMap.get(lead.id ?? idx) ?? "") : "";
    const auditStatus = (lead.opportunityAuditStatus ?? "").trim();
    const scoreSource = (lead.opportunityScoreSource ?? "").trim();
    const hideNumericScore = auditStatus === "insufficient_evidence" || auditStatus === "failed";
    const exportedScore =
      !hideNumericScore && lead.opportunityScore != null && Number.isFinite(lead.opportunityScore)
        ? String(Math.round(lead.opportunityScore))
        : "";
    const opportunityReason = lead.opportunityReason ?? "";
    const recommendedServices = Array.isArray(lead.recommendedServices)
      ? lead.recommendedServices.filter(Boolean).join("; ")
      : "";

    return [
      lead.id != null ? String(lead.id) : "",
      lead.businessId ?? "",
      lead.businessName ?? "",
      normalizedIg ? normalizedIg.profileUrl : "",
      quality.email.status === "invalid" ? "" : (lead.email ?? ""),
      lead.website ?? "",
      lead.phone ?? "",
      lead.niche ?? "",
      lead.location ?? "",
      lead.status ?? "",
      lead.igFollowers != null ? String(lead.igFollowers) : "",
      lead.igBio ?? "",
      lead.tags ?? "",
      lead.priority ?? "",
      lead.notes ?? "",
      lead.createdAt ? new Date(lead.createdAt).toLocaleDateString() : "",
      lead.category ?? "",
      quality.email.status,
      sharedStatus,
      quality.instagram.status,
      quality.phone.status,
      exportedScore,
      opportunityReason,
      auditStatus,
      scoreSource,
      recommendedServices,
    ];
  });

  return [headers, ...rows]
    .map((row) =>
      row.map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`).join(","),
    )
    .join("\n");
}

/**
 * Triggers a client-side browser file download for text/blob content.
 */
export function downloadFile(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Helper to export one or more leads directly as a CSV file.
 */
export function exportLeadsAsCSV(leads: Lead[], customFilename?: string): { success: boolean; count: number; filename: string } {
  if (!leads || leads.length === 0) {
    throw new Error("No leads selected for export");
  }

  const timestamp = new Date().toISOString().slice(0, 10);
  let filename = customFilename;

  if (!filename) {
    if (leads.length === 1) {
      const sanitizedName = (leads[0].businessName || "lead")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "");
      filename = `mast-lead-${sanitizedName || leads[0].id}-${timestamp}.csv`;
    } else {
      filename = `mast-leads-export-${leads.length}-${timestamp}.csv`;
    }
  }

  const csvContent = leadsToCSV(leads);
  downloadFile(csvContent, filename, "text/csv;charset=utf-8;");

  return { success: true, count: leads.length, filename };
}
