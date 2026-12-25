import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { env } from "../config/env.js";
import { getBoss, QUEUES } from "../lib/queue.js";
import { getBrowserSlotPool } from "../lib/workerCapacity.js";
import {
  getActiveDiscoveryTaskCount,
  isWorkerShuttingDown,
  trySharedPidAdmission,
} from "../lib/resourceCapacity.js";
import { runEngineVerify } from "../scraperBridge/pythonBridge.js";
import { computeAndStoreOpportunityScores } from "../scoring/storeOpportunityScores.js";
import { computeAndStoreBusinessHealth } from "../scoring/storeBusinessHealth.js";
import {
  applyFullVerificationSuccess,
  applyVerificationFailure,
  shouldArchive,
  VERIFICATION_INTERVAL_MS,
  FAILED_VERIFICATION_RECHECK_MS,
} from "../scoring/confidenceModel.js";
import { isValidEmail, isValidPhoneForCountry } from "../lib/leadValidation.js";
import {
  isChannelEvidenceAcceptable,
  verifyEmailForBusiness,
  verifyInstagramForBusiness,
} from "../lib/contactVerification.js";
import type { Json } from "../types/database.types.js";

export type VerificationJobPayload = {
  batchSize: number;
  deferralAttempt?: number;
};

export interface VerificationRunSummary {
  succeeded: number;
  failed: number;
  archived: number;
  deferred: boolean;
  deferReason?: string;
  remaining: number;
}

export const VERIFICATION_MAX_DEFERRAL_ATTEMPTS = 6;
export const VERIFICATION_DEFER_DELAY_SECONDS = 120;
export const VERIFICATION_STARVATION_BURST_LIMIT = 5;

export const verificationJobDeps = {
  db: supabaseAdmin as any,
  runEngineVerify,
  computeAndStoreOpportunityScores,
  computeAndStoreBusinessHealth,
  getBoss,
  getBrowserSlotPool,
  getActiveDiscoveryTaskCount,
  isWorkerShuttingDown,
  trySharedPidAdmission,
  pidsPerVerifyWorker: () => env.PIDS_PER_AREA_WORKER,
  maxDeferralAttempts: VERIFICATION_MAX_DEFERRAL_ATTEMPTS,
  deferDelaySeconds: VERIFICATION_DEFER_DELAY_SECONDS,
  starvationBurstLimit: VERIFICATION_STARVATION_BURST_LIMIT,
};

type DueBusiness = {
  id: string;
  name?: string | null;
  country_code?: string | null;
  email?: string | null;
  phone?: string | null;
  website: string | null;
  instagram: string | null;
  confidence: number;
};

/**
 * PHASE 7. Re-checks businesses whose verification window has lapsed by
 * calling the engine's verify_business (a direct website/Instagram
 * re-check, no Maps search — see scraper-bridge/README.md), then applies
 * the gradual confidence model:
 *
 *  - Both checked channels resolve fine (or there was nothing to check) ->
 *    confidence increases, verification_due_at pushed out a full interval.
 *  - Any checked channel no longer resolves -> confidence decreases. If
 *    that drops confidence to/below the archive threshold, the business is
 *    ARCHIVED (never deleted — pool_lookup excludes it, nothing else does).
 *    Otherwise it's rescheduled sooner for closer monitoring.
 *
 * Businesses naturally rediscovered during normal searches
 * (deliverLead.ts's `upsertBusinessFromEngineLead`) already got this exact
 * treatment as a lightweight success and pushed their own
 * `verification_due_at` out — so by construction, this job only ever picks
 * up businesses that have NOT been organically observed within the
 * window, which is the whole point of running it at all.
 *
 * Each business is isolated in its own try/catch — one bad crawl (or a
 * subprocess crash) must not abort the rest of the batch.
 */
async function scheduleDeferredVerification(
  remainingBatch: number,
  nextDeferralAttempt: number,
  reason: string,
  deps: typeof verificationJobDeps,
): Promise<void> {
  if (remainingBatch <= 0) return;
  try {
    const boss = await deps.getBoss();
    await boss.send(
      QUEUES.poolVerify,
      { batchSize: remainingBatch, deferralAttempt: nextDeferralAttempt } satisfies VerificationJobPayload,
      {
        startAfter: deps.deferDelaySeconds,
        singletonKey: "pool-verify-deferred",
        singletonSeconds: deps.deferDelaySeconds,
      },
    );
    console.info(
      `[verificationJob] deferred remaining=${remainingBatch} attempt=${nextDeferralAttempt} ` +
        `delay_s=${deps.deferDelaySeconds} reason=${reason}`,
    );
  } catch (err) {
    console.warn("[verificationJob] failed to reschedule deferred batch (will retry on next cron):", err);
  }
}

