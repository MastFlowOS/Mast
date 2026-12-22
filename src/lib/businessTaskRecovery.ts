export const ADMISSION_BLOCKED_TASK_ERROR_PREFIX =
  "enrichment subprocess admission unavailable:";

export const QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX =
  "queue_publish_failed:";

export const SCORE_RECHECK_REQUESTED_MARKER =
  "rescore_requested_while_running";

export const AUDIT_SCHEDULE_RETRY_MARKER =
  "audit_schedule_retry_pending";

export const SKIPPED_NO_PROFILE_AUDIT_STATUS =
  "skipped_no_profile";

export const BUSINESS_TASK_RECOVERY_MIN_AGE_MS = 60_000;

export type BusinessTaskRecoveryCandidate = {
  kind: string;
  status: string;
  error: string | null;
  created_at: string;
  started_at?: string | null;
};

/**
 * Only retry durable tasks that were left queued by the known transient
 * PID-admission guard. Other task errors are deliberately excluded so this
 * recovery sweep cannot turn permanent failures into an endless retry loop.
 */
export function isRecoverableAdmissionBlockedTask(
  task: BusinessTaskRecoveryCandidate,
  nowMs = Date.now(),
): boolean {
  if (task.kind !== "enrich" && task.kind !== "score") return false;
  if (task.status !== "queued") return false;
  if (!task.error?.startsWith(ADMISSION_BLOCKED_TASK_ERROR_PREFIX)) return false;

  const createdAtMs = Date.parse(task.created_at);
  if (!Number.isFinite(createdAtMs)) return false;

  return nowMs - createdAtMs >= BUSINESS_TASK_RECOVERY_MIN_AGE_MS;
}

/**
 * F3: Identifies queued `enrich` or `score` tasks that were orphaned without a
 * live pg-boss wake-up — either because `boss.send()` failed transiently
 * (`QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX`) or because the process crashed
 * between durable row insert/reset (`error === null`) and queue publish.
 * Callers MUST also verify `!hasActiveJob(task.id, task.kind)` before dispatching.
 */
export function isRecoverableOrphanedQueuedTask(
  task: BusinessTaskRecoveryCandidate,
  nowMs = Date.now(),
  minAgeMs = BUSINESS_TASK_RECOVERY_MIN_AGE_MS,
): boolean {
  if (task.kind !== "enrich" && task.kind !== "score") return false;
  if (task.status !== "queued") return false;

  const isTransientPublishErr =
    typeof task.error === "string" && task.error.startsWith(QUEUE_PUBLISH_FAILED_TASK_ERROR_PREFIX);
  const isCleanQueued = task.error == null || task.error.trim() === "";
  if (!isTransientPublishErr && !isCleanQueued) return false;

  const refTs = Math.max(
    Date.parse(task.created_at) || 0,
    Date.parse(task.started_at ?? "") || 0,
  );
  if (!Number.isFinite(refTs) || refTs <= 0) return false;

  return nowMs - refTs >= minAgeMs;
}
