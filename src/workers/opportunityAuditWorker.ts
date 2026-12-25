/**
 * src/workers/opportunityAuditWorker.ts
 *
 * Dedicated, physically isolated worker process for Opportunity Intelligence
 * (Council of Critics).
 *
 * Runs completely outside the discovery/browser worker process (`src/workers/index.ts`)
 * so opportunity audits NEVER compete with Google Maps discovery or Playwright
 * browsers for CPU, RAM, PIDs, or browser slots.
 *
 * Start with: `npm run start:audit-worker` (or `npm run dev:audit-worker`).
 */

import "dotenv/config";
import { env } from "../config/env.js";
import { getBoss, QUEUES } from "../lib/queue.js";
import {
  handleOpportunityAuditJob,
  type OpportunityAuditPayload,
} from "../jobs/opportunityAuditJob.js";

async function startOpportunityAuditWorker(): Promise<void> {
  if (!env.ENABLE_OPPORTUNITY_INTELLIGENCE) {
    console.info("[opportunity-audit-worker] ENABLE_OPPORTUNITY_INTELLIGENCE=false — exiting cleanly.");
    return;
  }

  // Independent smaller pg-boss pool for the standalone audit worker
  // (recommended: PG_BOSS_MAX_CONNECTIONS=2) so it never competes with the
  // main discovery worker's session pooler connections (default 4).
  const maxPoolConnections = Math.max(
    1,
    Number(process.env.PG_BOSS_MAX_CONNECTIONS || 2) || 2,
  );
  const boss = await getBoss({ maxConnections: maxPoolConnections });
  const concurrency = env.OPPORTUNITY_AUDIT_CONCURRENCY;

  await boss.work<OpportunityAuditPayload>(
    QUEUES.opportunityAudit,
    { batchSize: concurrency },
    async (jobs) => {
      await Promise.all(
        jobs.map(async (job) => {
          try {
            await handleOpportunityAuditJob(job.data);
          } catch (err) {
            console.error(`[opportunity-audit-worker] job ${job.id} failed:`, err);
            throw err; // Let pg-boss retry with backoff
          }
        }),
      );
    },
  );

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[opportunity-audit-worker] received ${signal}, stopping gracefully...`);
    const forceTimer = setTimeout(() => {
      console.error("[opportunity-audit-worker] graceful shutdown timed out — forcing exit");
      process.exit(1);
    }, 23_000);
    forceTimer.unref();
    try {
      await boss.stop({ graceful: true, timeout: 20_000 });
      console.info("[opportunity-audit-worker] pg-boss stopped cleanly — exiting");
    } catch (err) {
      console.warn("[opportunity-audit-worker] error during graceful shutdown:", err);
    }
    clearTimeout(forceTimer);
    process.exit(0);
  };

  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
  process.on("SIGINT", () => { void shutdown("SIGINT"); });

  console.info(
    `[opportunity-audit-worker] listening on queue=${QUEUES.opportunityAudit} ` +
      `concurrency=${concurrency} aiConcurrency=${env.OPPORTUNITY_AUDIT_AI_CONCURRENCY} ` +
      `useAi=${env.OPPORTUNITY_AUDIT_USE_AI} timeoutMs=${env.OPPORTUNITY_AUDIT_TIMEOUT_MS}`,
  );
}

startOpportunityAuditWorker().catch((err) => {
  console.error("[opportunity-audit-worker] fatal startup error:", err);
  process.exit(1);
});
