import type PgBoss from "pg-boss";
import type { Job, WorkOptions } from "pg-boss";

export interface IndependentWorkBossLike {
  work<T>(
    name: string,
    options: WorkOptions,
    handler: (jobs: Job<T>[]) => Promise<unknown>,
  ): Promise<string>;
}

/**
 * Registers `concurrency` independent pg-boss v10 workers (`batchSize: 1` each)
 * for `queueName`.
 *
 * Why this replaces `{ batchSize: N }`:
 * In pg-boss v10, a single worker with `{ batchSize: N }` fetches up to N jobs
 * in one batch and does NOT poll for any new work until ALL N jobs in that
 * batch resolve — causing severe head-of-line blocking whenever 1 slow city
 * (e.g. Phoenix taking 10+ minutes) stalls alongside fast cities (Chicago 17s,
 * Houston 28s).
 *
 * Registering N independent `batchSize: 1` workers lets each slot claim its
 * next highest-priority job immediately via PostgreSQL `FOR UPDATE SKIP LOCKED`
 * as soon as its current job finishes, while strictly bounding local
 * concurrency to `concurrency` and preserving retries, priority bands, and
 * `boss.stop({ graceful: true })` shutdown.
 */
export async function registerIndependentWorkers<T>(
  boss: Pick<PgBoss, "work"> | IndependentWorkBossLike,
  queueName: string,
  concurrency: number,
  handler: (job: Job<T>) => Promise<void>,
  options: Omit<WorkOptions, "batchSize"> = {},
): Promise<string[]> {
  const safeCount = Math.max(0, Math.floor(concurrency));
  if (safeCount === 0) return [];

  const effectiveOptions: WorkOptions = {
    ...options,
    batchSize: 1,
    // Keep high-concurrency background queues from over-polling a small
    // pg-boss connection pool (PG_BOSS_MAX_CONNECTIONS=4) when idle.
    ...(options.pollingIntervalSeconds === undefined && safeCount > 4
      ? { pollingIntervalSeconds: 4 }
      : {}),
  };

  const workerIds: string[] = [];
  for (let slot = 0; slot < safeCount; slot++) {
    const id = await boss.work<T>(
      queueName,
      effectiveOptions,
      async (jobs: Job<T>[]) => {
        const job = jobs?.[0];
        if (!job) return;
        await handler(job);
      },
    );
    workerIds.push(id);
  }
  return workerIds;
}
