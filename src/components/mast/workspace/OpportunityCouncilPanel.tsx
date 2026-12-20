import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  HelpCircle,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import type { Lead } from "@/lib/api";
import {
  useLeadOpportunityAudit,
  useTriggerLeadOpportunityAudit,
} from "@/hooks/use-mast-api";
import { resolveScoreDisplay } from "@/lib/trustPanel";

interface OpportunityCouncilPanelProps {
  lead: Lead;
}

const TYPE_LABELS: Record<string, { label: string; color: string }> = {
  visible_deficiency: {
    label: "Visible Deficiency",
    color: "bg-rose-500/10 text-rose-400 border-rose-500/25",
  },
  growth_opportunity: {
    label: "Growth Opportunity",
    color: "bg-emerald-500/10 text-emerald-400 border-emerald-500/25",
  },
  operational_opportunity: {
    label: "Operational Opportunity",
    color: "bg-amber-500/10 text-amber-400 border-amber-500/25",
  },
};

export function OpportunityCouncilPanel({ lead }: OpportunityCouncilPanelProps) {
  const [open, setOpen] = useState(true);
  const [expandedEvidenceId, setExpandedEvidenceId] = useState<string | null>(null);
  const { data, isLoading } = useLeadOpportunityAudit(lead.id, Boolean(lead.businessId));
  const triggerAudit = useTriggerLeadOpportunityAudit(lead.id);

  if (!lead.businessId) return null;

  const audit = data?.audit ?? null;
  const effectiveScore = audit ? audit.opportunity_score : lead.opportunityScore;
  const effectiveStatus = audit?.status ?? lead.opportunityAuditStatus;
  const effectiveSource = audit ? "council_v1" : lead.opportunityScoreSource;
  const scoreDisplay = resolveScoreDisplay(effectiveScore, {
    auditStatus: effectiveStatus,
    scoreSource: effectiveSource,
  });

  const findings = Array.isArray(audit?.findings) ? audit.findings : [];
  const contradictions = Array.isArray(audit?.contradictions) ? audit.contradictions : [];
  const recommendedServices =
    Array.isArray(audit?.recommended_services) && audit.recommended_services.length > 0
      ? audit.recommended_services
      : Array.isArray(lead.recommendedServices)
        ? lead.recommendedServices
        : [];
  const evidenceById = data?.evidenceById ?? {};

  const handleRunAudit = async (forceRefresh = false) => {
    try {
      const res = await triggerAudit.mutateAsync(forceRefresh);
      if (res.outcome === "scheduled") {
        toast.success("Opportunity Intelligence audit queued.");
      } else if (res.outcome === "reused") {
        toast.success("Loaded cached Opportunity Intelligence verdict.");
      } else {
        toast.info("An opportunity audit is already queued or running.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not schedule opportunity audit.");
    }
  };

  return (
    <div className="rounded-2xl border border-border/80 bg-card/40 p-4 space-y-3 shadow-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-2 text-left text-xs font-semibold text-foreground hover:text-white transition-colors"
        >
          <Sparkles className="size-3.5 text-brand" />
          <span>Opportunity Intelligence</span>
          {scoreDisplay.sourceLabel && (
            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wider bg-muted text-muted-foreground border border-border">
              {scoreDisplay.sourceLabel}
            </span>
          )}
          {open ? (
            <ChevronUp className="size-3.5 text-muted-foreground" />
          ) : (
            <ChevronDown className="size-3.5 text-muted-foreground" />
          )}
        </button>

        <button
          type="button"
          onClick={() => void handleRunAudit(Boolean(audit))}
          disabled={triggerAudit.isPending}
          title="Run or refresh Council of Critics audit"
          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-semibold border border-border bg-background/70 text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
        >
          {triggerAudit.isPending ? (
            <Loader2 className="size-3 animate-spin" />
          ) : (
            <RefreshCw className="size-3" />
          )}
          {audit ? "Re-audit" : "Audit"}
        </button>
      </div>

      {open && (
        <div className="space-y-3 pt-1">
          {isLoading ? (
            <p className="text-xs text-muted-foreground animate-pulse">Loading opportunity audit…</p>
          ) : (
            <>
              {/* Status & Score Summary */}
              <div className="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-background/50 px-3 py-2">
                <div className="flex items-center gap-2 min-w-0">
                  {scoreDisplay.status === "insufficient_evidence" ? (
                    <HelpCircle className="size-4 text-amber-400 shrink-0" />
                  ) : scoreDisplay.status === "failed" ? (
                    <AlertTriangle className="size-4 text-rose-400 shrink-0" />
                  ) : (
                    <ShieldCheck className="size-4 text-emerald-400 shrink-0" />
                  )}
                  <span className="text-xs font-semibold text-foreground truncate">
                    {scoreDisplay.level}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {audit?.confidence != null && scoreDisplay.isScored && (
                    <span className="text-[10px] font-mono text-muted-foreground">
                      {Math.round(Number(audit.confidence) * 100)}% conf
                    </span>
                  )}
                  <span className="text-xs font-mono font-bold text-foreground">
                    {scoreDisplay.isScored && scoreDisplay.score != null
                      ? `${scoreDisplay.score}/100`
                      : "—"}
                  </span>
                </div>
              </div>

              {data?.staleForCurrentProfile && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-300">
                  Your freelancer services changed since this audit ran. Click <strong>Re-audit</strong> to evaluate against your current profile.
                </div>
              )}

              {/* Authoritative Reason */}
              {(audit?.opportunity_reason || lead.opportunityReason) && (
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {audit?.opportunity_reason ?? lead.opportunityReason}
                </p>
              )}

              {/* Recommended Freelancer Services */}
              {recommendedServices.length > 0 && (
                <div className="space-y-1">
                  <span className="block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Recommended Service Fit
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {recommendedServices.map((svc) => (
                      <span
                        key={svc}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-brand/10 text-brand border border-brand/25"
                      >
                        <CheckCircle2 className="size-3" /> {svc}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Evidence-Backed Findings */}
              {findings.length > 0 && (
                <div className="space-y-2">
                  <span className="block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Evidence-Backed Findings ({findings.length})
                  </span>
                  {findings.map((finding) => {
                    const typeMeta = TYPE_LABELS[finding.opportunityType] ?? {
                      label: finding.opportunityType,
                      color: "bg-muted text-muted-foreground border-border",
                    };
                    const isExpanded = expandedEvidenceId === finding.id;
                    return (
                      <div
                        key={finding.id}
                        className="rounded-xl border border-border/60 bg-background/40 p-2.5 space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${typeMeta.color}`}
                          >
                            {typeMeta.label}
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-muted text-muted-foreground border border-border">
                            {finding.status === "observed" ? "Observed" : "Inferred"}
                          </span>
                        </div>
                        <p className="text-xs text-foreground leading-snug">{finding.claim}</p>
                        {finding.recommendedSolution && (
                          <p className="text-[11px] text-muted-foreground">
                            Solution: {finding.recommendedSolution}
                          </p>
                        )}
                        {finding.evidenceRefs.length > 0 && (
                          <div>
                            <button
                              type="button"
                              onClick={() => setExpandedEvidenceId(isExpanded ? null : finding.id)}
                              className="inline-flex items-center gap-1 text-[10px] font-semibold text-brand hover:underline"
                            >
                              <Eye className="size-3" />
                              {isExpanded ? "Hide evidence" : `Inspect evidence (${finding.evidenceRefs.length})`}
                            </button>
                            {isExpanded && (
                              <div className="mt-1.5 space-y-1 rounded-lg bg-muted/40 p-2 border border-border/50">
                                {finding.evidenceRefs.map((refId) => {
                                  const ev = evidenceById[refId];
                                  return (
                                    <div key={refId} className="text-[10px] text-muted-foreground">
                                      <span className="font-mono text-foreground">{refId}</span>
                                      {ev ? ` (${ev.source}, ${ev.reliability}): ${ev.summary}` : " (verified ref)"}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Critic Disagreements / Contradictions */}
              {contradictions.length > 0 && (
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-2.5 space-y-1">
                  <span className="block text-[10px] font-semibold uppercase tracking-wider text-amber-400">
                    Critic Disagreements ({contradictions.length})
                  </span>
                  {contradictions.map((c, idx) => (
                    <p key={idx} className="text-[11px] text-muted-foreground">
                      {c.description}
                    </p>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