export async function handleVerificationJob(
  payload: VerificationJobPayload,
  customDeps?: Partial<typeof verificationJobDeps>,
): Promise<VerificationRunSummary> {
  const deps = { ...verificationJobDeps, ...customDeps };
  const deferralAttempt = Math.max(0, Math.floor(payload.deferralAttempt ?? 0));

  if (deps.isWorkerShuttingDown()) {
    console.info("[verificationJob] worker shutting down — deferring batch before querying");
    return { succeeded: 0, failed: 0, archived: 0, deferred: true, deferReason: "worker_shutting_down", remaining: payload.batchSize };
  }

  // Defer immediately before touching Chromium when live customer discovery is active
  // unless anti-starvation threshold has been reached.
  const activeAtStart = deps.getActiveDiscoveryTaskCount();
  const inStarvationRelief = deferralAttempt >= deps.maxDeferralAttempts;
  if (activeAtStart > 0 && !inStarvationRelief) {
    await scheduleDeferredVerification(payload.batchSize, deferralAttempt + 1, `active_discovery=${activeAtStart}`, deps);
    return {
      succeeded: 0,
      failed: 0,
      archived: 0,
      deferred: true,
      deferReason: "active_discovery",
      remaining: payload.batchSize,
    };
  }

  const { data: due, error } = await deps.db
    .from("businesses")
    .select("id, name, country_code, email, phone, website, instagram, confidence")
    .lte("verification_due_at", new Date().toISOString())
    .eq("is_disqualified", false)
    .is("archived_at", null)
    .order("verification_due_at", { ascending: true })
    .limit(payload.batchSize);
  if (error) throw error;

  const businesses = (due ?? []) as DueBusiness[];
  console.log(
    `[verificationJob] ${businesses.length} businesses due for re-verification ` +
      `(deferralAttempt=${deferralAttempt} starvationRelief=${inStarvationRelief})`,
  );

  let succeeded = 0;
  let failed = 0;
  let archived = 0;
  let processed = 0;

  for (let idx = 0; idx < businesses.length; idx++) {
    const business = businesses[idx];
    const remaining = businesses.length - idx;

    if (deps.isWorkerShuttingDown()) {
      console.info(`[verificationJob] stopping mid-batch due to shutdown (processed=${processed}, remaining=${remaining})`);
      return { succeeded, failed, archived, deferred: true, deferReason: "worker_shutting_down", remaining };
    }

    const activeNow = deps.getActiveDiscoveryTaskCount();
    if (activeNow > 0 && !inStarvationRelief) {
      await scheduleDeferredVerification(remaining, deferralAttempt + 1, `active_discovery_mid_batch=${activeNow}`, deps);
      return { succeeded, failed, archived, deferred: true, deferReason: "active_discovery", remaining };
    }

    // In starvation-relief mode while discovery is active, process at most a small bounded
    // burst and re-defer the rest so verification makes progress without starving discovery.
    if (activeNow > 0 && inStarvationRelief && processed >= deps.starvationBurstLimit) {
      await scheduleDeferredVerification(remaining, 1, "starvation_burst_complete", deps);
      return { succeeded, failed, archived, deferred: true, deferReason: "starvation_burst_complete", remaining };
    }

    // Never bypass browser slot or shared PID limits — even in starvation relief.
    const releaseBrowserSlot = deps.getBrowserSlotPool().tryAcquire();
    if (!releaseBrowserSlot) {
      await scheduleDeferredVerification(remaining, deferralAttempt + 1, "browser_slot_unavailable", deps);
      return { succeeded, failed, archived, deferred: true, deferReason: "browser_slot_unavailable", remaining };
    }

    const pidAdmission = deps.trySharedPidAdmission(deps.pidsPerVerifyWorker(), "verification");
    if (!pidAdmission.granted) {
      releaseBrowserSlot();
      await scheduleDeferredVerification(remaining, deferralAttempt + 1, `pid_admission_denied:${pidAdmission.reason}`, deps);
      return { succeeded, failed, archived, deferred: true, deferReason: "pid_admission_denied", remaining };
    }

    try {
      const outcome = await verifyOne(business, deps);
      if (outcome === "success") succeeded += 1;
      else if (outcome === "failure") failed += 1;
      else if (outcome === "archived") archived += 1;
      processed += 1;
    } catch (err) {
      console.error(`[verificationJob] business=${business.id} verification threw, treating as failure:`, err);
      await applyFailureAndMaybeArchive(business, deps);
      failed += 1;
      processed += 1;
    } finally {
      pidAdmission.release();
      releaseBrowserSlot();
    }
  }

  console.log(`[verificationJob] done — succeeded=${succeeded} failed=${failed} archived=${archived}`);
  return { succeeded, failed, archived, deferred: false, remaining: 0 };
}

