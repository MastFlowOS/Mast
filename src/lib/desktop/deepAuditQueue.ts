/**
 * src/lib/desktop/deepAuditQueue.ts
 *
 * Desktop-only Sequential Bulk Deep Audit Queue & Persistence Manager.
 *
 * Guarantees:
 *   1. Strictly sequential execution: maximum ONE active deep audit at any moment.
 *   2. Duplicate prevention: leads already `waiting` or `running` are not re-added.
 *   3. Crash / restart recovery: unfinished `running` items are NEVER marked
 *      `completed` — they reconcile to `interrupted` for safe manual retry.
 *   4. Single failure isolation: a single lead failure marks that item `failed`
 *      and advances the queue without blocking subsequent leads (unless local
 *      infrastructure itself is unavailable).
 *   5. Desktop-only: invokes `runLeadDeepAudit` (local Playwright) and
 *      `cancelDesktopDeepAudit` on cancellation — never dispatches bulk local
 *      audits to cloud workers.
 */

import { useEffect, useState } from "react";
import {
  DEEP_AUDIT_STAGES,
  type DeepAuditStageId,
  type DeepInvestigationOutcome,
  type DeepInvestigationResult,
} from "@/opportunityIntelligence/deepInvestigation";
import {
  cancelDesktopDeepAudit,
  getDesktopDeepAuditQueueState,
  isDesktopApp,
  setDesktopDeepAuditQueueState,
} from "./index";
import type { Lead } from "../api";

export type DeepAuditQueueItemStatus =
  | "waiting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface DeepAuditQueueLeadSnapshot {
  id: number;
  businessName: string;
  businessId?: string | null;
  website?: string | null;
  instagramHandle?: string | null;
  niche?: string | null;
  category?: string | null;
  location?: string | null;
  email?: string | null;
  phone?: string | null;
  rating?: number | null;
  reviewsCount?: number | null;
  isDisqualified?: boolean;
}

export interface DeepAuditQueueItem {
  leadId: number;
  businessName: string;
  website: string | null;
  instagramHandle: string | null;
  leadSnapshot: DeepAuditQueueLeadSnapshot;
  status: DeepAuditQueueItemStatus;
  stage: DeepAuditStageId | null;
  stageLabel: string | null;
  progressPct: number | null;
  outcome: DeepInvestigationOutcome | null;
  score: number | null;
  findingsCount: number | null;
  error: string | null;
  enqueuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
}

export interface DeepAuditQueueSnapshot {
  items: DeepAuditQueueItem[];
  isPaused: boolean;
  isProcessing: boolean;
  totalQueued: number;
  runningItem: DeepAuditQueueItem | null;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
  interruptedCount: number;
  waitingCount: number;
  currentStage: DeepAuditStageId | null;
  currentStageLabel: string | null;
  activeProgressPct: number | null;
  estimatedRemainingMs: number | null;
  activeExecutionCount: number;
}

export interface PersistedDeepAuditQueue {
  version: 1;
  isPaused: boolean;
  items: DeepAuditQueueItem[];
  savedAt: string;
}

const STORAGE_KEY = "mast_desktop_deep_audit_queue_v1";

function stageProgressFor(stage: DeepAuditStageId | null): number | null {
  if (!stage) return null;
  const idx = DEEP_AUDIT_STAGES.findIndex((s) => s.id === stage);
  if (idx === -1) return null;
  return Math.round(((idx + 1) / DEEP_AUDIT_STAGES.length) * 100);
}

function stageLabelFor(stage: DeepAuditStageId | null): string | null {
  if (!stage) return null;
  return DEEP_AUDIT_STAGES.find((s) => s.id === stage)?.label ?? stage;
}

function isFatalInfrastructureError(errMsg: string): boolean {
  const low = errMsg.toLowerCase();
  return (
    low.includes("executable not found") ||
    low.includes("requires the mast desktop application") ||
    low.includes("failed to start local deep audit worker") ||
    low.includes("failed to provision playwright")
  );
}

export function reconcilePersistedQueue(
  persisted: PersistedDeepAuditQueue | null | undefined,
): { items: DeepAuditQueueItem[]; isPaused: boolean } {
  if (!persisted || !Array.isArray(persisted.items)) {
    return { items: [], isPaused: false };
  }

  let hadInterrupted = false;
  const reconciled = persisted.items
    .filter((it) => it && typeof it.leadId === "number")
    .map((it): DeepAuditQueueItem => {
      if (it.status === "running") {
        hadInterrupted = true;
        return {
          ...it,
          status: "interrupted",
          stage: null,
          stageLabel: null,
          progressPct: null,
          error: "Interrupted when the desktop application closed. Ready to retry.",
        };
      }
      return it;
    });

  const hasPendingOrInterrupted = reconciled.some(
    (it) => it.status === "waiting" || it.status === "interrupted",
  );

  return {
    items: reconciled,
    isPaused: hadInterrupted ? true : Boolean(persisted.isPaused && hasPendingOrInterrupted),
  };
}

