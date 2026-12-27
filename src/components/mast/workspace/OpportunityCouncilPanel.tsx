import { useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  HelpCircle,
  Loader2,
  MessageSquareQuote,
  Monitor,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
} from "lucide-react";
import { toast } from "sonner";
import type { Lead } from "@/lib/api";
import {
  useLeadDeepAudit,
  useLeadOpportunityAudit,
  useRunLeadDeepAudit,
} from "@/hooks/use-mast-api";
import { resolveScoreDisplay } from "@/lib/trustPanel";
import { cancelDesktopDeepAudit, isDesktopApp } from "@/lib/desktop";
import {
  DEEP_AUDIT_STAGES,
  type DeepAuditStageId,
  type DeepInvestigationOutcome,
} from "@/opportunityIntelligence/deepInvestigation";

interface OpportunityCouncilPanelProps {
  lead: Lead;
}

const OUTCOME_BADGE: Record<
  DeepInvestigationOutcome,
  { label: string; badgeClass: string }
> = {
  opportunity_identified: {
    label: "Opportunity identified",
    badgeClass: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  },
  potential_opportunity: {
    label: "Potential opportunity",
    badgeClass: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  },
  no_opportunity: {
    label: "No opportunity identified",
    badgeClass: "bg-muted text-muted-foreground border-border",
  },
  insufficient_evidence: {
    label: "Insufficient evidence",
    badgeClass: "bg-amber-500/10 text-amber-300 border-amber-500/25",
  },
  failed: {
    label: "Investigation failed",
    badgeClass: "bg-rose-500/15 text-rose-300 border-rose-500/30",
  },
};