async function verifyOne(
  business: DueBusiness,
  deps: typeof verificationJobDeps = verificationJobDeps,
): Promise<"success" | "failure" | "archived" | "inconclusive"> {
  const result = await deps.runEngineVerify({
    website: business.website ?? undefined,
    instagram: business.instagram ?? undefined,
  });

  const checked: { channel: "website" | "instagram"; ok: boolean }[] = [];
  if (result.website_ok !== null) checked.push({ channel: "website", ok: result.website_ok });
  if (result.instagram_ok !== null) checked.push({ channel: "instagram", ok: result.instagram_ok });

  if (checked.length === 0) {
    // Nothing on file to check (no website AND no instagram) — can't
    // conclude anything either way. Still worth confirming we looked, so
    // don't leave it stuck at the same due date forever, but don't touch
    // confidence for something we didn't actually verify.
    await deps.db
      .from("businesses")
      .update({
        last_verified_at: new Date().toISOString(),
        verification_due_at: new Date(Date.now() + VERIFICATION_INTERVAL_MS).toISOString(),
        last_verification_kind: "full",
        updated_at: new Date().toISOString(),
      })
      .eq("id", business.id);
    return "inconclusive";
  }

  // C1 fix (audit root cause): this used to compute one whole-business
  // `allOk = checkedResults.every(ok => ok)` verdict across every channel
  // that was checked. If a business had a perfectly live, reachable
  // website but its Instagram handle had merely changed or gone private,
  // `allOk` was false, the business went down the FAILURE path, confidence
  // dropped, and — after enough cycles — it was silently ARCHIVED for
  // every user, forever, over an Instagram-only problem. A rebranded or
  // deleted IG handle is unrelated to whether the phone/email/website
  // still work.
  //
  // Fix: any channel that is still confirmed alive counts as a real,
  // positive verification result for the business as a whole. Archiving
  // (the failure path) is now reserved for the case the audit's "best
  // solution" describes as the minimum bar: every channel that was checked
  // has failed — i.e. there is no live channel left at all, not "one
  // channel among several."
  const anyChannelAlive = checked.some((c) => c.ok);

  if (anyChannelAlive) {
    const websiteAlive = checked.find((c) => c.channel === "website")?.ok ?? null;
    const instagramAlive = checked.find((c) => c.channel === "instagram")?.ok ?? null;

    const refreshedFields: Record<string, unknown> = {};
    // Only refresh fields belonging to a channel that's actually alive —
    // a dead Instagram channel should never get to overwrite/clear website
    // fields, and vice versa. Only overwrite with genuinely new, truthy
    // values — a temporary extraction miss on an otherwise-reachable site
    // shouldn't blank out previously-known good data.
    if (websiteAlive) {
      if (result.website_data.email && isValidEmail(result.website_data.email)) {
        const nextEv = verifyEmailForBusiness({
          email: result.website_data.email,
          businessName: business.name,
          website: business.website,
          source: "verification_job",
        });
        const existingEv = business.email
          ? verifyEmailForBusiness({
              email: business.email,
              businessName: business.name,
              website: business.website,
              source: "existing_record",
            })
          : null;
        if (
          isChannelEvidenceAcceptable(nextEv) &&
          (!existingEv || !isChannelEvidenceAcceptable(existingEv) || nextEv.confidence >= existingEv.confidence)
        ) {
          refreshedFields.email = result.website_data.email.trim().toLowerCase();
        }
      }
      // Preserve existing valid Google Maps branch phone; only fill missing/invalid stored phone.
      if (
        result.website_data.phone &&
        !isValidPhoneForCountry(business.phone, business.country_code) &&
        isValidPhoneForCountry(result.website_data.phone, business.country_code)
      ) {
        refreshedFields.phone = result.website_data.phone.trim();
      }
      if (result.website_data.instagram) {
        const nextIg = verifyInstagramForBusiness({
          instagram: result.website_data.instagram,
          businessName: business.name,
          website: business.website,
          source: "verification_job",
        });
        const existingIg = business.instagram
          ? verifyInstagramForBusiness({
              instagram: business.instagram,
              businessName: business.name,
              website: business.website,
              source: "existing_record",
            })
          : null;
        if (
          isChannelEvidenceAcceptable(nextIg) &&
          nextIg.normalizedValue &&
          (!existingIg || !isChannelEvidenceAcceptable(existingIg))
        ) {
          refreshedFields.instagram = nextIg.normalizedValue;
        }
      }
      if (result.website_data.facebook) refreshedFields.facebook = result.website_data.facebook;
      if (result.website_data.linkedin) refreshedFields.linkedin = result.website_data.linkedin;
      if (result.website_data.emails?.length) {
        const cleanEmails = result.website_data.emails.filter((e) =>
          isValidEmail(typeof e === "string" ? e : e?.email),
        );
        if (cleanEmails.length > 0) refreshedFields.emails = cleanEmails;
      }
      if (result.website_data.phones?.length) {
        const cleanPhones = result.website_data.phones.filter((p: string) =>
          isValidPhoneForCountry(p, business.country_code),
        );
        if (cleanPhones.length > 0) refreshedFields.phones = cleanPhones;
      }
      if (result.website_data.ssl_valid !== undefined) refreshedFields.ssl_valid = result.website_data.ssl_valid;
      if (result.website_data.load_time_ms != null) refreshedFields.load_time_ms = result.website_data.load_time_ms;
      if (result.website_data.seo) refreshedFields.seo = result.website_data.seo;
      if (result.website_data.blog) refreshedFields.blog = result.website_data.blog;
    }

    const { data: current } = await deps.db.from("businesses").select("signals").eq("id", business.id).single();
    const currentSignals = (current?.signals ?? {}) as Record<string, unknown>;
    const mergedSignals = {
      ...currentSignals,
      ...(websiteAlive && result.website_data.tech_stack ? { tech_stack: result.website_data.tech_stack } : {}),
      ...(websiteAlive && result.website_data.growth_signals && Object.keys(result.website_data.growth_signals).length > 0
        ? { growth_signals: result.website_data.growth_signals }
        : {}),
      ...(instagramAlive
        ? {
            ig_activity: result.instagram_data.private ? "PRIVATE" : "VERIFIED",
            ig_last_post_days: result.instagram_data.last_post_days ?? null,
            ig_legitimacy: result.instagram_data.legitimacy_score ?? 0,
          }
        : instagramAlive === false
          ? { ig_activity: "UNREACHABLE" } // record the dead channel without touching whole-record confidence
          : {}),
    };

    await deps.db
      .from("businesses")
      .update({
        ...refreshedFields,
        signals: mergedSignals as Json,
        confidence: applyFullVerificationSuccess(business.confidence),
        last_verified_at: new Date().toISOString(),
        verification_due_at: new Date(Date.now() + VERIFICATION_INTERVAL_MS).toISOString(),
        last_verification_kind: "full",
        updated_at: new Date().toISOString(),
      })
      .eq("id", business.id);

    const scoreResult = await deps.computeAndStoreOpportunityScores(business.id);
    await deps.computeAndStoreBusinessHealth(business.id, scoreResult);
    return "success";
  }

  // Every channel that was checked has failed — no live channel remains.
  // This IS a real archival candidate.
  const archivedNow = await applyFailureAndMaybeArchive(business, deps);
  return archivedNow ? "archived" : "failure";
}