export type DeepAuditExecutor = (
  item: DeepAuditQueueItem,
  callbacks: {
    onStage: (stage: DeepAuditStageId, label: string) => void;
    signal: AbortSignal;
  },
) => Promise<{ deepAudit: DeepInvestigationResult }>;

export interface DeepAuditQueueStorage {
  load: () => Promise<PersistedDeepAuditQueue | null>;
  save: (state: PersistedDeepAuditQueue) => Promise<void>;
}

function createDefaultStorage(): DeepAuditQueueStorage {
  return {
    async load() {
      try {
        if (isDesktopApp()) {
          const desktopRaw = await getDesktopDeepAuditQueueState(STORAGE_KEY);
          if (desktopRaw) {
            return JSON.parse(desktopRaw) as PersistedDeepAuditQueue;
          }
        }
      } catch {
        // fallback to localStorage
      }
      try {
        if (typeof localStorage !== "undefined") {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (raw) return JSON.parse(raw) as PersistedDeepAuditQueue;
        }
      } catch {
        // ignore
      }
      return null;
    },
    async save(state: PersistedDeepAuditQueue) {
      const serialized = JSON.stringify(state);
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(STORAGE_KEY, serialized);
        }
      } catch {
        // ignore
      }
      if (isDesktopApp()) {
        await setDesktopDeepAuditQueueState(STORAGE_KEY, serialized);
      }
    },
  };
}

async function defaultExecutor(
  item: DeepAuditQueueItem,
  callbacks: {
    onStage: (stage: DeepAuditStageId, label: string) => void;
    signal: AbortSignal;
  },
): Promise<{ deepAudit: DeepInvestigationResult }> {
  const { runLeadDeepAudit } = await import("../api");
  return runLeadDeepAudit(item.leadId, {
    lead: item.leadSnapshot as Partial<Lead>,
    onStage: callbacks.onStage,
    signal: callbacks.signal,
  });
}

export class DesktopDeepAuditQueueManager {
  private items: DeepAuditQueueItem[] = [];
  private isPaused = false;
  private activeLeadId: number | null = null;
  private activeAbortController: AbortController | null = null;
  private activeCount = 0;
  private maxObservedConcurrent = 0;
  private pumping = false;
  private listeners = new Set<(snap: DeepAuditQueueSnapshot) => void>();
  private storage: DeepAuditQueueStorage;
  private executor: DeepAuditExecutor;
  private cancelHook: () => Promise<void>;
  private onAuditCompleted?: (leadId: number, result: DeepInvestigationResult) => void;
  private hydrated = false;

  constructor(options?: {
    storage?: DeepAuditQueueStorage;
    executor?: DeepAuditExecutor;
    cancelHook?: () => Promise<void>;
    onAuditCompleted?: (leadId: number, result: DeepInvestigationResult) => void;
  }) {
    this.storage = options?.storage ?? createDefaultStorage();
    this.executor = options?.executor ?? defaultExecutor;
    this.cancelHook = options?.cancelHook ?? cancelDesktopDeepAudit;
    this.onAuditCompleted = options?.onAuditCompleted;
  }

  public setOnAuditCompleted(cb?: (leadId: number, result: DeepInvestigationResult) => void): void {
    this.onAuditCompleted = cb;
  }

  public async hydrate(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    const loaded = await this.storage.load();
    const reconciled = reconcilePersistedQueue(loaded);
    if (reconciled.items.length > 0) {
      this.items = reconciled.items;
      this.isPaused = reconciled.isPaused;
      await this.persist();
      this.emit();
      if (!this.isPaused) {
        void this.pump();
      }
    }
  }

  public getMaxObservedConcurrent(): number {
    return this.maxObservedConcurrent;
  }

  public getSnapshot(): DeepAuditQueueSnapshot {
    const runningItem = this.items.find((i) => i.status === "running") ?? null;
    const completedItems = this.items.filter((i) => i.status === "completed");
    const failedCount = this.items.filter((i) => i.status === "failed").length;
    const cancelledCount = this.items.filter((i) => i.status === "cancelled").length;
    const interruptedCount = this.items.filter((i) => i.status === "interrupted").length;
    const waitingCount = this.items.filter((i) => i.status === "waiting").length;

    const durations = completedItems
      .map((i) => i.durationMs)
      .filter((d): d is number => typeof d === "number" && d > 0);
    const estimatedRemainingMs =
      durations.length >= 1 && waitingCount > 0
        ? Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * waitingCount)
        : null;