const CONFIDENCE_CLASS: Record<string, string> = {
  high: "bg-emerald-500/10 text-emerald-300 border-emerald-500/25",
  medium: "bg-sky-500/10 text-sky-300 border-sky-500/25",
  low: "bg-muted text-muted-foreground border-border",
};

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function OpportunityCouncilPanel({ lead }: OpportunityCouncilPanelProps) {
  const [open, setOpen] = useState(true);
  const [activeTab, setActiveTab] = useState<"talking_points" | "findings" | "sources">("talking_points");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [runningStage, setRunningStage] = useState<{
    id: DeepAuditStageId;
    label: string;
  } | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const inDesktop = isDesktopApp();
  const { data: councilData } = useLeadOpportunityAudit(lead.id, Boolean(lead.businessId));
  const { data: deepData, isLoading: deepLoading } = useLeadDeepAudit(lead.id, true);
  const runDeepAudit = useRunLeadDeepAudit(lead.id);

  const deepAudit = deepData?.deepAudit ?? null;
  const history = deepData?.history ?? [];

  // Discovery intelligence summary (strictly separate from deep audit)
  const discoveryScore = councilData?.audit
    ? councilData.audit.opportunity_score
    : lead.opportunityScore;
  const discoveryStatus = councilData?.audit?.status ?? lead.opportunityAuditStatus;
  const discoverySource = councilData?.audit ? "council_v1" : lead.opportunityScoreSource;
  const discoveryDisplay = resolveScoreDisplay(discoveryScore, {
    auditStatus: discoveryStatus,
    scoreSource: discoverySource,
  });

  const handleRunDeepAudit = async () => {
    if (runDeepAudit.isPending) return;
    setLocalError(null);
    setRunningStage({
      id: "gathering_business_info",
      label: DEEP_AUDIT_STAGES[0].label,
    });
    try {
      const res = await runDeepAudit.mutateAsync({
        lead,
        onStage: (id, label) => {
          setRunningStage({ id, label });
        },
      });
      const outcomeMeta = OUTCOME_BADGE[res.deepAudit.outcome];
      toast.success(`Deep audit finished: ${outcomeMeta.label}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Deep audit failed";
      setLocalError(msg);
      toast.error(msg);
    } finally {
      setRunningStage(null);
    }
  };

  const handleCancelDesktopAudit = async () => {
    try {
      await cancelDesktopDeepAudit();
      setRunningStage(null);
      setLocalError("Deep audit cancelled.");
      toast.info("Cancelled local deep audit.");
    } catch {
      // ignore
    }
  };

  const handleCopyStarter = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      toast.success("Conversation starter copied");
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      toast.error("Could not copy text");
    }
  };

  const currentStageIndex = runningStage
    ? DEEP_AUDIT_STAGES.findIndex((s) => s.id === runningStage.id)
    : -1;

  return (
    <div
      data-testid="deep-opportunity-panel"
      className="rounded-2xl border border-border/80 bg-card/40 p-4 space-y-3 shadow-xs"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-2 text-left text-xs font-semibold text-foreground hover:text-white transition-colors min-w-0"
        >
          <Sparkles className="size-3.5 text-brand shrink-0" />
          <span className="truncate">Opportunity Investigation</span>
          {open ? (
            <ChevronUp className="size-3.5 text-muted-foreground shrink-0" />
          ) : (
            <ChevronDown className="size-3.5 text-muted-foreground shrink-0" />
          )}
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          {runDeepAudit.isPending && inDesktop && (
            <button
              type="button"
              onClick={() => void handleCancelDesktopAudit()}
              title="Cancel local deep audit"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-semibold border border-rose-500/30 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 transition-colors"
            >
              <Square className="size-2.5 fill-current" />
              Cancel
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleRunDeepAudit()}
            disabled={runDeepAudit.isPending}
            data-testid="run-deep-audit-btn"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-semibold border border-brand/40 bg-brand/15 text-brand hover:bg-brand/25 transition-colors disabled:opacity-50"
          >
            {runDeepAudit.isPending ? (
              <Loader2 className="size-3 animate-spin" />
            ) : deepAudit ? (
              <RefreshCw className="size-3" />
            ) : (
              <Play className="size-3" />
            )}
            {runDeepAudit.isPending
              ? "Investigating…"
              : deepAudit
                ? "Re-run Deep Audit"
                : "Run Deep Audit"}
          </button>
        </div>
      </div>

      {open && (
        <div className="space-y-3 pt-1">
          {/* 1. Separate Discovery Intelligence vs Deep Audit Status Strip */}
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-xl border border-border/60 bg-background/40 px-2.5 py-2 space-y-0.5">
              <span className="block text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
                Discovery Signal
              </span>
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-medium text-foreground truncate">
                  {discoveryDisplay.level}
                </span>
                <span className="text-[11px] font-mono font-bold text-foreground shrink-0">
                  {discoveryDisplay.isScored && discoveryDisplay.score != null
                    ? `${discoveryDisplay.score}/100`
                    : "—"}
                </span>
              </div>
            </div>

            <div className="rounded-xl border border-border/60 bg-background/40 px-2.5 py-2 space-y-0.5">
              <span className="block text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
                Deep Audit
              </span>
              {deepAudit ? (
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11px] font-medium text-foreground truncate">
                    {OUTCOME_BADGE[deepAudit.outcome].label}
                  </span>
                  <span className="text-[11px] font-mono font-bold text-foreground shrink-0">
                    {deepAudit.score != null ? `${deepAudit.score}/100` : "—"}
                  </span>
                </div>
              ) : (
                <span className="text-[11px] text-muted-foreground">
                  {runDeepAudit.isPending ? "Running…" : "Not yet run"}
                </span>
              )}
            </div>
          </div>

          {/* 2. Real Active Stage Indicator while running */}
          {runDeepAudit.isPending && runningStage && (
            <div
              data-testid="deep-audit-progress"
              className="rounded-xl border border-brand/30 bg-brand/5 p-3 space-y-2"
            >
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-foreground flex items-center gap-1.5">
                  <Loader2 className="size-3.5 animate-spin text-brand" />
                  {runningStage.label}
                </span>
                {inDesktop && (
                  <span className="inline-flex items-center gap-1 text-[10px] text-emerald-300 font-medium">
                    <Monitor className="size-3" /> Local PC
                  </span>
                )}
              </div>
              <div className="space-y-1">
                {DEEP_AUDIT_STAGES.map((st, idx) => {
                  const done = currentStageIndex > idx;
                  const active = currentStageIndex === idx;
                  return (
                    <div
                      key={st.id}
                      className={`flex items-center gap-2 text-[10px] ${
                        active
                          ? "text-foreground font-semibold"
                          : done
                            ? "text-emerald-300"
                            : "text-muted-foreground/60"
                      }`}
                    >
                      <span
                        className={`size-1.5 rounded-full shrink-0 ${
                          active
                            ? "bg-brand animate-pulse"
                            : done
                              ? "bg-emerald-400"
                              : "bg-muted-foreground/30"
                        }`}
                      />
                      <span>{st.label}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* 3. Local Error Callout (no silent cloud fallback!) */}
          {localError && !runDeepAudit.isPending && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200 flex items-start gap-2">
              <AlertTriangle className="size-3.5 text-rose-400 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-semibold text-rose-300">Deep audit did not complete</p>
                <p className="text-rose-200/90 break-words">{localError}</p>
              </div>
            </div>
          )}

          {deepLoading ? (
            <p className="text-xs text-muted-foreground animate-pulse">
              Loading deep investigation…
            </p>
          ) : deepAudit ? (
            <>
              {/* Outcome Banner & Metadata */}
              <div className="rounded-xl border border-border/70 bg-background/50 p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold border ${
                      OUTCOME_BADGE[deepAudit.outcome].badgeClass
                    }`}
                  >
                    {deepAudit.outcome === "insufficient_evidence" ? (
                      <HelpCircle className="size-3" />
                    ) : deepAudit.outcome === "failed" ? (
                      <AlertTriangle className="size-3" />
                    ) : (
                      <ShieldCheck className="size-3" />
                    )}
                    {OUTCOME_BADGE[deepAudit.outcome].label}
                  </span>

                  <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                    <span className="px-1.5 py-0.5 rounded bg-muted border border-border uppercase font-semibold">
                      {deepAudit.executionTarget === "desktop" ? "Desktop Local" : "Cloud"}
                    </span>
                    <span className={`px-1.5 py-0.5 rounded border font-semibold ${CONFIDENCE_CLASS[deepAudit.confidence]}`}>
                      {deepAudit.confidence} conf
                    </span>
                  </div>
                </div>

                <p className="text-xs text-foreground/90 leading-relaxed">{deepAudit.summary}</p>

                <div className="flex flex-wrap items-center gap-3 text-[10px] text-muted-foreground pt-0.5">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="size-3" />
                    {formatDateTime(deepAudit.investigatedAt)}
                  </span>
                  <span>{deepAudit.websiteAudit.pagesInspected} page(s) inspected</span>
                  <span>{deepAudit.findings.length} finding(s)</span>
                </div>
              </div>

              {deepData?.staleForCurrentProfile && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-300">
                  Your freelancer services changed since this audit ran. Re-run to evaluate against your updated profile.
                </div>
              )}

              {/* Limitations / Unverified Scope */}
              {deepAudit.limitations.length > 0 && (
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-2.5 space-y-1">
                  <span className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                    <ShieldAlert className="size-3" /> Verification Limitations ({deepAudit.limitations.length})
                  </span>
                  {deepAudit.limitations.slice(0, 3).map((lim, i) => (
                    <p key={i} className="text-[11px] text-muted-foreground leading-snug">
                      • {lim}
                    </p>
                  ))}
                </div>
              )}

              {/* Recommended Services */}
              {deepAudit.recommendedServices.length > 0 && (
                <div className="space-y-1">
                  <span className="block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Services You Can Offer
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {deepAudit.recommendedServices.map((svc) => (
                      <span
                        key={svc}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium bg-brand/10 text-brand border border-brand/25"
                      >
                        <CheckCircle2 className="size-2.5" /> {svc}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Sub-tabs: Talking Points | Findings | Sources & History */}
              <div className="flex items-center gap-1 border-b border-border/60 pb-1.5">
                <button
                  type="button"
                  onClick={() => setActiveTab("talking_points")}
                  className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                    activeTab === "talking_points"
                      ? "bg-brand/15 text-brand"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Talking Points ({deepAudit.talkingPoints.length})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("findings")}
                  className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                    activeTab === "findings"
                      ? "bg-brand/15 text-brand"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Findings ({deepAudit.findings.length})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("sources")}
                  className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                    activeTab === "sources"
                      ? "bg-brand/15 text-brand"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Sources ({deepAudit.inspectedSources.length})
                </button>
              </div>

              {/* Tab 1: Conversation Intelligence */}
              {activeTab === "talking_points" && (
                <div className="space-y-2">
                  {deepAudit.talkingPoints.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground leading-relaxed">
                      {deepAudit.outcome === "insufficient_evidence"
                        ? "Not enough verified evidence was gathered to suggest credible talking points."
                        : "No verified opportunity talking points were needed for this business."}
                    </p>
                  ) : (
                    deepAudit.talkingPoints.map((tp) => (
                      <div
                        key={tp.id}
                        className="rounded-xl border border-border/60 bg-background/40 p-2.5 space-y-1.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-xs font-semibold text-foreground leading-snug">
                            {tp.topic}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-semibold border shrink-0 ${
                              CONFIDENCE_CLASS[tp.confidence]
                            }`}
                          >
                            {tp.confidence}
                          </span>
                        </div>
                        <p className="text-[11px] text-muted-foreground leading-snug">
                          <strong className="text-foreground/80">Observed:</strong> {tp.observed}
                        </p>
                        <p className="text-[11px] text-muted-foreground leading-snug">
                          <strong className="text-foreground/80">Why it matters:</strong> {tp.whyItMatters}
                        </p>
                        <div className="rounded-lg border border-brand/20 bg-brand/5 p-2 space-y-1">
                          <div className="flex items-center justify-between gap-1">
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-brand">
                              <MessageSquareQuote className="size-3" /> Conversation starter
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleCopyStarter(tp.id, tp.conversationStarter)}
                              className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                            >
                              {copiedId === tp.id ? (
                                <Check className="size-3 text-emerald-400" />
                              ) : (
                                <Copy className="size-3" />
                              )}
                              Copy
                            </button>
                          </div>
                          <p className="text-[11px] text-foreground italic leading-snug">
                            &ldquo;{tp.conversationStarter}&rdquo;
                          </p>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                          <span className="truncate">Offer: {tp.relevantService}</span>
                          {tp.sourceUrl && (
                            <a
                              href={tp.sourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-0.5 text-brand hover:underline shrink-0"
                            >
                              Source <ExternalLink className="size-2.5" />
                            </a>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* Tab 2: Evidence-Backed Findings */}
              {activeTab === "findings" && (
                <div className="space-y-2">
                  {deepAudit.findings.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">
                      No findings recorded for this investigation.
                    </p>
                  ) : (
                    deepAudit.findings.map((f) => (
                      <div
                        key={f.id}
                        className="rounded-xl border border-border/60 bg-background/40 p-2.5 space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold uppercase bg-muted text-muted-foreground border border-border">
                            {f.category.replace(/_/g, " ")}
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold border bg-background text-foreground border-border">
                            {f.status === "observed" ? "Observed" : "Inferred"}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-semibold border ${
                              CONFIDENCE_CLASS[f.confidence]
                            }`}
                          >
                            {f.confidence} conf
                          </span>
                        </div>
                        <p className="text-xs font-semibold text-foreground">{f.title}</p>
                        <p className="text-[11px] text-muted-foreground leading-snug">{f.observation}</p>
                        <p className="text-[10px] text-muted-foreground/90">
                          <Eye className="size-3 inline mr-1 text-brand" />
                          {f.evidence}
                        </p>
                        <p className="text-[10px] text-foreground/80">
                          <strong>Impact:</strong> {f.potentialImpact}
                        </p>
                        <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground pt-0.5">
                          <span>Service: {f.recommendedService}</span>
                          {f.sourceUrl && (
                            <a
                              href={f.sourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-0.5 text-brand hover:underline"
                            >
                              Source <ExternalLink className="size-2.5" />
                            </a>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* Tab 3: Inspected Sources & History */}
              {activeTab === "sources" && (
                <div className="space-y-2.5">
                  <div className="space-y-1">
                    <span className="block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Inspected Sources
                    </span>
                    {deepAudit.inspectedSources.map((src, idx) => (
                      <div
                        key={`${src.url}-${idx}`}
                        className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/40 px-2 py-1.5 text-[10px]"
                      >
                        <span className="truncate text-foreground/90" title={src.url}>
                          {src.url}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0">
                          {src.status}
                        </span>
                      </div>
                    ))}
                  </div>

                  <div className="rounded-lg border border-border/50 bg-background/40 p-2 text-[10px] text-muted-foreground space-y-0.5">
                    <p>
                      <strong className="text-foreground">Council Review:</strong> {deepAudit.councilReview.verdict} ·{" "}
                      {Math.round(deepAudit.councilReview.evidenceCoverage * 100)}% coverage
                    </p>
                    {deepAudit.websiteAudit.mobileViewport !== null && (
                      <p>
                        <strong className="text-foreground">Mobile Viewport:</strong>{" "}
                        {deepAudit.websiteAudit.mobileViewport ? "Present" : "Missing"}
                        {deepAudit.websiteAudit.mobileOverflowX !== null &&
                          ` · Overflow: ${deepAudit.websiteAudit.mobileOverflowX ? "Detected" : "None"}`}
                      </p>
                    )}
                  </div>

                  {history.length > 0 && (
                    <div className="space-y-1">
                      <span className="block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Audit History ({history.length})
                      </span>
                      {history.slice(0, 5).map((h) => (
                        <div
                          key={h.investigationId}
                          className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground border-b border-border/30 pb-1"
                        >
                          <span>{formatDateTime(h.investigatedAt)}</span>
                          <span className="truncate">{OUTCOME_BADGE[h.outcome]?.label ?? h.outcome}</span>
                          <span className="font-mono">{h.score != null ? `${h.score}/100` : "—"}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="rounded-xl border border-border/60 bg-background/40 p-3 text-center space-y-1.5">
              <p className="text-xs font-medium text-foreground">
                No deep investigation run yet
              </p>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                {inDesktop
                  ? "Run a local Deep Audit on your PC to inspect internal pages, mobile UX, public presence, and generate tailored conversation starters."
                  : "Run a Deep Audit to inspect website offerings, conversion journeys, and generate consultative talking points."}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
