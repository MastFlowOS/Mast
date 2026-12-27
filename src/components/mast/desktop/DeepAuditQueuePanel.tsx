import { Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  Monitor,
  Pause,
  Play,
  RotateCcw,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { DeepAuditQueueSnapshot } from "@/lib/desktop/deepAuditQueue";

interface DeepAuditQueuePanelProps {
  snapshot: DeepAuditQueueSnapshot;
  onPause: () => void;
  onResume: () => void;
  onCancelCurrent: () => void;
  onRemoveItem: (leadId: number) => void;
  onClearRemaining: () => void;
  onClearFinished: () => void;
  onRetryFailed: () => void;
}

function formatDurationMs(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return null;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `~${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `~${mins}m ${rem}s` : `~${mins}m`;
}

export function DeepAuditQueuePanel({
  snapshot,
  onPause,
  onResume,
  onCancelCurrent,
  onRemoveItem,
  onClearRemaining,
  onClearFinished,
  onRetryFailed,
}: DeepAuditQueuePanelProps) {
  if (snapshot.totalQueued === 0) return null;

  const retryableCount =
    snapshot.failedCount + snapshot.cancelledCount + snapshot.interruptedCount;
  const finishedCount = snapshot.completedCount + retryableCount;
  const eta = formatDurationMs(snapshot.estimatedRemainingMs);

  return (
    <div
      data-testid="desktop-deep-audit-queue"
      className="mx-6 mb-3 rounded-2xl border border-brand/30 bg-card/80 p-4 space-y-3 shadow-sm md:mx-8"
    >
      {/* Top Status & Controls Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-lg border border-brand/30 bg-brand/10 px-2.5 py-1 text-xs font-semibold text-brand">
            <Monitor className="size-3.5" />
            Desktop Deep Audit Queue
          </span>
          <span className="rounded-md border border-border bg-background/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            Sequential · 1 active max
          </span>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              <strong className="text-foreground">{snapshot.totalQueued}</strong> queued
            </span>
            <span>·</span>
            <span>
              <strong className="text-emerald-300">{snapshot.completedCount}</strong> done
            </span>
            <span>·</span>
            <span>
              <strong className="text-foreground">{snapshot.waitingCount}</strong> waiting
            </span>
            {retryableCount > 0 && (
              <>
                <span>·</span>
                <span>
                  <strong className="text-rose-300">{retryableCount}</strong>{" "}
                  {snapshot.interruptedCount > 0 ? "failed/interrupted" : "failed"}
                </span>
              </>
            )}
            {eta && (
              <>
                <span>·</span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="size-3" /> {eta} left
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {snapshot.runningItem && (
            <button
              type="button"
              onClick={onCancelCurrent}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20"
            >
              <Square className="size-3 fill-current" /> Cancel Current
            </button>
          )}

          {snapshot.isPaused ? (
            (snapshot.waitingCount > 0 || snapshot.interruptedCount > 0) && (
              <button
                type="button"
                onClick={snapshot.interruptedCount > 0 ? onRetryFailed : onResume}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/15 px-2.5 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25"
              >
                <Play className="size-3" />{" "}
                {snapshot.interruptedCount > 0 ? "Resume & Retry Interrupted" : "Resume Queue"}
              </button>
            )
          ) : (
            (snapshot.runningItem || snapshot.waitingCount > 0) && (
              <button
                type="button"
                onClick={onPause}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-background/70 px-2.5 text-[11px] font-semibold text-foreground hover:bg-muted"
              >
                <Pause className="size-3" /> Pause Queue
              </button>
            )
          )}

          {retryableCount > 0 && (
            <button
              type="button"
              onClick={onRetryFailed}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 text-[11px] font-semibold text-amber-300 hover:bg-amber-500/20"
            >
              <RotateCcw className="size-3" /> Retry Failed ({retryableCount})
            </button>
          )}

          {snapshot.waitingCount > 0 && (
            <button
              type="button"
              onClick={onClearRemaining}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-background/70 px-2.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
            >
              <Trash2 className="size-3" /> Clear Waiting
            </button>
          )}

          {finishedCount > 0 && !snapshot.runningItem && snapshot.waitingCount === 0 && (
            <button
              type="button"
              onClick={onClearFinished}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-background/70 px-2.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
            >
              Dismiss
            </button>
          )}
        </div>
      </div>

      {/* Currently Running Item Highlight */}
      {snapshot.runningItem && (
        <div className="rounded-xl border border-brand/30 bg-brand/5 p-3 space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="size-3.5 animate-spin text-brand shrink-0" />
              <span className="font-semibold text-foreground truncate">
                Running: {snapshot.runningItem.businessName}
              </span>
            </div>
            <span className="text-[11px] text-brand font-medium shrink-0">
              {snapshot.currentStageLabel ?? "Starting…"}
              {snapshot.activeProgressPct != null ? ` (${snapshot.activeProgressPct}%)` : ""}
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-border overflow-hidden">
            <div
              className="h-full bg-brand transition-all duration-300"
              style={{ width: `${snapshot.activeProgressPct ?? 14}%` }}
            />
          </div>
        </div>
      )}

      {/* Sequential Queue List */}
      <div className="max-h-48 overflow-y-auto divide-y divide-border/40 rounded-xl border border-border/60 bg-background/40">
        {snapshot.items.map((item, idx) => {
          const statusBadge = (() => {
            switch (item.status) {
              case "running":
                return (
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-brand">
                    <Loader2 className="size-3 animate-spin" /> Running
                  </span>
                );
              case "waiting":
                return (
                  <span className="text-[11px] font-medium text-muted-foreground">
                    Waiting
                  </span>
                );
              case "completed":
                return (
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-300">
                    <CheckCircle2 className="size-3" />
                    {item.score != null ? `${item.score}/100` : item.outcome?.replace(/_/g, " ") ?? "Done"}
                  </span>
                );
              case "interrupted":
                return (
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-300">
                    <AlertTriangle className="size-3" /> Interrupted
                  </span>
                );
              case "cancelled":
                return (
                  <span className="text-[11px] font-medium text-muted-foreground">
                    Cancelled
                  </span>
                );
              case "failed":
                return (
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-300">
                    <AlertTriangle className="size-3" /> Failed
                  </span>
                );
            }
          })();

          return (
            <div
              key={item.leadId}
              className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[10px] font-mono text-muted-foreground w-5 shrink-0">
                  #{idx + 1}
                </span>
                <span className="font-medium text-foreground truncate">
                  {item.businessName}
                </span>
                {item.error && (
                  <span
                    className="hidden sm:inline truncate text-[10px] text-rose-300/90 max-w-[260px]"
                    title={item.error}
                  >
                    — {item.error}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {statusBadge}
                {item.status === "completed" && (
                  <Link
                    to="/dashboard/leads/$leadId"
                    params={{ leadId: String(item.leadId) }}
                    className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-brand hover:underline"
                  >
                    View <ExternalLink className="size-2.5" />
                  </Link>
                )}
                {item.status !== "running" && (
                  <button
                    type="button"
                    aria-label={`Remove ${item.businessName} from queue`}
                    onClick={() => onRemoveItem(item.leadId)}
                    className="p-0.5 rounded text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