    return {
      items: [...this.items],
      isPaused: this.isPaused,
      isProcessing: this.activeCount > 0,
      totalQueued: this.items.length,
      runningItem,
      completedCount: completedItems.length,
      failedCount,
      cancelledCount,
      interruptedCount,
      waitingCount,
      currentStage: runningItem?.stage ?? null,
      currentStageLabel: runningItem?.stageLabel ?? null,
      activeProgressPct: runningItem?.progressPct ?? null,
      estimatedRemainingMs,
      activeExecutionCount: this.activeCount,
    };
  }

  public subscribe(listener: (snap: DeepAuditQueueSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const l of this.listeners) {
      l(snap);
    }
  }

  private async persist(): Promise<void> {
    try {
      await this.storage.save({
        version: 1,
        isPaused: this.isPaused,
        items: this.items,
        savedAt: new Date().toISOString(),
      });
    } catch {
      // non-fatal persistence failure
    }
  }

  public enqueue(leads: Array<Partial<Lead> & { id: number; businessName: string }>): {
    addedCount: number;
    skippedDuplicates: number;
  } {
    let addedCount = 0;
    let skippedDuplicates = 0;
    const nowIso = new Date().toISOString();

    for (const lead of leads) {
      const existingIdx = this.items.findIndex((i) => i.leadId === lead.id);
      if (existingIdx !== -1) {
        const st = this.items[existingIdx].status;
        if (st === "waiting" || st === "running") {
          skippedDuplicates += 1;
          continue;
        }
        // Replace terminal/failed/cancelled item cleanly at the back of the queue
        this.items.splice(existingIdx, 1);
      }

      this.items.push({
        leadId: lead.id,
        businessName: lead.businessName,
        website: lead.website ?? null,
        instagramHandle: lead.instagramHandle ?? null,
        leadSnapshot: {
          id: lead.id,
          businessName: lead.businessName,
          businessId: lead.businessId ?? null,
          website: lead.website ?? null,
          instagramHandle: lead.instagramHandle ?? null,
          niche: lead.niche ?? null,
          category: lead.category ?? null,
          location: lead.location ?? null,
          email: lead.email ?? null,
          phone: lead.phone ?? null,
          rating: lead.rating ?? null,
          reviewsCount: lead.reviewsCount ?? null,
          isDisqualified: Boolean(lead.isDisqualified),
        },
        status: "waiting",
        stage: null,
        stageLabel: null,
        progressPct: null,
        outcome: null,
        score: null,
        findingsCount: null,
        error: null,
        enqueuedAt: nowIso,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      });
      addedCount += 1;
    }

    if (addedCount > 0) {
      this.isPaused = false;
      void this.persist();
      this.emit();
      void this.pump();
    }

    return { addedCount, skippedDuplicates };
  }

  public pause(): void {
    this.isPaused = true;
    void this.persist();
    this.emit();
  }

  public resume(): void {
    this.isPaused = false;
    void this.persist();
    this.emit();
    void this.pump();
  }

  public async cancelCurrent(): Promise<void> {
    if (this.activeLeadId === null) return;
    const cancelledId = this.activeLeadId;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
    this.updateItem(cancelledId, {
      status: "cancelled",
      stage: null,
      stageLabel: null,
      progressPct: null,
      error: "Cancelled by user",
      completedAt: new Date().toISOString(),
    });
    try {
      await this.cancelHook();
    } catch {
      // ignore cancel hook errors
    }
    void this.persist();
    this.emit();
  }

  public removeItem(leadId: number): boolean {
    const item = this.items.find((i) => i.leadId === leadId);
    if (!item || item.status === "running") return false;
    this.items = this.items.filter((i) => i.leadId !== leadId);
    void this.persist();
    this.emit();
    return true;
  }

  public clearRemaining(): void {
    this.items = this.items.filter((i) => i.status !== "waiting");
    void this.persist();
    this.emit();
  }

  public clearFinished(): void {
    this.items = this.items.filter((i) => i.status === "waiting" || i.status === "running");
    void this.persist();
    this.emit();
  }

  public retryFailed(): number {
    let retried = 0;
    this.items = this.items.map((item) => {
      if (item.status === "failed" || item.status === "cancelled" || item.status === "interrupted") {
        retried += 1;
        return {
          ...item,
          status: "waiting",
          stage: null,
          stageLabel: null,
          progressPct: null,
          error: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        };
      }
      return item;
    });
    if (retried > 0) {
      this.isPaused = false;
      void this.persist();
      this.emit();
      void this.pump();
    }
    return retried;
  }

  private updateItem(leadId: number, patch: Partial<DeepAuditQueueItem>): void {
    this.items = this.items.map((it) => (it.leadId === leadId ? { ...it, ...patch } : it));
  }

  public async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;

    try {
      while (!this.isPaused) {
        if (this.activeCount > 0) break;
        const nextItem = this.items.find((i) => i.status === "waiting");
        if (!nextItem) break;

        const leadId = nextItem.leadId;
        const startedAtMs = Date.now();
        const controller = new AbortController();

        this.activeLeadId = leadId;
        this.activeAbortController = controller;
        this.activeCount += 1;
        if (this.activeCount > this.maxObservedConcurrent) {
          this.maxObservedConcurrent = this.activeCount;
        }

        this.updateItem(leadId, {
          status: "running",
          stage: "gathering_business_info",
          stageLabel: stageLabelFor("gathering_business_info"),
          progressPct: stageProgressFor("gathering_business_info"),
          startedAt: new Date(startedAtMs).toISOString(),
          error: null,
        });
        await this.persist();
        this.emit();

        try {
          const { deepAudit } = await this.executor(nextItem, {
            signal: controller.signal,
            onStage: (stage, label) => {
              if (this.activeLeadId !== leadId || controller.signal.aborted) return;
              this.updateItem(leadId, {
                stage,
                stageLabel: label || stageLabelFor(stage),
                progressPct: stageProgressFor(stage),
              });
              this.emit();
            },
          });

          if (controller.signal.aborted) {
            // Already marked cancelled in cancelCurrent()
          } else {
            const completedAt = new Date().toISOString();
            const durationMs = Math.max(1, Date.now() - startedAtMs);
            this.updateItem(leadId, {
              status: "completed",
              stage: "finalizing_report",
              stageLabel: stageLabelFor("finalizing_report"),
              progressPct: 100,
              outcome: deepAudit.outcome,
              score: deepAudit.score,
              findingsCount: deepAudit.findings.length,
              error: null,
              completedAt,
              durationMs,
            });
            this.onAuditCompleted?.(leadId, deepAudit);
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            const errMsg = err instanceof Error ? err.message : String(err);
            this.updateItem(leadId, {
              status: "failed",
              stage: null,
              stageLabel: null,
              progressPct: null,
              error: errMsg,
              completedAt: new Date().toISOString(),
              durationMs: Math.max(1, Date.now() - startedAtMs),
            });
            if (isFatalInfrastructureError(errMsg)) {
              this.isPaused = true;
            }
          }
        } finally {
          this.activeCount = Math.max(0, this.activeCount - 1);
          this.activeLeadId = null;
          this.activeAbortController = null;
          await this.persist();
          this.emit();
        }
      }
    } finally {
      this.pumping = false;
    }
  }
}

