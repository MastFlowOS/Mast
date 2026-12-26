/**
 * src/hooks/use-workspace-lead-sync.ts
 *
 * Phase 4.4 — Workspace-scoped Realtime & Visibility Synchronization.
 *
 * Guarantees:
 * - Preserves strict workspace isolation (`user_id=eq.${workspaceOwnerId}` plus
 *   defensive client-side `user_id` check on every incoming event).
 * - NEVER constructs or writes a partial/unhydrated `Lead` from raw Realtime
 *   `public.leads` payloads into React Query cache (which would strip
 *   authoritative `public.businesses` fields such as `contactProvenance`,
 *   `websiteReachable`, `addressStatus`, `isDisqualified`, `archivedAt`,
 *   `placeId`, `rating`, and `reviewsCount`).
 * - Instead triggers targeted invalidation of the affected hydrated lead,
 *   trust, opportunity audit, leads list, analytics, and pipeline queries so
 *   all open views (CRM, Pipeline, Dashboard, Analytics, Lead Details) stay
 *   consistent with the authoritative Phase 4.1 API.
 * - On tab visibility restoration (debounced), refreshes hydrated lead lists
 *   and workspace summaries so background `businesses` updates (e.g.,
 *   verificationJob archival/disqualification/reachability changes) propagate
 *   promptly without widening any database RLS grants.
 */

import { useEffect, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { getWorkspaceOwnerId } from "@/lib/api";
import { invalidateLeadScopedQueries, queryKeys } from "@/hooks/use-mast-api";

export interface WorkspaceRealtimeLeadPayload {
  eventType: "INSERT" | "UPDATE" | "DELETE" | string;
  new?: Record<string, unknown> | null;
  old?: Record<string, unknown> | null;
}

export interface RealtimeLeadSyncResult {
  applied: boolean;
  reason?: "workspace_mismatch" | "missing_lead_id" | "invalidated";
  leadId?: number;
}

const VISIBILITY_REFRESH_DEBOUNCE_MS = 5_000;

/**
 * Pure, testable handler for workspace `public.leads` realtime events.
 * Always invalidates hydrated resources rather than merging raw unhydrated
 * `leads` rows into React Query cache.
 */
export function handleWorkspaceRealtimeLeadEvent(
  queryClient: QueryClient,
  payload: WorkspaceRealtimeLeadPayload,
  expectedWorkspaceOwnerId: string,
): RealtimeLeadSyncResult {
  const row =
    payload.eventType === "DELETE"
      ? (payload.old ?? payload.new ?? null)
      : (payload.new ?? payload.old ?? null);

  if (!row || typeof row !== "object") {
    return { applied: false, reason: "missing_lead_id" };
  }

  // Strict workspace isolation guard: ignore any payload belonging to another workspace
  const rowUserId = typeof row.user_id === "string" ? row.user_id.trim() : "";
  if (rowUserId && expectedWorkspaceOwnerId && rowUserId !== expectedWorkspaceOwnerId) {
    return { applied: false, reason: "workspace_mismatch" };
  }

  const rawId = row.id;
  const leadId = typeof rawId === "number" ? rawId : Number(rawId);
  if (!Number.isInteger(leadId) || leadId <= 0) {
    // Even if a DELETE payload omits full row columns (REPLICA IDENTITY DEFAULT),
    // safely invalidate list/summary aggregates without touching unrelated keys.
    void queryClient.invalidateQueries({ queryKey: ["mast", "leads"] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.analytics });
    void queryClient.invalidateQueries({ queryKey: queryKeys.pipeline });
    void queryClient.invalidateQueries({ queryKey: queryKeys.activity });
    return { applied: true, reason: "invalidated" };
  }

  if (payload.eventType === "DELETE") {
    queryClient.removeQueries({ queryKey: queryKeys.lead(leadId) });
    queryClient.removeQueries({ queryKey: queryKeys.leadTrust(leadId) });
    void queryClient.invalidateQueries({ queryKey: ["mast", "leads"] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.analytics });
    void queryClient.invalidateQueries({ queryKey: queryKeys.pipeline });
    void queryClient.invalidateQueries({ queryKey: queryKeys.activity });
    return { applied: true, reason: "invalidated", leadId };
  }

  // INSERT or UPDATE: raw `leads` payload lacks authoritative `businesses` fields
  // (contactProvenance, websiteReachable, addressStatus, isDisqualified, archivedAt).
  // Invalidate targeted hydrated resources so open views refetch cleanly from /v1/leads.
  invalidateLeadScopedQueries(queryClient, leadId, {
    includeAudit: true,
    includeActivities: true,
    includeFollowups: true,
  });

  return { applied: true, reason: "invalidated", leadId };
}

/**
 * Mounts once in the authenticated dashboard shell to keep CRM, Pipeline,
 * Dashboard, Analytics, and open Lead Details views synchronized with both
 * realtime lead mutations and background business verification updates.
 */
export function useWorkspaceLeadSync(authUserId: string | null | undefined): void {
  const queryClient = useQueryClient();
  const lastVisibilityRefreshRef = useRef<number>(0);

  useEffect(() => {
    if (!authUserId) return;

    let cancelled = false;
    let channel: RealtimeChannel | null = null;

    const handleVisibilityChange = () => {
      if (typeof document === "undefined" || document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastVisibilityRefreshRef.current < VISIBILITY_REFRESH_DEBOUNCE_MS) return;
      lastVisibilityRefreshRef.current = now;
      // Refresh hydrated lists, active single-lead views, trust, and workspace aggregates
      void queryClient.invalidateQueries({ queryKey: ["mast", "leads"] });
      void queryClient.invalidateQueries({ queryKey: ["mast", "lead"] });
      void queryClient.invalidateQueries({ queryKey: ["mast", "intelligence", "trust"] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.analytics });
      void queryClient.invalidateQueries({ queryKey: queryKeys.pipeline });
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    void (async () => {
      if (!supabase) return;
      let workspaceOwnerId = authUserId;
      try {
        workspaceOwnerId = await getWorkspaceOwnerId();
      } catch {
        workspaceOwnerId = authUserId;
      }
      if (cancelled || !workspaceOwnerId) return;

      channel = supabase
        .channel(`workspace-leads-sync-${workspaceOwnerId}`)
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "leads",
            filter: `user_id=eq.${workspaceOwnerId}`,
          },
          (payload) => {
            if (cancelled) return;
            handleWorkspaceRealtimeLeadEvent(
              queryClient,
              {
                eventType: payload.eventType,
                new: (payload.new as Record<string, unknown> | null) ?? null,
                old: (payload.old as Record<string, unknown> | null) ?? null,
              },
              workspaceOwnerId,
            );
          },
        )
        .subscribe();
    })();

    return () => {
      cancelled = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (channel) {
        void supabase?.removeChannel(channel);
        channel = null;
      }
    };
  }, [authUserId, queryClient]);
}