/** Returns true if this failure pushed the business into being archived. */
async function applyFailureAndMaybeArchive(
  business: DueBusiness,
  deps: typeof verificationJobDeps = verificationJobDeps,
): Promise<boolean> {
  const nextConfidence = applyVerificationFailure(business.confidence);
  const archive = shouldArchive(nextConfidence);

  if (archive) {
    await deps.db
      .from("businesses")
      .update({
        confidence: nextConfidence,
        archived_at: new Date().toISOString(),
        archived_reason: "Repeated verification failures — confidence bottomed out. Not deleted; excluded from delivery.",
        last_verified_at: new Date().toISOString(),
        last_verification_kind: "full",
        updated_at: new Date().toISOString(),
      })
      .eq("id", business.id);
  } else {
    await deps.db
      .from("businesses")
      .update({
        confidence: nextConfidence,
        last_verified_at: new Date().toISOString(),
        // Closer monitoring than the standard interval — this business
        // just failed a check but isn't archived yet.
        verification_due_at: new Date(Date.now() + FAILED_VERIFICATION_RECHECK_MS).toISOString(),
        last_verification_kind: "full",
        updated_at: new Date().toISOString(),
      })
      .eq("id", business.id);
  }

  // Rescore regardless — a failed channel (e.g. website now unreachable)
  // is itself a signal change worth reflecting in the Opportunity Score.
  const scoreResult = await deps.computeAndStoreOpportunityScores(business.id);
  await deps.computeAndStoreBusinessHealth(business.id, scoreResult);

  return archive;
}