export const desktopDeepAuditQueue = new DesktopDeepAuditQueueManager();

export function useDesktopDeepAuditQueue(): {
  snapshot: DeepAuditQueueSnapshot;
  enqueue: (leads: Array<Partial<Lead> & { id: number; businessName: string }>) => {
    addedCount: number;
    skippedDuplicates: number;
  };
  pause: () => void;
  resume: () => void;
  cancelCurrent: () => Promise<void>;
  removeItem: (leadId: number) => boolean;
  clearRemaining: () => void;
  clearFinished: () => void;
  retryFailed: () => number;
} {
  const [snapshot, setSnapshot] = useState<DeepAuditQueueSnapshot>(() =>
    desktopDeepAuditQueue.getSnapshot(),
  );

  useEffect(() => {
    void desktopDeepAuditQueue.hydrate();
    return desktopDeepAuditQueue.subscribe(setSnapshot);
  }, []);

  return {
    snapshot,
    enqueue: (leads) => desktopDeepAuditQueue.enqueue(leads),
    pause: () => desktopDeepAuditQueue.pause(),
    resume: () => desktopDeepAuditQueue.resume(),
    cancelCurrent: () => desktopDeepAuditQueue.cancelCurrent(),
    removeItem: (leadId) => desktopDeepAuditQueue.removeItem(leadId),
    clearRemaining: () => desktopDeepAuditQueue.clearRemaining(),
    clearFinished: () => desktopDeepAuditQueue.clearFinished(),
    retryFailed: () => desktopDeepAuditQueue.retryFailed(),
  };
}
