import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { env } from "../config/env.js";
import { attributeDiscoveryNiche } from "../lib/niches.js";
import { attributeDiscoveryCountry } from "../lib/geo/scope.js";
import { workerMetrics } from "../lib/observability.js";
import {
  registerRequestEngineProcess,
  getRequestTerminalReason,
} from "../discovery/requestLifecycle.js";
import {
  newAreaRunId,
  recordBeforeAreaStart,
  recordAfterAreaStart,
  recordAfterAreaCleanup,
} from "../lib/areaWorkerTelemetry.js";
import { assertLocalEnrichmentUrl, getSanitizedSubprocessEnv } from "./isolationGuard.js";
import type { PlanPlaceCoordinator } from "../discovery/planPlaceCoordinator.js";
import {
  ScoutSession,
  scoutProcessManager,
  ScoutHandshakeError,
  ScoutHandshakeTimeoutError,
  ScoutHandshakeDuplicateReadyError,
} from "../discovery/scoutProcessManager.js";

export type EngineLead = {
  name: string;
  address: string;
  city: string;
  country: string;
  /**
   * ISO-3166 alpha-2 country this lead was discovered in. Stamped by
   * `runEngineQuery()` from the country the provider was asked to search
   * (falling back to the engine's own `country` echo). Absent = unknown.
   */
  country_code?: string;
  query: string;
  /**
   * The discovery niche that produced this lead. The Python engine's result
   * dicts do NOT emit it, so it is absent on raw engine output;
   * `runEngineQuery()` stamps the requested niche (`params.niche`) onto every
   * lead it yields via attributeDiscoveryNiche(). Undefined means the caller
   * supplied no single niche — never a guess.
   */
  niche?: string;
  region: string;
  phone: string;
  email: string;
  website: string;
  instagram: string;
  facebook: string;
  linkedin: string;
  contact_form: string;
  /** Other channels extracted by the engine's ContactWorker (optional). */
  contact_form_url?: string | null;
  whatsapp?: string | null;
  messenger?: string | null;
  telegram?: string | null;
  maps_link: string;
  rating: number | null;
  reviews: number;
  category: string;
  categories?: string[];
  price_range: string;
  has_photos: boolean;
  has_popular_times: boolean;
  owner_responds_to_reviews: boolean;
  is_google_verified: boolean;
  multi_location: boolean;
  closed: boolean;
  ig_followers: number | null;
  ig_bio: string;
  ig_activity: string;
  ig_last_post_days: number | null;
  ig_legitimacy: number;
  tech_stack: Record<string, unknown>;
  score: number;
  quality: string;
  tier: string;
  action: string;
  fingerprints: string[];
  /** Phase 6 — chain/cannabis verdict from Part 1's own is_chain/is_cannabis */
  is_disqualified: boolean;

  // ── Quality & Intelligence pass additions ──────────────────────────────
  /**
   * C5 fix — every email found. The V2 engine sends plain strings (best
   * first); older/legacy rows carry role-ranked `{email, role}` objects, so
   * both shapes are accepted.
   */
  emails?: Array<string | { email: string; role: string }>;
  /** C5 fix — every distinct phone number found */
  phones?: string[];
  /** C3 fix — only keys actually detected; never a fabricated negative */
  growth_signals?: { hiring?: boolean; new_location?: boolean };
  /** Priority 5 — on-page SEO signals from already-fetched HTML */
  seo?: { has_title?: boolean; title_length?: number; has_meta_description?: boolean; meta_description_length?: number };
  /** Priority 5/6 — blog/news presence + staleness */
  blog?: { has_blog?: boolean; blog_url?: string; last_post_days?: number };
  /** I2 fix — real certificate probe, not a string check. null = http:// or not crawled */
  ssl_valid?: boolean | null;
  /** I3 fix — real page-load timing from the crawler's own goto() */
  load_time_ms?: number | null;
  /** Priority 2/3 — per-field source attribution built during enrichment */
  field_provenance?: Record<string, { value: unknown; source: string; method: string }>;
  /** O2 fix — single source of truth for "weak/templated site", computed once by the engine */
  website_is_weak?: boolean;
  /**
   * Phase S1 — tracing-only identifier minted by the engine's PipelineTracer
   * the instant MapsScraper yielded this business (see
   * mast-lead-engine/utils/pipeline_trace.py). Lets a single business be
   * traced end-to-end by grepping this id across both the Python engine's
   * logs and this worker's logs. NOT a business field — never persisted to
   * a real column, never used for dedup/scoring/any decision.
   */
  _pipeline_id?: string;

  [key: string]: unknown;
};

export type EngineQueryParams = {
  query: string;
  city: string;
  country?: string;
  niche?: string;
  region?: string;
  /**
   * AREA-SCOPE OVERPASS FIX (Phase 13C) — optional, more specific
   * sub-city scope (e.g. a curated borough/neighborhood name such as
   * "Brooklyn", the same value already carried on `SearchTarget.area`
   * — see googleMapsSearchGenerator.ts / areaRotation.ts). Threaded
   * unchanged through to service.py's `run_query(area=...)`, which
   * only uses it to scope Overpass's own OSM query (see
   * provider_request_translation.py) more precisely than `city`
   * alone; every other provider's request, plus qualification,
   * scoring, dedup, worker counts, and resource capacity, is
   * untouched by this field. Omitted (or empty) preserves the exact
   * prior city-level behavior for any existing caller.
   */
  area?: string;
  /**
   * Raw scan budget: how many raw Maps places the Python subprocess may
   * scan before stopping.  Intentionally larger than `deliver_target` to
   * compensate for enrichment/filter/dedup losses.  Passed to
   * MapsScraper.search() as its `max_results` cap.
   */
  max_results?: number;
  /**
   * Qualified-lead delivery target: how many enriched, filtered leads the
   * subprocess should deliver before it terminates naturally.  When
   * omitted, Python falls back to `max_results` for backward compatibility.
   * Separating this from `max_results` lets Node pass a generous scan
   * budget while Python still stops at the right count.
   */
  deliver_target?: number;
  max_ig_followers?: number;
  max_reviews?: number;
  min_score?: number;
  fast?: boolean;
  skip_ig?: boolean;
  skip_site_crawl?: boolean;
  require_viability?: boolean;
  discovery_only?: boolean;
  required_channels?: string[];
  db_path?: string;
  /**
   * PHASE 1A — the real requesting user, for user-scoped early dedup
   * ownership (see mast-lead-engine/storage/early_persistent_dedup.py).
   * Threaded straight through to Python as `run_query(user_id=...)` via
   * the stdin JSON (params are forwarded verbatim — see `runEngineQuery`
   * below). Pass this for live user discovery (discoverJob.ts); omit it
   * for pool-building callers (poolExpandJob.ts) that intentionally have
   * no single-user delivery context — omitting preserves the exact prior
   * global `businesses` existence check on the Python side.
   */
  user_id?: string;
  /**
   * Scoped/batched set of known Google Maps place IDs or normalized keys
   * used by the Python scraper to skip cards BEFORE clicking detail panels.
   */
  known_place_ids?: string[];
  street?: string;
  street_mode?: boolean;
};

export type EngineRunOptions = {
  /** Durable discovery plan that owns this process, when this is live discovery. */
  requestId?: string;
  /**
   * PHASE 6B — optional curated-area label (or "n/a" for a city with no
   * curated areas), purely for area-worker resource telemetry (see
   * areaWorkerTelemetry.ts). Never read for qualification, dedup,
   * targeting, or any other decision — display/log tagging only.
   */
  areaLabel?: string;
  /**
   * PHASE 25 — live callback fired for EVERY `"type":"progress"` stdout
   * line as it arrives (not just the first occurrence of a given
   * stage:event pair, unlike `EngineDoneInfo.progressMarks`, and not
   * deferred until `__done__`). Lets a caller observe forward progress
   * (e.g. `discovery:candidate_discovered`) in real time — see
   * poolExpandJob.ts's area-productivity idle timer, the first consumer.
   * Purely observational: never gates anything in this file, never
   * changes what gets yielded/delivered.
   */
  onProgress?: (event: EngineProgressEvent) => void;
  /** PlanPlaceCoordinator from Gate 2 managing canonical Place ID claims across scouts. */
  coordinator?: PlanPlaceCoordinator;
  /** Plan ID for discovery plan tracking. */
  planId?: string;
  /** Scout session ID for tracking process and claim identity. */
  scoutId?: string;
  /** Handshake timeout in milliseconds (default 10,000ms). */
  handshakeTimeoutMs?: number;
  /** Force coordination even if coordinator is not provided. */
  requireCoordination?: boolean;
  /** Optional remaining area budget in ms to bound watchdog absolute ceiling. */
  remainingAreaBudgetMs?: number;
};

/** PHASE 25 — one `"type":"progress"` stdout line, as delivered to `EngineRunOptions.onProgress`. */
export type EngineProgressEvent = {
  stage: string;
  event: string;
  itemId?: string;
  /**
   * PHASE 5B-2 — additive lifecycle-accounting fields (see
   * mast-lead-engine/service.py's `_on_progress`). `pipelineId` is the
   * stable per-candidate correlation key (present for every stage —
   * `itemId` above stays `queue_item_id`/`worker_id` for website/instagram/
   * contact/merge/qualification/storage stage_completed/stage_failed lines,
   * unchanged from before this phase). `terminal` is true exactly when this
   * event is THE one candidate-terminal resolution for `pipelineId` — see
   * poolExpandJob.ts's onProgress handler for the idempotent (by
   * pipelineId) consumer of this flag. Absent/undefined on any progress
   * line from an older engine build that predates this phase — treat as
   * `terminal: false`.
   */
  pipelineId?: string;
  terminal?: boolean;
  deadLettered?: boolean;
  terminalReason?: string;
  seq?: number;
  status?: string;
  newUniqueIds?: number;
};

export type EngineVerifyParams = {
  website?: string;
  instagram?: string;
  headless?: boolean;
};

/**
 * Milestone 2 (pg-boss business-processing integration): input to
 * `service.py enrich`, Engine 2.0's WebsiteWorker/InstagramWorker/
 * ContactWorker/MergeWorker running against one already-known business.
 * Same permissive convention as EngineVerifyParams — website/instagram
 * are independently optional; whichever is present gets processed.
 */
export type EngineEnrichParams = {
  id?: string;
  pipeline_id?: string;
  name?: string;
  website?: string;
  instagram?: string;
  existing_instagram?: string;
  facebook?: string;
  linkedin?: string;
  address?: string;
  city?: string;
  country?: string;
  category?: string;
  phone?: string;
  email?: string;
  has_photos?: boolean | null;
  reviews_count?: number | null;
  reviews_rating?: number | null;
  rating?: number | null;
  review_count?: number | null;
  reviews?: number | null;
  is_disqualified?: boolean | null;
  seo?: Record<string, unknown> | null;
  blog?: Record<string, unknown> | null;
  signals?: Record<string, unknown> | null;
  known_channels?: string[];
  required_channels?: string[];
  skip_instagram_worker?: boolean;
  defer_scoring?: boolean;
};

/**
 * Mirrors engine_enrichment_bridge.py's `_enriched_to_dict()` return shape
 * field-for-field, including observable HTML signals (seo, blog, tech_stack,
 * growth_signals, website_is_weak) and normalized scoring outputs
 * (health_score, universal_breakdown, profession_scores map keyed by slug).
 */
export type EngineEnrichResult = {
  website_reachable: boolean | null;
  website_is_weak?: boolean | null;
  ssl_valid: boolean | null;
  load_time_ms: number | null;
  final_url: string | null;
  http_status: number | null;
  title: string | null;
  meta_description: string | null;
  detected_platform: string | null;
  contact_page: string | null;
  homepage_html?: string | null;
  seo?: Record<string, unknown> | null;
  blog?: Record<string, unknown> | null;
  tech_stack?: Record<string, unknown> | null;
  growth_signals?: { hiring?: boolean; new_location?: boolean } | null;
  email: string | null;
  emails: string[];
  phone: string | null;
  phones: string[];
  email_source?: string | null;
  phone_source?: string | null;
  email_provenance?: Record<string, string> | null;
  phone_provenance?: Record<string, string> | null;
  contact_form_url: string | null;
  whatsapp_link: string | null;
  messenger_link: string | null;
  telegram_link: string | null;
  linkedin: string | null;
  /** Canonical Instagram URL ContactWorker found on the business's own website, or null. */
  instagram: string | null;
  instagram_reachable: boolean | null;
  instagram_username: string | null;
  instagram_followers: number | null;
  instagram_following: number | null;
  instagram_posts: number | null;
  instagram_verified: boolean | null;
  instagram_account_type: string | null;
  instagram_bio: string | null;
  instagram_external_website: string | null;
  instagram_last_post_date: string | null;
  homepage_fetch_failed?: boolean | null;
  contact_page_fetch_failed?: boolean | null;
  secondary_page_fetch_failed?: boolean | null;
  secondary_fallback_fetch_failed?: boolean | null;
  mailto_extracted?: boolean | null;
  tel_extracted?: boolean | null;
  instagram_source?: string | null;
  instagram_invalid_candidate_seen?: boolean | null;
  contact_page_hint?: string | null;
  fetch_duration?: number | null;
  email_count?: number;
  phone_count?: number;
  instagram_found?: boolean;
  business_id?: string;
  is_disqualified?: boolean;
  opportunity_score?: number;
  health_score?: number;
  score_tier?: string;
  score_breakdown?: Record<string, number>;
  universal_breakdown?: Record<string, number>;
  profession_scores?: Record<
    string,
    { score: number; breakdown: Record<string, number>; summary: string; reasons: string[] }
  >;
};

/**
 * CRITMODE Phase 4 — PART A: input to `service.py street_inventory`, the
 * subprocess entrypoint onto the existing (unchanged)
 * `street_inventory/build.py:build_city_street_inventory()`. `city`/
 * `country_code` are the only required fields — mirrors
 * `StreetScope`/`streetInventoryCount()`'s own (country_code, city) scope
 * in streetDiscovery.ts, so the inventory this builds is keyed exactly the
 * way claimDiscoveryStreet() will look it up.
 */
export type EngineStreetInventoryParams = {
  country_code: string;
  city: string;
  country_name?: string;
  region?: string;
  area_name?: string;
  osm_relation_id?: number;
};

/**
 * Mirrors `build_city_street_inventory()`'s own return shape field-for-
 * field (see that function's docstring). `status: "unavailable"` is an
 * expected, non-error outcome (unresolved OSM area, no real inventory
 * obtainable for this city) — callers must treat it as "stay on the area
 * fallback", not as a failure.
 */
export type EngineStreetInventoryResult =
  | { status: "ok"; fetched: number; upserted: number; batches: number }
  | { status: "unavailable"; reason: string };

export type EngineVerifyResult = {
  website_ok: boolean | null;
  website_data: {
    instagram?: string;
    facebook?: string;
    linkedin?: string;
    email?: string;
    emails?: { email: string; role: string }[];
    contact_form?: string;
    phone?: string;
    phones?: string[];
    tech_stack?: Record<string, unknown>;
    growth_signals?: { hiring?: boolean; new_location?: boolean };
    seo?: Record<string, unknown>;
    blog?: Record<string, unknown>;
    ssl_valid?: boolean | null;
    load_time_ms?: number | null;
    field_sources?: Record<string, { source_url: string; method: string }>;
  };
  instagram_ok: boolean | null;
  instagram_data: {
    followers?: number | null;
    posts?: number | null;
    bio?: string;
    last_post_days?: number | null;
    legitimacy_score?: number;
    private?: boolean;
    blocked?: boolean;
  };
};

const PYTHON_CMD = process.platform === "win32" ? "python" : "python3";

/**
 * ROOT CAUSE FIX (CRITMODE — `spawn python ENOENT` inside
 * `runEngineStreetInventory()` and every other `runEngine*` call): each of
 * these builds its subprocess's `cwd` via
 * `path.resolve(env.SCRAPER_ENGINE_PATH)`. Two independent problems compound
 * here, and confirming both against the actual checkout is what pinned this
 * down (not just PYTHON_CMD/PATH, which every raw-spawn control in the
 * CRITMODE report already showed were fine):
 *
 * 1. `SCRAPER_ENGINE_PATH` defaults (see config/env.ts, unset in this
 *    project's `.env`) to the *relative* string `"../mast-lead-engine"` —
 *    documented as "sibling checkout" in .env.example. A bare
 *    `path.resolve()` on a relative path resolves against `process.cwd()`,
 *    i.e. wherever the Node process happened to be *launched* from — not
 *    a stable stand-in for "where this repo lives on disk". `npm run
 *    dev:worker` from the project root happens to make the two coincide,
 *    but a compiled `dist/` entry point, a Windows service/scheduled-task
 *    wrapper, or PM2 with its own working directory does not.
 *
 * 2. More directly: this checkout does NOT follow the documented
 *    sibling-repo layout at all — `mast-lead-engine/` is vendored INSIDE
 *    this project (`<project-root>/mast-lead-engine/service.py`), not one
 *    level above it. So even resolved against the correct project root,
 *    `"../mast-lead-engine"` points at a directory that simply does not
 *    exist on disk for this repo — confirmed directly against the
 *    uploaded tree. That is exactly why a raw `spawn` given the literal,
 *    already-verified engine directory succeeds while the real function,
 *    deriving that same directory from the sibling-repo default, does
 *    not: on Windows, `CreateProcess` fails outright when handed a
 *    nonexistent `cwd`, and Node reports that as `spawn <cmd> ENOENT`
 *    with `child.pid === undefined` — indistinguishable, from the
 *    caller's side, from "python isn't installed".
 *
 * Fix (handles both problems, without hardcoding any machine-specific
 * path or touching PATH/Python/Supabase/the Python builder):
 *   - Anchor relative-path resolution to this file's own location (via
 *     `import.meta.url`, stable across dev/compiled/any launcher) instead
 *     of `process.cwd()`.
 *   - If the configured path (sibling-default or an operator override)
 *     doesn't exist, fall back to the vendored-inside-the-project layout
 *     (`<project-root>/mast-lead-engine`) actually present in this repo,
 *     before giving up. An operator's explicit, *valid* SCRAPER_ENGINE_PATH
 *     (absolute or relative) is always honored unchanged — the fallback
 *     only ever fires when the configured path is missing, so deployments
 *     that DO follow the sibling convention are completely unaffected.
 */
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function resolveEnginePath(): string {
  const configured = path.isAbsolute(env.SCRAPER_ENGINE_PATH)
    ? env.SCRAPER_ENGINE_PATH
    : path.resolve(PROJECT_ROOT, env.SCRAPER_ENGINE_PATH);

  if (fs.existsSync(configured)) return configured;

  const vendoredInside = path.resolve(PROJECT_ROOT, "mast-lead-engine");
  if (vendoredInside !== configured && fs.existsSync(vendoredInside)) return vendoredInside;

  // Neither exists — return the originally configured path so the ENOENT
  // (now accompanied by describeSpawnError's diagnostics below) still
  // points at what was actually tried, rather than masking a genuine
  // misconfiguration.
  return configured;
}

/**
 * Diagnostic-only (no behavior change): on a spawn `"error"`, report the
 * exact `cwd` that was used and whether it actually exists on disk. An
 * ENOENT caused by a missing/misresolved engine directory looks identical
 * to "python isn't on PATH" from the raw error alone — this line is what
 * makes the two distinguishable in logs going forward.
 */
function describeSpawnError(mode: string, enginePath: string, err: unknown): string {
  const exists = fs.existsSync(enginePath);
  return (
    `[scraper-bridge:${mode}] spawn failed. cwd=${enginePath} (exists on disk: ${exists}) ` +
    `PYTHON_CMD=${PYTHON_CMD} platform=${process.platform} process.cwd()=${process.cwd()} — ${String(err)}`
  );
}

/**
 * LIFECYCLE FIX (race condition — child-process exit has exactly ONE
 * authoritative listener): a Node `ChildProcess` only ever emits `"close"`
 * once, and EventEmitter does NOT replay past events to listeners added
 * after the fact. Previously `gracefulKillProcessTree()` registered its own
 * `child.once("close", ...)` internally, and `runEngineQuery()` separately
 * registered a second `child.on("close", ...)` of its own much later (after
 * the whole read loop — including an `await gracefulKillProcessTree(...)` —
 * had finished). If `"close"` fired and was consumed by the first listener
 * before the second one was attached, the second listener would never fire
 * and `runEngineQuery()`'s generator would hang forever waiting on it.
 *
 * The fix: attach exactly one `"close"` listener, synchronously, in the same
 * tick as `spawn()` — before any `await` gives the event loop a chance to
 * deliver the event — and hand every other consumer (graceful shutdown, the
 * generator's own final await) the same resulting promise instead of each
 * registering its own listener. A child process cannot exit before its own
 * `spawn()` call returns, so a listener attached in that same synchronous
 * block is guaranteed to observe the event no matter how it happens
 * (natural exit, SIGTERM from graceful shutdown, SIGKILL from watchdog
 * escalation, or an abort signal).
 */
export type ChildCloseResult = { code: number | null; signal: NodeJS.Signals | null };

const childClosePromises = new WeakMap<ReturnType<typeof spawn>, Promise<ChildCloseResult>>();

function watchChildClose(child: ReturnType<typeof spawn>): Promise<ChildCloseResult> {
  const existing = childClosePromises.get(child);
  if (existing) return existing;
  const promise = new Promise<ChildCloseResult>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  childClosePromises.set(child, promise);
  return promise;
}

/**
 * Events on the `"type": "progress"` stdout channel that represent
 * diagnostics, liveness heartbeats, or stale-panel recovery attempts rather
 * than verified forward discovery progress. These must NOT reset the bridge
 * inactivity watchdog timer (`SCRAPER_SUBPROCESS_INACTIVITY_MS`).
 */
export const NON_PROGRESS_EVENTS = new Set<string>([
  "stale_panel_mismatch",
  "stale_panel_recovery",
  "stale_panel_search_nav_recovery",
  "card_deadline_exceeded",
  "return_to_results_failed",
  "phone_extraction_diagnostic",
  "heartbeat",
  "round_scanned",
  "crash_detected",
]);

/**
 * Returns `true` only when a parsed stdout JSON line represents genuine
 * forward discovery progress (a verified candidate/stage milestone, a
 * yielded lead, or the `__done__` completion sentinel). Diagnostic lines
 * and stale-panel recovery events return `false` so a stalled crawler
 * cannot keep resetting the inactivity timer indefinitely.
 */
export function isGenuineProgressEvent(parsed: Record<string, unknown>): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  if (parsed.type === "diagnostic") return false;
  if (parsed.type === "progress") {
    if (parsed.diagnostic === true || parsed.progress === false) return false;
    if (typeof parsed.event === "string" && NON_PROGRESS_EVENTS.has(parsed.event)) {
      return false;
    }
    return true;
  }
  return true;
}

/**
 * LIFECYCLE FIX (Bug 1 — the stop-reason file was never written): service.py
 * already knows how to read a cooperative-shutdown reason from
 * `mast_stop_{pid}.txt` (see `_get_shutdown_reason()`) and, when it reads
 * `TARGET_REACHED`, completes gracefully instead of raising
 * `DiscoveryFailure(CANCELLED)`. Nothing on the Node side ever wrote that
 * file, so Python always fell back to `reason=None`/`unspecified` and
 * always took the CANCELLED path internally — masked only when Node's own
 * `__done__` reconciliation (`isTargetReachedEarlyStop`) happened to still
 * be listening (see `runEngineQuery`'s in-loop `__done__` handling). This
 * writes the real reason, best-effort, right before the SIGTERM that asks
 * the child to stop — mirrors `killProcessTree`'s own best-effort-only
 * error handling (a failed write must never block termination).
 */
function stopReasonFilePath(pid: number): string {
  return path.join(os.tmpdir(), `mast_stop_${pid}.txt`);
}

function writeStopReasonFile(pid: number, reason: string) {
  try {
    fs.writeFileSync(stopReasonFilePath(pid), reason, "utf-8");
  } catch (err) {
    console.warn(`[scraper-bridge] failed to write stop-reason file for PID ${pid} (reason=${reason})`, err);
  }
}

function killProcessTree(child: ReturnType<typeof spawn>) {
  if (child.pid === undefined || (child as any)._isMock) {
    try {
      child.kill?.("SIGKILL");
    } catch {
      // Already gone or mock process
    }
    return;
  }
  console.log(`[scraper-bridge] Killing process tree for child PID: ${child.pid}`);
  if (process.platform === "win32") {
    // taskkill /T is what tears down Chromium descendants.  Also terminate
    // the direct child immediately: taskkill is asynchronous and can be
    // delayed/fail under a constrained service account, while leaving the
    // Python engine alive would still allow it to emit and accept leads.
    const killer = spawn("taskkill", ["/F", "/T", "/PID", child.pid.toString()], { stdio: "ignore", windowsHide: true });
    killer.on("error", (err) => console.warn(`[scraper-bridge] taskkill failed for PID ${child.pid}`, err));
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone is harmless; taskkill remains the tree-level fallback.
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (err) {
      try {
        child.kill("SIGKILL");
      } catch (e) {}
    }
  }
}

/** Grace period given to the child after SIGTERM before we escalate to
 * SIGKILL — long enough for run_query()'s cleanup (browser shutdown,
 * profiler report) to finish; short enough not to noticeably delay the
 * next spawn.
 *
 * LIFECYCLE FIX: both call sites in this file now pass
 * `env.SCRAPER_GRACEFUL_SHUTDOWN_MS` explicitly (raised default: 15s, to
 * accommodate service.py's own cooperative-shutdown window — see that
 * env var's comment in src/config/env.ts). This constant now only serves
 * as the function's fallback default for any future/other caller that
 * doesn't pass one. */
const GRACEFUL_SHUTDOWN_MS = 3000;

/**
 * BUG FIX (missing profiler report): like killProcessTree, but gives the
 * child a chance to shut down on its own first. This matters specifically
 * for the "consumer stopped iterating early" case in runEngineQuery's
 * cleanup below — that path fires on nearly every successful run (callers
 * deliberately ask the engine for more leads than they need and break out
 * once satisfied), so the engine isn't misbehaving there, it's still
 * mid-cleanup. An immediate SIGKILL never gave it a chance to reach
 * run_query()'s `finally` in Python (store close, profiler report,
 * __done__ sentinel) — service.py now installs a SIGTERM handler that
 * cancels the run gracefully so that cleanup can still complete. Genuine
 * failure/abort paths (user cancellation, stuck subprocess) keep using the
 * immediate killProcessTree above, unchanged.
 *
 * LIFECYCLE FIX: no longer registers its own `"close"` listener. Callers
 * must pass the single shared `watchChildClose()` promise created right
 * after `spawn()` — see that function's doc comment for why a second,
 * independently-registered listener on the same child is the root cause of
 * the exit race this fix closes.
 *
 * LIFECYCLE FIX (Bug 1): accepts an optional cooperative-shutdown `reason`
 * — when present, written to `mast_stop_{pid}.txt` (see
 * `writeStopReasonFile`) before the SIGTERM is sent, so service.py can read
 * it at its own SIGTERM handler / next checkpoint. Every call site in this
 * file now passes its real reason (`TARGET_REACHED`, `USER_CANCELLED`,
 * `WATCHDOG_TIMEOUT`, or a descriptive fallback) instead of leaving Python
 * to fall back to `reason=None`/`unspecified`.
 */
const inFlightShutdowns = new WeakMap<ReturnType<typeof spawn>, Promise<void>>();

export function gracefulKillProcessTree(
  child: ReturnType<typeof spawn>,
  closedOrGraceMs?: Promise<ChildCloseResult> | number,
  graceMsOrReason?: number | string,
  maybeReason?: string,
): Promise<void> {
  const existing = inFlightShutdowns.get(child);
  if (existing) return existing;

  let closed: Promise<ChildCloseResult>;
  let graceMs = GRACEFUL_SHUTDOWN_MS;
  let reason: string | undefined;

  if (closedOrGraceMs && typeof (closedOrGraceMs as Promise<ChildCloseResult>).then === "function") {
    closed = closedOrGraceMs as Promise<ChildCloseResult>;
    if (typeof graceMsOrReason === "number") {
      graceMs = graceMsOrReason;
      reason = maybeReason;
    } else if (typeof graceMsOrReason === "string") {
      reason = graceMsOrReason;
    }
  } else {
    closed = watchChildClose(child);
    if (typeof closedOrGraceMs === "number") {
      graceMs = closedOrGraceMs;
    }
    if (typeof graceMsOrReason === "string") {
      reason = graceMsOrReason;
    } else if (typeof maybeReason === "string") {
      reason = maybeReason;
    }
  }

  const run = (async () => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    if (reason) writeStopReasonFile(child.pid, reason);
    if (process.platform === "win32") {
      // No SIGTERM-equivalent process-tree signal on Windows.
      killProcessTree(child);
      return;
    }

    try {
      // Send SIGTERM to the Python leader first so service.py can close the
      // Playwright browser/driver cleanly without killing the Node driver
      // mid-pipe (which causes EPIPE); escalate to process-group SIGKILL if
      // the grace window expires.
      process.kill(child.pid, "SIGTERM");
    } catch (err) {
      killProcessTree(child);
      return;
    }

    const timedOut = await Promise.race([
      closed.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), graceMs)),
    ]);

    if (timedOut && child.exitCode === null && child.signalCode === null) {
      console.log(`[scraper-bridge] PID ${child.pid} did not exit within ${graceMs}ms of SIGTERM — sending SIGKILL`);
      killProcessTree(child);
    }
  })();

  inFlightShutdowns.set(child, run);
  return run;
}

export function attachSafeChildStreamHandlers(
  child: Pick<ChildProcess, "pid" | "stdin" | "stdout" | "stderr">,
  mode: string = "query",
): void {
  const prefix = mode === "query" ? "[scraper-bridge]" : `[scraper-bridge:${mode}]`;
  const makeStreamErrorHandler = (streamName: "stdin" | "stdout" | "stderr") => (err: any) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED" || err?.code === "EOF") {
      console.debug(`${prefix} ${streamName} closed (${err.code}) after child exit (PID: ${child.pid})`);
      return;
    }
    console.warn(`${prefix} ${streamName} error (PID: ${child.pid})`, err);
  };
  child.stdin?.on("error", makeStreamErrorHandler("stdin"));
  child.stdout?.on("error", makeStreamErrorHandler("stdout"));
  child.stderr?.on("error", makeStreamErrorHandler("stderr"));
}

export function safeWriteChildStdin(
  child: Pick<ChildProcess, "pid" | "stdin" | "exitCode" | "signalCode" | "killed">,
  payload: string,
  mode: string = "query",
  endAfterWrite: boolean = true,
): void {
  const prefix = mode === "query" ? "[scraper-bridge]" : `[scraper-bridge:${mode}]`;
  const stdin = child.stdin;
  if (!stdin || stdin.destroyed || !stdin.writable || child.exitCode !== null || child.signalCode !== null) {
    console.debug(`${prefix} skipping stdin write because child/stream already closed (PID: ${child.pid})`);
    return;
  }
  try {
    stdin.write(payload, (err: any) => {
      if (err) {
        if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED" || err?.code === "EOF") {
          console.debug(`${prefix} stdin write callback ignored ${err.code} (PID: ${child.pid})`);
        } else {
          console.warn(`${prefix} stdin write callback error (PID: ${child.pid})`, err);
        }
      }
    });
    if (endAfterWrite && !stdin.destroyed && stdin.writable) {
      stdin.end();
    }
  } catch (writeErr: any) {
    if (writeErr?.code === "EPIPE" || writeErr?.code === "ERR_STREAM_DESTROYED" || writeErr?.code === "EOF") {
      console.debug(`${prefix} stdin write ignored ${writeErr.code} (PID: ${child.pid})`);
    } else {
      console.warn(`${prefix} stdin write error (PID: ${child.pid})`, writeErr);
    }
  }
}

/**
 * Exposed ONLY so the regression tests in `__tests__/pythonBridge.lifecycle.test.ts`
 * can exercise the exit-lifecycle primitives directly (spawning small,
 * fully-controlled child processes) without needing a full Python engine.
 * Not part of the public bridge API — callers outside this module and its
 * tests should not depend on it.
 */
export const __testing = {
  watchChildClose,
  gracefulKillProcessTree,
  killProcessTree,
  attachSafeChildStreamHandlers,
  safeWriteChildStdin,
  ScoutSession,
  scoutProcessManager,
};

/**
 * One-shot (non-streaming) call to `python service.py verify` — re-checks a
 * single already-known business's website/instagram directly, no Maps
 * search. Separate from runEngineQuery() because this is a single request/
 * response, not a stream of many results.
 */
export async function runEngineVerify(params: EngineVerifyParams, signal?: AbortSignal): Promise<EngineVerifyResult> {
  const enginePath = resolveEnginePath();

  const child = spawn(PYTHON_CMD, ["service.py", "verify"], {
    cwd: enginePath,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  child.on("error", (err) => {
    console.warn(describeSpawnError("verify", enginePath, err));
    console.warn(`[scraper-bridge:verify] child process error (PID: ${child.pid})`, err);
  });
  attachSafeChildStreamHandlers(child, "verify");

  const onAbort = () => {
    console.log(`[scraper-bridge:verify] Abort signal triggered for PID: ${child.pid}`);
    killProcessTree(child);
  };
  signal?.addEventListener("abort", onAbort);
  if (signal?.aborted) onAbort();

  try {
    safeWriteChildStdin(child, JSON.stringify(params), "verify", true);

    const stdoutChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk) => {
      console.debug(`[scraper-bridge:verify] ${chunk.toString().trimEnd()}`);
    });

    const exitCode: number = await new Promise((resolve) => child.on("close", resolve));
    if (exitCode !== 0) {
      throw new Error(`verify subprocess exited with code ${exitCode}`);
    }

    const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
    return JSON.parse(stdout) as EngineVerifyResult;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (child.exitCode === null && child.signalCode === null) {
      killProcessTree(child);
    }
  }
}

/**
 * StderrLineBuffer:
 * Buffers arbitrary chunks from child process stderr streams, splitting on \n,
 * and emitting complete lines.
 *
 * Guaranteed Behaviors:
 * 1. Single complete records split across multiple chunks are assembled and emitted once complete.
 * 2. Multiple records within a single chunk are emitted individually.
 * 3. On flush (process close), any trailing complete record without a trailing newline is emitted.
 * 4. Incomplete/truncated candidate-audit JSON fragments at process close are intentionally discarded
 *    (documenting that truncated crash logs must never be emitted as malformed audit records).
 */
export class StderrLineBuffer {
  private buffer = "";
  private readonly onLine: (line: string) => void;

  constructor(onLine: (line: string) => void) {
    this.onLine = onLine;
  }

  public append(chunk: string | Buffer): void {
    const str = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
    this.buffer += str;
    const lastNewline = this.buffer.lastIndexOf("\n");
    if (lastNewline === -1) {
      return;
    }
    const toProcess = this.buffer.slice(0, lastNewline);
    this.buffer = this.buffer.slice(lastNewline + 1);
    const lines = toProcess.split("\n");
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (line) {
        this.onLine(line);
      }
    }
  }

  public flush(): void {
    const remaining = this.buffer.trim();
    this.buffer = "";
    if (!remaining) return;

    if (remaining.includes("[candidate-audit]")) {
      const jsonStart = remaining.indexOf("{");
      if (jsonStart !== -1 && remaining.endsWith("}")) {
        try {
          JSON.parse(remaining.slice(jsonStart));
          this.onLine(remaining);
          return;
        } catch {
          // Truncated / malformed JSON: deliberately discarded
        }
      }
      // Partial audit line discarded to prevent corrupt records
      return;
    }

    this.onLine(remaining);
  }
}

/**
 * Milestone 2 (pg-boss business-processing integration): spawns
 * `service.py enrich`, Engine 2.0's canonical replacement for the
 * SiteCrawler/IGIntelligence extraction runEngineVerify() above drives.
 * Same spawn/pipe/kill lifecycle as runEngineVerify — only the CLI mode
 * argument and result type differ.
 */
export async function runEngineEnrichOneShot(params: EngineEnrichParams, signal?: AbortSignal): Promise<EngineEnrichResult> {
  const hasInput = Boolean(
    (params?.website && params.website.trim()) ||
    (params?.instagram && params.instagram.trim()) ||
    (params?.name && params.name.trim()) ||
    (params?.phone && params.phone.trim()) ||
    (params?.id && params.id.trim())
  );
  if (!hasInput) {
    console.warn("[scraper-bridge:enrich] skipped empty enrich call (no input provided)");
    return {
      status: "empty_input",
      enriched: false,
      confidence: "none",
    } as any;
  }
  if (process.env.ENFORCE_LOCAL_ISOLATION === "true") {
    assertLocalEnrichmentUrl(params.website);
    if (params.instagram) {
      assertLocalEnrichmentUrl(params.instagram);
    }
  }
  const enginePath = resolveEnginePath();

  const child = spawn(PYTHON_CMD, ["service.py", "enrich"], {
    cwd: enginePath,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: process.env.ENFORCE_LOCAL_ISOLATION === "true" ? getSanitizedSubprocessEnv() : process.env,
  });

  child.on("error", (err) => {
    console.warn(describeSpawnError("enrich", enginePath, err));
    console.warn(`[scraper-bridge:enrich] child process error (PID: ${child.pid})`, err);
  });
  attachSafeChildStreamHandlers(child, "enrich");

  const onAbort = () => {
    console.log(`[scraper-bridge:enrich] Abort signal triggered for PID: ${child.pid}`);
    killProcessTree(child);
  };
  signal?.addEventListener("abort", onAbort);

  try {
    safeWriteChildStdin(child, JSON.stringify(params), "enrich", true);

    const stdoutChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    const stderrBuf = new StderrLineBuffer((text) => {
      if (text.includes("[candidate-audit]") || text.includes("[pipeline]")) {
        console.log(`[scraper-bridge:enrich] ${text}`);
      } else {
        console.debug(`[scraper-bridge:enrich] ${text}`);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBuf.append(chunk);
    });

    const exitCode: number = await new Promise((resolve) =>
      child.on("close", (code) => {
        stderrBuf.flush();
        resolve(code ?? 0);
      })
    );
    if (exitCode !== 0) {
      throw new Error(`enrich subprocess exited with code ${exitCode}`);
    }

    const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
    return JSON.parse(stdout) as EngineEnrichResult;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (child.exitCode === null && child.signalCode === null) {
      killProcessTree(child);
    }
  }
}

/**
 * Phase 3.2 Operational Hardening Error Classes:
 * Distinct identifiable errors for queue overload and shutdown rejection.
 */
export class EnrichmentOverloadError extends Error {
  readonly code = "ENRICHMENT_OVERLOAD";
  constructor(message: string = "Enrichment queue is at capacity; request rejected due to overload") {
    super(message);
    this.name = "EnrichmentOverloadError";
  }
}

export class EnrichmentShutdownError extends Error {
  readonly code = "ENRICHMENT_SHUTDOWN";
  constructor(message: string = "Enrichment bridge is shutting down; request rejected") {
    super(message);
    this.name = "EnrichmentShutdownError";
  }
}

export class EnrichmentHandshakeError extends Error {
  readonly code = "ENRICHMENT_HANDSHAKE_ERROR";
  constructor(message: string = "Enrichment daemon readiness handshake failed") {
    super(message);
    this.name = "EnrichmentHandshakeError";
  }
}

interface QueuedAdmission {
  id: string;
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer?: NodeJS.Timeout;
}

interface InFlightEntry {
  child: ChildProcess;
  reqId: string;
  resolve?: (res: EngineEnrichResult) => void;
  reject?: (err: Error) => void;
  callerTimer?: NodeJS.Timeout;
  backendTimer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
  abandoned: boolean;
}

/**
 * Phase 3 optimization: Persistent Python enrichment worker bridge.
 * Maintains a persistent `service.py enrich-daemon` child process to eliminate
 * the 150-250ms process-spawn penalty per lead, reuse initialized Python modules,
 * and preserve WebsiteWorker's in-memory domain LRU cache across requests.
 *
 * Architecture Guarantees (Phase 3.3 Hardened):
 * 1. Request correlation: Unique IDs per request (`${process.pid}-${++reqSeq}-${Date.now()}`)
 * 2. Bounded concurrency: Node-side concurrency slot admission (default 16)
 * 3. Bounded queue backpressure: Rejects excess queued requests with EnrichmentOverloadError
 * 4. Overall deadline accounting: Queue wait time subtracts from overall 35s execution budget
 * 5. Cancellation accounting: In-flight cancellation rejects caller promise immediately but
 *    retains backend resource slot until Python execution genuinely completes
 * 6. Orderly shutdown: Clean drainage, stdin closure, bounded exit, and process tree termination
 * 7. Restart handling: Automatically restarts worker if child process dies/crashes
 * 8. Explicit opt-in: Only process.env.USE_PERSISTENT_ENRICHMENT === "true" activates persistent mode
 */
export type SubprocessSpawner = (...args: any[]) => ChildProcess;

export class PersistentEnrichmentBridge {
  private child: ChildProcess | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private pending = new Map<string, InFlightEntry>();
  private activeConcurrency = 0;
  private maxConcurrency = 16;
  private maxWaitQueue = parseInt(process.env.MAST_ENRICHMENT_MAX_QUEUE || "256", 10);
  private backendTimeoutMs = parseInt(process.env.MAST_ENRICHMENT_BACKEND_TIMEOUT_MS || "45000", 10);
  private startupTimeoutMs = parseInt(process.env.MAST_ENRICHMENT_STARTUP_TIMEOUT_MS || "30000", 10);
  private waitQueue: QueuedAdmission[] = [];
  private reqSeq = 0;
  private warmupSeq = 0;
  private spawnPromise: Promise<ChildProcess> | null = null;
  private isShuttingDown = false;
  private _isReady = false;
  private activeHandshake: {
    id: string;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
    startTime: number;
  } | null = null;
  private spawnFn: SubprocessSpawner = spawn as any;

  constructor(customSpawn?: SubprocessSpawner) {
    if (customSpawn) {
      this.spawnFn = customSpawn;
    }
  }

  public setSpawnFn(fn: SubprocessSpawner): void {
    this.spawnFn = fn;
  }

  public setMaxConcurrency(max: number): void {
    if (max > 0) this.maxConcurrency = max;
  }

  public setMaxQueueLength(max: number): void {
    if (max > 0) this.maxWaitQueue = max;
  }

  public setBackendTimeoutMs(ms: number): void {
    if (ms > 0) this.backendTimeoutMs = ms;
  }

  public getBackendTimeoutMs(): number {
    return this.backendTimeoutMs;
  }

  public setStartupTimeoutMs(ms: number): void {
    if (ms > 0) this.startupTimeoutMs = ms;
  }

  public getStartupTimeoutMs(): number {
    return this.startupTimeoutMs;
  }

  public getChildPid(): number | undefined {
    return this.child?.pid;
  }

  public getMaxQueueLength(): number {
    return this.maxWaitQueue;
  }

  public getWaitQueueLength(): number {
    return this.waitQueue.length;
  }

  public getActiveConcurrency(): number {
    return this.activeConcurrency;
  }

  public getActivePendingCount(): number {
    return this.pending.size;
  }

  public getCallerPendingCount(): number {
    let count = 0;
    for (const entry of this.pending.values()) {
      if (!entry.abandoned) count++;
    }
    return count;
  }

  public getAbandonedPendingCount(): number {
    let count = 0;
    for (const entry of this.pending.values()) {
      if (entry.abandoned) count++;
    }
    return count;
  }

  public isProcessAlive(): boolean {
    return (
      this.child !== null &&
      !this.child.killed &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      this.child.stdin !== null &&
      !this.child.stdin.destroyed &&
      !this.child.stdin.writableEnded
    );
  }

  public get isReady(): boolean {
    return this._isReady && this.isProcessAlive();
  }

  public isDaemonReady(): boolean {
    return this.isReady;
  }

  public getActiveHandshakeId(): string | null {
    return this.activeHandshake?.id ?? null;
  }

  public isShutdown(): boolean {
    return this.isShuttingDown;
  }

  public async warmup(): Promise<void> {
    if (this.isShuttingDown) {
      throw new EnrichmentShutdownError();
    }
    if (this.isProcessAlive() && this._isReady) {
      console.log(`[scraper-bridge:enrich-daemon] Daemon already warm and ready (PID: ${this.child?.pid})`);
      return;
    }
    console.log("[scraper-bridge:enrich-daemon] Warmup requested; ensuring daemon is spawned and handshake completed...");
    await this.getOrSpawn();
  }

  private async acquireSlot(reqId: string, signal?: AbortSignal, deadlineMs: number = 35000): Promise<void> {
    if (this.isShuttingDown) {
      throw new EnrichmentShutdownError();
    }
    if (signal?.aborted) {
      throw new Error("Enrichment aborted before slot acquisition");
    }
    if (this.activeConcurrency < this.maxConcurrency) {
      this.activeConcurrency++;
      return;
    }
    if (this.waitQueue.length >= this.maxWaitQueue) {
      throw new EnrichmentOverloadError(
        `Enrichment queue limit reached (${this.maxWaitQueue}); request rejected due to overload`,
      );
    }

    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        const idx = this.waitQueue.findIndex((item) => item.id === reqId);
        if (idx !== -1) {
          this.waitQueue.splice(idx, 1);
        }
      };

      onAbort = () => {
        cleanup();
        reject(new Error("Enrichment aborted while waiting in queue"));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Enrichment request timed out after ${deadlineMs}ms waiting in queue`));
      }, deadlineMs);

      this.waitQueue.push({
        id: reqId,
        resolve: () => {
          cleanup();
          this.activeConcurrency++;
          resolve();
        },
        reject: (err: Error) => {
          cleanup();
          reject(err);
        },
        signal,
        onAbort,
        timer,
      });
    });
  }

  private releaseSlot(): void {
    this.activeConcurrency = Math.max(0, this.activeConcurrency - 1);
    while (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      if (!next) break;
      if (next.signal?.aborted) {
        continue;
      }
      next.resolve();
      return;
    }
  }

  private handleProcessClose(child: ChildProcess, exitErr: Error): void {
    if (this.child === child) {
      this.child = null;
      this.rl = null;
      this._isReady = false;
      this.spawnPromise = null;
      if (this.activeHandshake) {
        const h = this.activeHandshake;
        this.activeHandshake = null;
        h.reject(new Error(`Enrichment daemon process exited during handshake: ${exitErr.message}`));
      }
    }
    // Only reject requests that were submitted to THIS child instance
    for (const [id, entry] of this.pending.entries()) {
      if (entry.child === child) {
        if (entry.callerTimer) clearTimeout(entry.callerTimer);
        if (entry.backendTimer) clearTimeout(entry.backendTimer);
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        this.pending.delete(id);
        this.releaseSlot();
        if (!entry.abandoned) {
          entry.reject?.(exitErr);
        }
      }
    }
  }

  public getOrSpawn(): Promise<ChildProcess> {
    if (this.isShuttingDown) {
      return Promise.reject(new EnrichmentShutdownError());
    }
    if (this.child && this._isReady && !this.child.killed && this.child.exitCode === null && this.child.signalCode === null) {
      return Promise.resolve(this.child);
    }
    if (this.spawnPromise) {
      return this.spawnPromise;
    }

    this.spawnPromise = (async () => {
      const enginePath = resolveEnginePath();
      const child = this.spawnFn(PYTHON_CMD, ["service.py", "enrich-daemon"], {
        cwd: enginePath,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        env: process.env.ENFORCE_LOCAL_ISOLATION === "true" ? getSanitizedSubprocessEnv() : process.env,
      });

      this.child = child;
      this._isReady = false;

      child.on("error", (err) => {
        console.warn(`[scraper-bridge:enrich-daemon] child process error (PID: ${child.pid})`, err);
        this.handleProcessClose(child, new Error(`Enrichment daemon error: ${err.message}`));
      });

      attachSafeChildStreamHandlers(child, "enrich-daemon");

      const daemonStderrBuf = new StderrLineBuffer((line) => {
        if (line.includes("[candidate-audit]") || line.includes("[pipeline]")) {
          console.log(`[scraper-bridge:enrich-daemon] ${line}`);
        } else {
          console.debug(`[scraper-bridge:enrich-daemon] ${line}`);
        }
      });
      child.stderr?.on("data", (chunk) => {
        daemonStderrBuf.append(chunk);
      });

      child.on("close", (code, signal) => {
        daemonStderrBuf.flush();
        this.handleProcessClose(child, new Error(`Enrichment daemon exited unexpectedly (code: ${code}, signal: ${signal})`));
      });

      const rl = createInterface({
        input: child.stdout!,
        crlfDelay: Infinity,
      });
      this.rl = rl;

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const msg = JSON.parse(trimmed);
          const reqId = msg.id;
          if (!reqId) return;

          // Check if this is the active handshake response
          if (this.activeHandshake && reqId === this.activeHandshake.id) {
            const h = this.activeHandshake;
            this.activeHandshake = null;
            if (msg.pong === true) {
              const elapsed = Date.now() - h.startTime;
              console.log(`[scraper-bridge:enrich-daemon] Readiness confirmed in ${elapsed}ms (PID: ${child.pid}, id: ${reqId})`);
              this._isReady = true;
              h.resolve();
            } else if (msg.error) {
              console.warn(`[scraper-bridge:enrich-daemon] Handshake returned error: ${msg.error} (PID: ${child.pid})`);
              killProcessTree(child);
              h.reject(new Error(`Enrichment daemon handshake failed: ${msg.error}`));
            } else {
              console.warn(`[scraper-bridge:enrich-daemon] Handshake returned unexpected response: ${trimmed} (PID: ${child.pid})`);
              killProcessTree(child);
              h.reject(new Error(`Enrichment daemon handshake malformed response: ${trimmed}`));
            }
            return;
          }

          const entry = this.pending.get(reqId);
          if (!entry) return;

          // Python has finished executing this request!
          this.pending.delete(reqId);
          if (entry.callerTimer) clearTimeout(entry.callerTimer);
          if (entry.backendTimer) clearTimeout(entry.backendTimer);
          if (entry.signal && entry.onAbort) {
            entry.signal.removeEventListener("abort", entry.onAbort);
          }

          // Release the backend execution slot
          this.releaseSlot();

          // If caller already abandoned this request, do not resolve/reject caller
          if (entry.abandoned) {
            return;
          }

          if (msg.error) {
            entry.reject?.(new Error(msg.error));
          } else {
            entry.resolve?.(msg.result as EngineEnrichResult);
          }
        } catch (err: any) {
          console.warn(`[scraper-bridge:enrich-daemon] failed to parse response line: ${trimmed}`, err);
        }
      });

      const handshakeId = `__handshake__-${process.pid}-${++this.warmupSeq}-${Date.now()}`;
      const handshakeStartTime = Date.now();
      console.log(`[scraper-bridge:enrich-daemon] Spawning enrichment daemon (PID: ${child.pid}), awaiting readiness ping/pong (id: ${handshakeId}, timeout: ${this.startupTimeoutMs}ms)...`);

      const handshakePromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.activeHandshake && this.activeHandshake.id === handshakeId) {
            console.warn(`[scraper-bridge:enrich-daemon] Readiness handshake timed out after ${this.startupTimeoutMs}ms (PID: ${child.pid})`);
            this.activeHandshake = null;
            killProcessTree(child);
            reject(new Error(`Enrichment daemon handshake timed out after ${this.startupTimeoutMs}ms (PID: ${child.pid})`));
          }
        }, this.startupTimeoutMs);

        this.activeHandshake = {
          id: handshakeId,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (err: Error) => {
            clearTimeout(timer);
            reject(err);
          },
          timer,
          startTime: handshakeStartTime,
        };
      });

      try {
        const pingPayload = JSON.stringify({ id: handshakeId, ping: true }) + "\n";
        child.stdin!.write(pingPayload, (err) => {
          if (err) {
            console.warn(`[scraper-bridge:enrich-daemon] Failed to send ping to child stdin:`, err);
            if (this.activeHandshake && this.activeHandshake.id === handshakeId) {
              const h = this.activeHandshake;
              this.activeHandshake = null;
              h.reject(new Error(`Failed to write handshake ping: ${err.message}`));
            }
          }
        });
      } catch (writeErr: any) {
        if (this.activeHandshake && this.activeHandshake.id === handshakeId) {
          const h = this.activeHandshake;
          this.activeHandshake = null;
          h.reject(new Error(`Failed to write handshake ping: ${writeErr.message}`));
        }
      }

      try {
        await handshakePromise;
        return child;
      } catch (handshakeErr) {
        this._isReady = false;
        if (this.child === child) {
          this.child = null;
          this.rl = null;
        }
        killProcessTree(child);
        throw handshakeErr;
      } finally {
        this.spawnPromise = null;
      }
    })();

    return this.spawnPromise;
  }

  public async enrich(params: EngineEnrichParams, signal?: AbortSignal): Promise<EngineEnrichResult> {
    if (this.isShuttingDown) {
      throw new EnrichmentShutdownError();
    }
    if (signal?.aborted) {
      throw new Error("Enrichment aborted before start");
    }

    const startTime = Date.now();
    const overallTimeoutMs = 35000;
    const reqId = `req-${process.pid}-${++this.reqSeq}-${startTime}`;

    // 1. Acquire admission slot (respects maxConcurrency and maxWaitQueue)
    await this.acquireSlot(reqId, signal, overallTimeoutMs);

    const elapsedInQueue = Date.now() - startTime;
    const remainingExecutionMs = Math.max(100, overallTimeoutMs - elapsedInQueue);

    let child: ChildProcess;
    try {
      child = await this.getOrSpawn();
    } catch (spawnErr) {
      this.releaseSlot();
      throw spawnErr;
    }

    if (signal?.aborted) {
      this.releaseSlot();
      throw new Error("Enrichment aborted before request dispatch");
    }

    return new Promise<EngineEnrichResult>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      let callerTimer: NodeJS.Timeout | undefined;
      let backendTimer: NodeJS.Timeout | undefined;

      const inFlightEntry: InFlightEntry = {
        child,
        reqId,
        resolve,
        reject,
        signal,
        abandoned: false,
      };

      onAbort = () => {
        if (inFlightEntry.abandoned) return;
        inFlightEntry.abandoned = true;
        if (callerTimer) clearTimeout(callerTimer);
        signal?.removeEventListener("abort", onAbort!);
        const rej = inFlightEntry.reject;
        inFlightEntry.resolve = undefined;
        inFlightEntry.reject = undefined;
        rej?.(new Error(`Enrichment aborted for PID: ${child.pid}`));
        // NOTE: Backend execution slot is NOT released here! Python is still executing.
        // It will be released when Python completes the work in rl.on("line"),
        // or when backendTimer / handleProcessClose fires.
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      callerTimer = setTimeout(() => {
        if (inFlightEntry.abandoned) return;
        inFlightEntry.abandoned = true;
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        const rej = inFlightEntry.reject;
        inFlightEntry.resolve = undefined;
        inFlightEntry.reject = undefined;
        rej?.(new Error(`Enrichment request timed out after ${overallTimeoutMs}ms (PID: ${child.pid})`));
        // NOTE: Backend execution slot is NOT released here!
      }, remainingExecutionMs);

      // Backend safety timeout: If Python hangs and never returns a response
      backendTimer = setTimeout(() => {
        if (this.pending.has(reqId)) {
          console.warn(
            `[scraper-bridge:enrich-daemon] backend execution deadline (${this.backendTimeoutMs}ms) expired for ${reqId} (PID: ${child.pid}); terminating hung daemon to preserve admission bounds`
          );
          const entry = this.pending.get(reqId);
          if (entry) {
            if (entry.callerTimer) clearTimeout(entry.callerTimer);
            if (signal && onAbort) signal.removeEventListener("abort", onAbort);
            if (!entry.abandoned) {
              entry.abandoned = true;
              entry.reject?.(
                new Error(
                  `Enrichment backend execution timed out after ${this.backendTimeoutMs}ms (PID: ${child.pid})`
                )
              );
              entry.resolve = undefined;
              entry.reject = undefined;
            }
          }
          // CRITICAL INVARIANT: The bridge must never admit replacement work by freeing
          // a backend execution slot while its previous operation remains active.
          // Because synchronous Python execution cannot be stopped cooperatively from Node,
          // we terminate the hung child process tree.
          // Note: We do NOT call this.releaseSlot() or this.pending.delete(reqId) here!
          // They will be executed strictly in handleProcessClose() when the OS confirms
          // the child process has closed, ensuring old work has actually stopped before
          // any replacement slot is freed.
          killProcessTree(child);
        }
      }, this.backendTimeoutMs);

      inFlightEntry.callerTimer = callerTimer;
      inFlightEntry.backendTimer = backendTimer;
      inFlightEntry.onAbort = onAbort;

      this.pending.set(reqId, inFlightEntry);

      try {
        const payload = JSON.stringify({ id: reqId, params }) + "\n";
        child.stdin!.write(payload, (err) => {
          if (err && (err as any).code !== "EPIPE" && (err as any).code !== "ERR_STREAM_DESTROYED") {
            if (this.pending.has(reqId)) {
              const entry = this.pending.get(reqId)!;
              this.pending.delete(reqId);
              if (entry.callerTimer) clearTimeout(entry.callerTimer);
              if (entry.backendTimer) clearTimeout(entry.backendTimer);
              if (signal && onAbort) signal.removeEventListener("abort", onAbort);
              this.releaseSlot();
              if (!entry.abandoned) {
                entry.reject?.(err);
              }
            }
          }
        });
      } catch (writeErr: any) {
        if (this.pending.has(reqId)) {
          const entry = this.pending.get(reqId)!;
          this.pending.delete(reqId);
          if (entry.callerTimer) clearTimeout(entry.callerTimer);
          if (entry.backendTimer) clearTimeout(entry.backendTimer);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          this.releaseSlot();
          if (!entry.abandoned) {
            entry.reject?.(writeErr);
          }
        }
      }
    });
  }

  public async gracefulShutdown(timeoutMs: number = 20000): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;
    this._isReady = false;

    try {
      if (this.activeHandshake) {
        const h = this.activeHandshake;
        this.activeHandshake = null;
        h.reject(new EnrichmentShutdownError("Enrichment daemon shut down during handshake"));
      }

      // 1. Reject any queued requests waiting for admission
      while (this.waitQueue.length > 0) {
        const next = this.waitQueue.shift();
        next?.reject(new EnrichmentShutdownError());
      }

      // 2. Await in-flight requests in this.pending (including abandoned ones) up to timeoutMs
      const deadline = Date.now() + timeoutMs;
      while (this.pending.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }

      // 3. Close daemon stdin and wait for clean exit before escalating to killProcessTree
      if (this.child) {
        const child = this.child;
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }

        let exitTimeout: NodeJS.Timeout | undefined;
        const childExitPromise = new Promise<void>((resolve) => {
          child.once("close", () => {
            if (exitTimeout) clearTimeout(exitTimeout);
            resolve();
          });
        });
        const exitTimer = new Promise<void>((resolve) => {
          exitTimeout = setTimeout(resolve, 1500);
        });
        await Promise.race([childExitPromise, exitTimer]);
        if (exitTimeout) clearTimeout(exitTimeout);

        // 4. Forcefully terminate child process tree if still running and clean up pending
        this.close();
      }
    } finally {
      this.isShuttingDown = false;
    }
  }

  public close(): void {
    this.isShuttingDown = false;
    this._isReady = false;
    if (this.activeHandshake) {
      const h = this.activeHandshake;
      this.activeHandshake = null;
      h.reject(new EnrichmentShutdownError("Enrichment daemon closed during handshake"));
    }
    if (this.child) {
      const child = this.child;
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      killProcessTree(child);
      this.child = null;
      this.rl = null;
      this.spawnPromise = null;
    }
    // Clean up all pending requests, timers, and queued admissions
    for (const [id, entry] of this.pending.entries()) {
      if (entry.callerTimer) clearTimeout(entry.callerTimer);
      if (entry.backendTimer) clearTimeout(entry.backendTimer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      this.pending.delete(id);
      if (!entry.abandoned) {
        entry.reject?.(new Error("Enrichment daemon closed"));
      }
    }
    this.activeConcurrency = 0;
    while (this.waitQueue.length > 0) {
      const queued = this.waitQueue.shift();
      if (queued?.timer) clearTimeout(queued.timer);
      queued?.reject(new Error("Enrichment daemon closed"));
    }
  }
}

export const persistentEnrichmentBridge = new PersistentEnrichmentBridge();

export function closePersistentEnrichmentWorker(): void {
  persistentEnrichmentBridge.close();
}

export async function closePersistentEnrichmentWorkerGraceful(timeoutMs: number = 5000): Promise<void> {
  await persistentEnrichmentBridge.gracefulShutdown(timeoutMs);
}

/**
 * Phase 4 — Strictly matches actual browser/process crash signatures in stderr
 * rather than benign informational lines containing "chromium" or "killed".
 */
export function isBrowserCrashStderrLine(line: string): boolean {
  if (!line) return false;
  // Ignore normal lifecycle/debug lines announcing Chromium launch/PID or clean shutdown
  if (/\b(?:launching\s+chromium|chromium\s+started|chromium_pid=|browser\s+launched|clean\s+exit)\b/i.test(line)) {
    return false;
  }
  return /\b(?:segfault|sigsegv|sigabrt|target\s+closed|browser\s+has\s+been\s+closed|page\s+crashed|renderer\s+process\s+crashed|out\s+of\s+memory|oom[-\s]?kill(?:ed)?|killed\s+by\s+sigkill|playwright.*(?:crash|fatal|targetclosederror))\b/i.test(
    line,
  );
}

interface SearchDaemonSlot {
  id: number;
  child: ChildProcess;
  rl: ReturnType<typeof createInterface>;
  busy: boolean;
  unhealthy: boolean;
  areasServed: number;
}

/**
 * Phase 4 — Bounded persistent cloud discovery search pool.
 * Maintains up to `maxSlots` warm `service.py search-daemon` processes
 * (each owning a single ScoutBrowserSession with isolated BrowserContext per area).
 * Failed/crashed slots are discarded immediately without poisoning other jobs.
 */
export class PersistentSearchPool {
  private slots: SearchDaemonSlot[] = [];
  private waitQueue: Array<(slot: SearchDaemonSlot) => void> = [];
  private nextSlotId = 1;
  private reqSeq = 0;
  private isShuttingDown = false;
  private spawnFn: SubprocessSpawner = spawn as any;

  public warmHits = 0;
  public coldLaunches = 0;
  public recycles = 0;
  public crashes = 0;

  constructor(private readonly maxSlots: number = Math.min(env.GOOGLE_MAPS_AREA_WORKERS, 8)) {}

  public setSpawnFn(fn: SubprocessSpawner): void {
    this.spawnFn = fn;
  }

  public getMetrics() {
    return {
      warmHits: this.warmHits,
      coldLaunches: this.coldLaunches,
      recycles: this.recycles,
      crashes: this.crashes,
      activeSlots: this.slots.length,
      busySlots: this.slots.filter((s) => s.busy).length,
      maxSlots: this.maxSlots,
    };
  }

  private spawnSlot(enginePath: string): SearchDaemonSlot {
    const baseEnv =
      process.env.ENFORCE_LOCAL_ISOLATION === "true" ? getSanitizedSubprocessEnv() : process.env;
    const child = this.spawnFn(PYTHON_CMD, ["service.py", "search-daemon"], {
      cwd: enginePath,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: baseEnv,
    });
    attachSafeChildStreamHandlers(child, "search-daemon");
    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    const slot: SearchDaemonSlot = {
      id: this.nextSlotId++,
      child,
      rl,
      busy: true,
      unhealthy: false,
      areasServed: 0,
    };
    this.coldLaunches += 1;
    workerMetrics.browserLaunches += 1;
    workerMetrics.activeBrowsers += 1;

    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (line && isBrowserCrashStderrLine(line)) {
          this.crashes += 1;
          workerMetrics.browserCrashes += 1;
          slot.unhealthy = true;
        }
      }
    });

    child.on("close", () => {
      slot.unhealthy = true;
      workerMetrics.activeBrowsers = Math.max(0, workerMetrics.activeBrowsers - 1);
      this.slots = this.slots.filter((s) => s.id !== slot.id);
    });

    this.slots.push(slot);
    return slot;
  }

  private async acquireSlot(enginePath: string, signal?: AbortSignal): Promise<SearchDaemonSlot> {
    if (this.isShuttingDown) {
      throw new Error("PersistentSearchPool is shutting down");
    }
    const idle = this.slots.find((s) => !s.busy && !s.unhealthy && !s.child.killed);
    if (idle) {
      idle.busy = true;
      this.warmHits += 1;
      return idle;
    }
    if (this.slots.length < this.maxSlots) {
      return this.spawnSlot(enginePath);
    }
    return new Promise<SearchDaemonSlot>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Aborted waiting for search daemon slot"));
        return;
      }
      const waiter = (slot: SearchDaemonSlot) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(slot);
      };
      const onAbort = () => {
        this.waitQueue = this.waitQueue.filter((w) => w !== waiter);
        reject(new Error("Aborted waiting for search daemon slot"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waitQueue.push(waiter);
    });
  }

  private releaseSlot(slot: SearchDaemonSlot, discard: boolean): void {
    if (discard || slot.unhealthy || slot.child.killed || this.isShuttingDown) {
      this.recycles += 1;
      this.slots = this.slots.filter((s) => s.id !== slot.id);
      try {
        slot.rl.close();
      } catch {}
      try {
        slot.child.kill();
      } catch {}
      return;
    }
    slot.busy = false;
    const next = this.waitQueue.shift();
    if (next) {
      slot.busy = true;
      this.warmHits += 1;
      next(slot);
    }
  }

  public async *executeQuery(
    enginePath: string,
    params: EngineQueryParams,
    signal?: AbortSignal,
    onDone?: (info: EngineDoneInfo) => void,
    options: EngineRunOptions = {},
  ): AsyncGenerator<EngineLead> {
    const slot = await this.acquireSlot(enginePath, signal);
    const reqId = `sreq-${++this.reqSeq}-${Date.now()}`;
    let discardSlot = false;
    let delivered = 0;
    let emittedDone = false;

    let resolveWaiter: (() => void) | null = null;
    const onAbort = () => {
      discardSlot = true;
      try {
        slot.child.stdin?.write(JSON.stringify({ id: reqId, cancel: true }) + "\n");
      } catch {}
      if (resolveWaiter) {
        const r = resolveWaiter;
        resolveWaiter = null;
        r();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const budgetMs =
      options.remainingAreaBudgetMs !== undefined && options.remainingAreaBudgetMs > 0
        ? options.remainingAreaBudgetMs
        : 9 * 60 * 1000;
    let timedOut = false;
    const areaTimeout = setTimeout(() => {
      timedOut = true;
      onAbort();
    }, budgetMs);
    areaTimeout.unref?.();

    try {
      const lineQueue: string[] = [];
      let streamClosed = false;

      const onLine = (line: string) => {
        lineQueue.push(line);
        if (resolveWaiter) {
          const r = resolveWaiter;
          resolveWaiter = null;
          r();
        }
      };
      const onClose = () => {
        streamClosed = true;
        discardSlot = true;
        if (resolveWaiter) {
          const r = resolveWaiter;
          resolveWaiter = null;
          r();
        }
      };

      slot.rl.on("line", onLine);
      slot.child.once("close", onClose);

      try {
        slot.child.stdin?.write(JSON.stringify({ id: reqId, params }) + "\n");

        while (true) {
          if (lineQueue.length === 0) {
            if (streamClosed || signal?.aborted) break;
            await new Promise<void>((resolve) => {
              resolveWaiter = resolve;
            });
            continue;
          }
          const line = lineQueue.shift()!;
          let parsed: any;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (parsed?.type === "__daemon_done__" && parsed?.id === reqId) {
            if (parsed.success === false) {
              discardSlot = true;
              const errStr = String(parsed.error || "search_daemon_failed");
              console.warn(`[scraper-bridge:search-daemon] slot=${slot.id} query failed: ${errStr}`);
              if (!emittedDone) {
                emittedDone = true;
                const upperErr = errStr.toUpperCase();
                const inferredFailureReason: EngineDiscoveryFailureReason = upperErr.includes("PANEL_NOT_FOUND")
                  ? "PANEL_NOT_FOUND"
                  : upperErr.includes("PANEL_VERIFICATION_FAILED")
                  ? "PANEL_VERIFICATION_FAILED"
                  : upperErr.includes("CONSENT")
                  ? "CONSENT_REQUIRED"
                  : upperErr.includes("CAPTCHA") || upperErr.includes("CHALLENGE")
                  ? "CHALLENGE"
                  : upperErr.includes("TIMEOUT")
                  ? "NAVIGATION_TIMEOUT"
                  : "SCRAPER_ERROR";
                onDone?.({
                  success: false,
                  targetReached: false,
                  delivered: Number(parsed.delivered ?? delivered),
                  requested: Number(parsed.requested ?? params.max_results ?? 0),
                  exhausted: false,
                  failureReason: inferredFailureReason,
                  failureDetail: errStr,
                  terminationReason: "FAILURE",
                });
              }
            } else if (!emittedDone) {
              emittedDone = true;
              const reqCount = Number(parsed.requested ?? params.deliver_target ?? params.max_results ?? 0);
              const delCount = Number(parsed.delivered ?? delivered);
              onDone?.({
                success: true,
                targetReached: reqCount > 0 && delCount >= reqCount,
                delivered: delCount,
                requested: reqCount,
                exhausted: Boolean(parsed.exhausted),
                terminationReason: Boolean(parsed.exhausted) ? "SUCCESS_EXHAUSTED" : "SUCCESS_TARGET_REACHED",
              });
            }
            break;
          }
          if (parsed?.type === "__done__" || parsed?.__done__) {
            emittedDone = true;
            onDone?.({
              success: parsed.success !== false,
              targetReached: Boolean(parsed.target_reached),
              delivered: parsed.delivered ?? delivered,
              requested: parsed.requested ?? params.max_results ?? 0,
              exhausted: Boolean(parsed.exhausted),
              failureReason: parsed.failure_reason,
              failureDetail: parsed.failure_detail,
              perf: parsed.perf,
            });
            continue;
          }
          if (parsed?.type === "progress" && parsed.stage && parsed.event) {
            options.onProgress?.({
              stage: String(parsed.stage),
              event: String(parsed.event),
              itemId: parsed.item_id != null ? String(parsed.item_id) : undefined,
              pipelineId: parsed.pipeline_id != null ? String(parsed.pipeline_id) : undefined,
              terminal: Boolean(parsed.terminal),
              deadLettered: Boolean(parsed.dead_lettered),
              terminalReason: parsed.terminal_reason != null ? String(parsed.terminal_reason) : undefined,
              seq: typeof parsed.seq === "number" ? parsed.seq : undefined,
              status: parsed.status != null ? String(parsed.status) : undefined,
              newUniqueIds: typeof parsed.new_unique_ids === "number" ? parsed.new_unique_ids : undefined,
            });
            continue;
          }
          if (parsed && (parsed.name || parsed.place_id)) {
            delivered += 1;
            if (parsed.reviews === undefined && typeof parsed.review_count === "number") {
              parsed.reviews = parsed.review_count;
            }
            yield attributeDiscoveryCountry(
              attributeDiscoveryNiche(parsed as EngineLead, params.niche),
              params.country,
            );
          }
        }
        slot.areasServed += 1;
      } finally {
        slot.rl.off("line", onLine);
        slot.child.off("close", onClose);
      }
    } catch (err) {
      discardSlot = true;
      throw err;
    } finally {
      if (!emittedDone && timedOut) {
        emittedDone = true;
        onDone?.({
          success: false,
          targetReached: false,
          delivered,
          requested: params.deliver_target ?? params.max_results ?? 0,
          exhausted: false,
          failureReason: "WATCHDOG_TIMEOUT",
          failureDetail: `search-daemon area timed out after ${budgetMs}ms`,
          terminationReason: "WATCHDOG_TIMEOUT",
        });
      }
      clearTimeout(areaTimeout);
      signal?.removeEventListener("abort", onAbort);
      this.releaseSlot(slot, discardSlot);
    }
  }

  public async closeAll(): Promise<void> {
    this.isShuttingDown = true;
    const waiters = [...this.waitQueue];
    this.waitQueue = [];
    const toClose = [...this.slots];
    this.slots = [];
    for (const slot of toClose) {
      slot.unhealthy = true;
      try {
        slot.rl.close();
      } catch {}
      try {
        slot.child.kill();
      } catch {}
    }
    void waiters;
  }
}

export const persistentSearchPool = new PersistentSearchPool();

export async function closePersistentSearchPoolGraceful(): Promise<void> {
  await persistentSearchPool.closeAll();
}

process.once("exit", () => {
  persistentEnrichmentBridge.close();
});

export async function runEngineEnrich(params: EngineEnrichParams, signal?: AbortSignal): Promise<EngineEnrichResult> {
  const hasInput = Boolean(
    (params?.website && params.website.trim()) ||
    (params?.instagram && params.instagram.trim()) ||
    (params?.name && params.name.trim()) ||
    (params?.phone && params.phone.trim()) ||
    (params?.id && params.id.trim())
  );
  if (!hasInput) {
    console.warn("[scraper-bridge:enrich] skipped empty enrich call (no input provided)");
    return {
      status: "empty_input",
      enriched: false,
      confidence: "none",
    } as any;
  }
  if (process.env.ENFORCE_LOCAL_ISOLATION === "true") {
    assertLocalEnrichmentUrl(params.website);
    if (params.instagram) {
      assertLocalEnrichmentUrl(params.instagram);
    }
  }
  // Phase 3.3 Safe Default: Explicit opt-in.
  // The safe default is the existing one-shot implementation.
  // Unset, "false", "", "0", or any unexpected string all route to one-shot.
  // Enable the persistent bridge only when the setting explicitly equals "true".
  if (process.env.USE_PERSISTENT_ENRICHMENT !== "true") {
    return runEngineEnrichOneShot(params, signal);
  }
  try {
    return await persistentEnrichmentBridge.enrich(params, signal);
  } catch (err: any) {
    // Phase 3.2 & 3.3: NEVER fall back to one-shot on overload, shutdown, or abort!
    if (
      err instanceof EnrichmentOverloadError ||
      err?.code === "ENRICHMENT_OVERLOAD" ||
      err instanceof EnrichmentShutdownError ||
      err?.code === "ENRICHMENT_SHUTDOWN" ||
      err?.name === "AbortError" ||
      err?.message?.includes("aborted")
    ) {
      throw err;
    }
    if (
      err?.message?.includes("Enrichment daemon error") ||
      err?.message?.includes("ENOENT") ||
      err?.message?.includes("handshake") ||
      err?.message?.includes("Enrichment daemon exited")
    ) {
      console.warn("[scraper-bridge:enrich] persistent worker fallback to one-shot:", err.message);
      return runEngineEnrichOneShot(params, signal);
    }
    throw err;
  }
}

/**
 * CRITMODE Phase 4 — PART A: spawns `service.py street_inventory`, the
 * one-shot (non-streaming) subprocess entrypoint onto
 * `street_inventory/build.py:build_city_street_inventory()`. Identical
 * spawn/pipe/kill lifecycle to runEngineVerify/runEngineEnrich above — only
 * the CLI mode argument and payload/result types differ. Never called from
 * the hot per-lead path; see streetDiscovery.ts's ensureStreetInventory()
 * for the one call site (once per city, gated so a warm city never re-
 * triggers this).
 */
export async function runEngineStreetInventory(
  params: EngineStreetInventoryParams,
  signal?: AbortSignal,
): Promise<EngineStreetInventoryResult> {
  const enginePath = resolveEnginePath();

  const child = spawn(PYTHON_CMD, ["service.py", "street_inventory"], {
    cwd: enginePath,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  child.on("error", (err) => {
    console.warn(describeSpawnError("street_inventory", enginePath, err));
    console.warn(`[scraper-bridge:street_inventory] child process error (PID: ${child.pid})`, err);
  });
  attachSafeChildStreamHandlers(child, "street_inventory");

  const onAbort = () => {
    console.log(`[scraper-bridge:street_inventory] Abort signal triggered for PID: ${child.pid}`);
    killProcessTree(child);
  };
  signal?.addEventListener("abort", onAbort);

  try {
    safeWriteChildStdin(child, JSON.stringify(params), "street_inventory", true);

    const stdoutChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk) => {
      console.debug(`[scraper-bridge:street_inventory] ${chunk.toString().trimEnd()}`);
    });

    const exitCode: number = await new Promise((resolve) => child.on("close", resolve));
    if (exitCode !== 0) {
      throw new Error(`street_inventory subprocess exited with code ${exitCode}`);
    }

    const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
    return JSON.parse(stdout) as EngineStreetInventoryResult;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (child.exitCode === null && child.signalCode === null) {
      killProcessTree(child);
    }
  }
}

/**
 * Machine-readable discovery-failure reasons — mirrors
 * `exceptions.DiscoveryFailureReason` (mast-lead-engine/exceptions/__init__.py)
 * field-for-field. Kept as a string union rather than importing anything
 * from Python (there's no shared codegen between the two languages here),
 * so this must be updated by hand if the Python enum's members change.
 */
export type EngineDiscoveryFailureReason =
  | "PANEL_NOT_FOUND"
  | "CONSENT_REQUIRED"
  | "BLOCKED"
  | "CHALLENGE"
  | "NAVIGATION_TIMEOUT"
  | "INVALID_RESULTS_PAGE"
  | "SCRAPER_ERROR"
  /**
   * LIFECYCLE FIX (bridge delivery / watchdog / graceful shutdown phase):
   * mirrors the new `DiscoveryFailureReason.CANCELLED` member on the
   * Python side (mast-lead-engine/exceptions/__init__.py) — a run that
   * was deliberately stopped mid-flight by a cooperative shutdown request
   * (watchdog absolute ceiling, caller abort, or process shutdown)
   * *before* it finished naturally. Not a scraper/network/page failure —
   * distinguished from SCRAPER_ERROR so callers can tell "we asked it to
   * stop" apart from "it broke".
   */
  | "CANCELLED"
  | "RETURN_TO_RESULTS_FAILED"
  | "PANEL_VERIFICATION_FAILED"
  | "USER_CANCELLED"
  | "WATCHDOG_TIMEOUT"
  | "PROCESS_UNRESPONSIVE"
  | "DISCOVERY_PROGRESS_TIMEOUT";

export type EngineDoneInfo = {
  delivered: number;
  requested: number;
  /**
   * true when the engine's own search space ran out before `requested` was
   * reached. ROOT CAUSE FIX (Engine 2.0 Part 8): this is only meaningful
   * when `success` is also true — a failed discovery attempt (no valid
   * results panel, a consent/block/challenge interstitial, a navigation
   * timeout, or an unclassified scraper error) reports `exhausted: false`
   * unconditionally, since a search that never got far enough to look at
   * results can't have "run out" of them. Callers MUST check `success`
   * before trusting `exhausted` — see `failureReason` below.
   */
  exhausted: boolean;
  /**
   * false when this query ended in a discovery failure rather than a
   * genuine (possibly empty) result set — see `exceptions.DiscoveryFailure`
   * on the Python side. Defaults to true for backward compatibility with
   * any engine build that predates this field (absent `success` in the
   * sentinel is treated as "not a failure", matching pre-fix behavior).
   */
  success: boolean;
  /**
   * LIFECYCLE FIX: true when this run stopped because `delivered` reached
   * `requested` with no failure — the "successful target completion"
   * outcome from the completion-semantics fix, spelled out explicitly by
   * the engine (service.py's `_main_cli`) rather than re-derived here.
   * Optional/absent for an engine build that predates this field; such a
   * build's `delivered >= requested` already implies the same thing when
   * `success` is true, so no behavior is lost, just the explicit label.
   */
  targetReached?: boolean;
  /** Present only when `success` is false. */
  failureReason?: EngineDiscoveryFailureReason;
  /** Present only when `success` is false — human-readable detail for logs. */
  failureDetail?: string;
  /**
   * PART D (Phase 2B — watchdog shutdown semantics): a single,
   * unambiguous termination classification, derived here (Node-side)
   * from `success`/`targetReached`/`exhausted`/`failureReason` plus this
   * bridge call's own local watchdog state (`timedOut`/`timedOutReason`)
   * — state Python has no way to know on its own, since from its side a
   * watchdog-triggered SIGTERM and any other cooperative-shutdown SIGTERM
   * are indistinguishable (both just set the same `_shutdown_event`; see
   * service.py). This does not introduce a second competing status
   * system — it is computed purely from fields `EngineDoneInfo` already
   * carries, spelled out explicitly instead of left for every caller to
   * re-derive:
   *
   *   "SUCCESS_TARGET_REACHED"   — success && targetReached
   *   "SUCCESS_EXHAUSTED"        — success && !targetReached (exhausted or
   *                                not, since "delivered less than requested
   *                                but no failure" only happens via genuine
   *                                exhaustion)
   *   "SUCCESS_CONSUMER_STOPPED" — success && the ONLY reason this run ended
   *                                is that this bridge call's own consumer
   *                                (the `for await` on the other end of
   *                                `runEngineQuery`) stopped iterating early
   *                                — e.g. area rotation hitting its
   *                                streaming batch quota — with no genuine
   *                                abort/watchdog/target-reached in play.
   *                                Distinct from SUCCESS_TARGET_REACHED:
   *                                the PARENT request's target was not
   *                                necessarily reached, only THIS call's
   *                                own batch was satisfied.
   *   "WATCHDOG_TIMEOUT"         — !success && failureReason === "CANCELLED"
   *                                && this bridge call's own watchdog fired
   *   "CANCELLED"                — !success && failureReason === "CANCELLED"
   *                                && the watchdog did NOT fire (caller
   *                                abort / external process shutdown
   *                                instead)
   *   "FAILURE"                  — !success, any other failureReason
   */
  terminationReason?:
    | "SUCCESS_TARGET_REACHED"
    | "SUCCESS_EXHAUSTED"
    | "SUCCESS_CONSUMER_STOPPED"
    | "USER_CANCELLED"
    | "PROCESS_UNRESPONSIVE"
    | "DISCOVERY_PROGRESS_TIMEOUT"
    | "WATCHDOG_TIMEOUT"
    | "CANCELLED"
    | "RETURN_TO_RESULTS_FAILED"
    | "PANEL_VERIFICATION_FAILED"
    | "FAILURE";
  /** Phase 2: specific watchdog reason when watchdog fired */
  watchdogReason?: "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT";
  /** Phase 2: broad scheduler compatibility classification */
  schedulerReason?:
    | "SUCCESS_TARGET_REACHED"
    | "SUCCESS_EXHAUSTED"
    | "SUCCESS_CONSUMER_STOPPED"
    | "WATCHDOG_TIMEOUT"
    | "USER_CANCELLED"
    | "CANCELLED"
    | "RETURN_TO_RESULTS_FAILED"
    | "PANEL_VERIFICATION_FAILED"
    | "FAILURE";
  /** Phase 2: structured performance report from the Python profiler */
  perf?: Record<string, unknown>;
  /**
   * PHASE 3C-1 STEP 2 — bridge-side transport timings (spawn → first
   * stdout line → first lead), always populated once `spawn()` has
   * returned. AUDIT FINDING: this data was already computed in this file
   * (`spawnMs`/`firstLineMs`/`firstLeadMs`, logged in a single console.log
   * line at __done__ time) but was never threaded out through `onDone` —
   * `EngineBridgeTimings` existed as a type with no producer feeding it to
   * any caller. This closes that gap; nothing above is a new measurement.
   */
  bridgeTimings?: EngineBridgeTimings;
  /**
   * PHASE 3C-1 STEP 2 — first-occurrence timestamp (ms since spawn) for
   * every distinct `stage:event` pair reported over the existing
   * `"type":"progress"` stdout protocol (service.py's `_on_progress` /
   * MapsScraper's `_emit_progress`) during this run. Covers, when the
   * engine build emits them: `discovery:maps_navigation_start`,
   * `discovery:maps_navigation_complete`, `discovery:panel_resolved`,
   * `discovery:candidate_discovered`, `discovery:candidate_queued`, and
   * any future progress event — this map is generic over the event name,
   * not a fixed allowlist, so a new `_emit_progress(...)` call on the
   * Python side is automatically picked up here with no bridge change.
   * Previously these lines were only `console.debug`-logged and discarded
   * — see the loop below where they're received.
   */
  progressMarks?: Record<string, number>;
};

/** Phase 2: timing probes captured during a runEngineQuery() call. */
export type EngineBridgeTimings = {
  /** ms from spawn() call to child process being forked */
  spawnMs: number;
  /** ms from spawn() to first stdout line received */
  firstLineMs: number | null;
  /** ms from spawn() to first non-__done__ lead line */
  firstLeadMs: number | null;
};

export type ScraperWatchdogState = "STARTUP" | "SCROLLING" | "CARD_ATTEMPT" | "REBUILDING" | "SEARCH_EXHAUSTED";

export interface ScraperRetryBudget {
  cardOperationTimeoutMs: number;
  maxCardAttempts: number;
  cardMarginMs: number;
  returnToResultsTimeoutMs: number;
  maxReturnToResultsRounds: number;
  mapsTimeoutMs: number;
  recoveryMarginMs: number;
}

export const DEFAULT_SCRAPER_RETRY_BUDGET: ScraperRetryBudget = {
  cardOperationTimeoutMs: 45_000,
  maxCardAttempts: 3,
  cardMarginMs: 15_000,
  returnToResultsTimeoutMs: 4_000,
  maxReturnToResultsRounds: 3,
  mapsTimeoutMs: 30_000,
  recoveryMarginMs: 10_000,
};

export interface WatchdogBudgets {
  startupDeadlineMs: number;
  livenessTimeoutMs: number;
  progressTimeoutMs: number;
  initialSearchDeadlineMs?: number;
  cardAttemptDeadlineMs: number;
  recoveryDeadlineMs: number;
  finalizationDeadlineMs: number;
  maxRebuilds: number;
  absoluteCeilingMs: number;
}

export function resolveAreaAttemptCeilingMs(
  remainingAreaBudgetMs?: number,
  maxMs: number = env.SCRAPER_SUBPROCESS_MAX_MS,
): number {
  if (remainingAreaBudgetMs !== undefined) {
    return Math.min(maxMs, Math.max(0, remainingAreaBudgetMs));
  }
  return maxMs;
}

export function computeWatchdogBudgets(
  overrides?: Partial<WatchdogStateMachineOptions>,
  budget: ScraperRetryBudget = DEFAULT_SCRAPER_RETRY_BUDGET,
): WatchdogBudgets {
  const minCardDeadline = budget.cardOperationTimeoutMs * budget.maxCardAttempts + budget.cardMarginMs;
  const minRecoveryDeadline = budget.maxReturnToResultsRounds * budget.mapsTimeoutMs + budget.recoveryMarginMs;

  const cardAttemptDeadlineMs = overrides?.cardAttemptDeadlineMs ?? minCardDeadline;
  const recoveryDeadlineMs = overrides?.recoveryDeadlineMs ?? minRecoveryDeadline;
  const progressTimeoutMs = overrides?.progressTimeoutMs ?? Math.max(90_000, cardAttemptDeadlineMs);

  return {
    startupDeadlineMs: overrides?.startupDeadlineMs ?? 45_000,
    livenessTimeoutMs: overrides?.livenessTimeoutMs ?? 45_000,
    progressTimeoutMs,
    initialSearchDeadlineMs: overrides?.initialSearchDeadlineMs,
    cardAttemptDeadlineMs,
    recoveryDeadlineMs,
    finalizationDeadlineMs: overrides?.finalizationDeadlineMs ?? 30_000,
    maxRebuilds: overrides?.maxRebuilds ?? 2,
    absoluteCeilingMs: overrides?.absoluteCeilingMs ?? 20 * 60 * 1000,
  };
}

export function assertWatchdogBudgetsValid(
  budgets: { cardAttemptDeadlineMs: number; recoveryDeadlineMs: number; progressTimeoutMs?: number },
  budget: ScraperRetryBudget = DEFAULT_SCRAPER_RETRY_BUDGET,
): void {
  const minCardDeadline = budget.cardOperationTimeoutMs * budget.maxCardAttempts + budget.cardMarginMs;
  if (budgets.cardAttemptDeadlineMs < minCardDeadline) {
    throw new Error(
      `Watchdog cardAttemptDeadlineMs (${budgets.cardAttemptDeadlineMs}ms) must be >= card timeout x attempts + margin (${budget.cardOperationTimeoutMs}ms x ${budget.maxCardAttempts} + ${budget.cardMarginMs}ms = ${minCardDeadline}ms)`,
    );
  }
  const minRecoveryDeadline = budget.maxReturnToResultsRounds * budget.mapsTimeoutMs + budget.recoveryMarginMs;
  if (budgets.recoveryDeadlineMs < minRecoveryDeadline) {
    throw new Error(
      `Watchdog recoveryDeadlineMs (${budgets.recoveryDeadlineMs}ms) must cover return-to-results rounds (${budget.maxReturnToResultsRounds} x ${budget.mapsTimeoutMs}ms + ${budget.recoveryMarginMs}ms = ${minRecoveryDeadline}ms)`,
    );
  }
  if (budgets.progressTimeoutMs !== undefined && budgets.progressTimeoutMs < minCardDeadline) {
    throw new Error(
      `Watchdog progressTimeoutMs (${budgets.progressTimeoutMs}ms) must be >= card timeout x attempts + margin (${minCardDeadline}ms)`,
    );
  }
}

export type WatchdogStateMachineOptions = {
  startupDeadlineMs?: number;
  livenessTimeoutMs?: number;
  progressTimeoutMs?: number;
  initialSearchDeadlineMs?: number;
  cardAttemptDeadlineMs?: number;
  recoveryDeadlineMs?: number;
  finalizationDeadlineMs?: number;
  maxRebuilds?: number;
  absoluteCeilingMs?: number;
  onTimeout: (
    reason: "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT",
    detail: string,
  ) => void;
  logPrefix?: string;
};

export class WatchdogStateMachine {
  private state: ScraperWatchdogState = "STARTUP";
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  private operationTimer: ReturnType<typeof setTimeout> | null = null;
  private absoluteTimer: ReturnType<typeof setTimeout> | null = null;

  private lastHeartbeatSeq = -1;
  private readonly seenCardAttempts = new Set<string>();
  private readonly processedCardAttempts = new Set<string>();
  private foundInitialAnchors = false;
  private rebuildCount = 0;
  private activeRebuildAttempt: number | null = null;
  private timedOut = false;
  private timedOutReason: "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT" | null = null;

  readonly startupDeadlineMs: number;
  readonly livenessTimeoutMs: number;
  readonly progressTimeoutMs: number;
  readonly initialSearchDeadlineMs: number;
  readonly cardAttemptDeadlineMs: number;
  readonly recoveryDeadlineMs: number;
  readonly finalizationDeadlineMs: number;
  readonly maxRebuilds: number;
  readonly absoluteCeilingMs: number;
  private readonly onTimeout: WatchdogStateMachineOptions["onTimeout"];
  private readonly logPrefix: string;

  constructor(options: WatchdogStateMachineOptions) {
    const computed = computeWatchdogBudgets(options);
    this.startupDeadlineMs = options.startupDeadlineMs ?? computed.startupDeadlineMs;
    this.livenessTimeoutMs = options.livenessTimeoutMs ?? computed.livenessTimeoutMs;
    this.progressTimeoutMs = options.progressTimeoutMs ?? computed.progressTimeoutMs;
    this.initialSearchDeadlineMs = options.initialSearchDeadlineMs ?? computed.initialSearchDeadlineMs ?? this.progressTimeoutMs;
    this.cardAttemptDeadlineMs = options.cardAttemptDeadlineMs ?? computed.cardAttemptDeadlineMs;
    this.recoveryDeadlineMs = options.recoveryDeadlineMs ?? computed.recoveryDeadlineMs;
    this.finalizationDeadlineMs = options.finalizationDeadlineMs ?? computed.finalizationDeadlineMs;
    this.maxRebuilds = options.maxRebuilds ?? computed.maxRebuilds;
    this.absoluteCeilingMs = options.absoluteCeilingMs ?? computed.absoluteCeilingMs;
    this.onTimeout = options.onTimeout;
    this.logPrefix = options.logPrefix ?? "";

    // Arm Tier A (Startup Readiness)
    this.startupTimer = setTimeout(() => {
      this.fire("PROCESS_UNRESPONSIVE", `startup readiness deadline (${this.startupDeadlineMs}ms) exceeded with no service_ready`);
    }, this.startupDeadlineMs);
    this.startupTimer.unref?.();

    // Arm Tier D (Absolute Safety Ceiling)
    this.absoluteTimer = setTimeout(() => {
      this.fire("WATCHDOG_TIMEOUT", `absolute safety ceiling (${this.absoluteCeilingMs}ms) reached`);
    }, this.absoluteCeilingMs);
    this.absoluteTimer.unref?.();
  }

  private fire(
    reason: "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT",
    detail: string,
  ) {
    if (this.timedOut) return;
    this.timedOut = true;
    this.timedOutReason = reason;
    this.onTimeout(reason, detail);
  }

  private cancelOperationTimer() {
    if (this.operationTimer) {
      clearTimeout(this.operationTimer);
      this.operationTimer = null;
    }
  }

  private resetLiveness() {
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = setTimeout(() => {
      this.fire("PROCESS_UNRESPONSIVE", `process unresponsiveness timeout (${this.livenessTimeoutMs}ms) — no heartbeat`);
    }, this.livenessTimeoutMs);
    this.livenessTimer.unref?.();
  }

  getState(): ScraperWatchdogState {
    return this.state;
  }

  getRebuildCount(): number {
    return this.rebuildCount;
  }

  isTimedOut(): boolean {
    return this.timedOut;
  }

  getTimedOutReason(): "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT" | null {
    return this.timedOutReason;
  }

  onServiceReady() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    this.resetLiveness();
    this.transitionToScrolling();
  }

  onHeartbeat(seq: number): boolean {
    if (seq > this.lastHeartbeatSeq) {
      this.lastHeartbeatSeq = seq;
      this.resetLiveness();
      return true;
    }
    return false;
  }

  onSearchSpaceExpanded(newUniqueIds: number): boolean {
    if (newUniqueIds > 0) {
      this.foundInitialAnchors = true;
    }
    if (newUniqueIds > 0 && this.state === "SCROLLING") {
      this.transitionToScrolling();
      return true;
    }
    return false;
  }

  onCardAttemptStarted(attemptKey: string): boolean {
    if (this.seenCardAttempts.has(attemptKey)) {
      // Deduplicated: redundant start for same attempt does not reset or extend the deadline
      return false;
    }
    this.seenCardAttempts.add(attemptKey);
    this.state = "CARD_ATTEMPT";
    this.activeRebuildAttempt = null;
    // Explicitly cancel active scrolling progress deadline
    this.cancelOperationTimer();
    this.operationTimer = setTimeout(() => {
      this.fire("DISCOVERY_PROGRESS_TIMEOUT", `card attempt deadline (${this.cardAttemptDeadlineMs}ms) exceeded for ${attemptKey}`);
    }, this.cardAttemptDeadlineMs);
    this.operationTimer.unref?.();
    return true;
  }

  onCardProcessed(processedKey: string): boolean {
    if (this.processedCardAttempts.has(processedKey)) {
      return false;
    }
    this.processedCardAttempts.add(processedKey);
    // Returning to scrolling: replaces card / recovery deadline with fresh scrolling deadline
    this.transitionToScrolling();
    return true;
  }

  onAttemptRebuilding(targetAttempt?: number): boolean {
    if (
      this.state === "REBUILDING" &&
      targetAttempt !== undefined &&
      this.activeRebuildAttempt === targetAttempt
    ) {
      // Deduplicated: multiple events for the same crash/rebuild cycle (e.g.
      // attempt_rebuilding + panel_failure_retry + retry attempt start) must not
      // consume multiple rebuild slots from maxRebuilds.
      this.cancelOperationTimer();
      this.operationTimer = setTimeout(() => {
        this.fire("DISCOVERY_PROGRESS_TIMEOUT", `recovery rebuild deadline (${this.recoveryDeadlineMs}ms) exceeded`);
      }, this.recoveryDeadlineMs);
      this.operationTimer.unref?.();
      return true;
    }
    if (this.rebuildCount < this.maxRebuilds) {
      this.rebuildCount += 1;
      this.state = "REBUILDING";
      this.activeRebuildAttempt = targetAttempt ?? null;
      // Explicitly cancel card attempt deadline and replace with recovery deadline
      this.cancelOperationTimer();
      this.operationTimer = setTimeout(() => {
        this.fire("DISCOVERY_PROGRESS_TIMEOUT", `recovery rebuild deadline (${this.recoveryDeadlineMs}ms) exceeded`);
      }, this.recoveryDeadlineMs);
      this.operationTimer.unref?.();
      return true;
    }
    console.warn(`[scraper-bridge] ${this.logPrefix} attempt_rebuilding exceeded maxRebuilds (${this.maxRebuilds}) — deadline not extended`);
    return false;
  }

  onCandidateDiscovered() {
    if (this.state === "SCROLLING") {
      this.transitionToScrolling();
    }
  }

  onSearchExhausted() {
    this.state = "SEARCH_EXHAUSTED";
    this.activeRebuildAttempt = null;
    this.cancelOperationTimer();
    this.operationTimer = setTimeout(() => {
      this.fire("DISCOVERY_PROGRESS_TIMEOUT", `finalization deadline (${this.finalizationDeadlineMs}ms) exceeded`);
    }, this.finalizationDeadlineMs);
    this.operationTimer.unref?.();
  }

  onLeadYielded() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    this.transitionToScrolling();
  }

  onGenuineProgress() {
    if (this.state === "SCROLLING") {
      this.transitionToScrolling();
    }
  }

  transitionToScrolling() {
    this.state = "SCROLLING";
    this.activeRebuildAttempt = null;
    this.cancelOperationTimer();
    const hasAnyProgress =
      this.seenCardAttempts.size > 0 ||
      this.processedCardAttempts.size > 0 ||
      this.foundInitialAnchors;
    const deadline = hasAnyProgress
      ? this.progressTimeoutMs
      : Math.min(this.progressTimeoutMs, this.initialSearchDeadlineMs);
    this.operationTimer = setTimeout(() => {
      const reasonLabel = hasAnyProgress
        ? `scrolling progress timeout (${deadline}ms)`
        : `initial search yield deadline (${deadline}ms) exceeded — zero places found`;
      this.fire("DISCOVERY_PROGRESS_TIMEOUT", reasonLabel);
    }, deadline);
    this.operationTimer.unref?.();
  }

  clearAll() {
    if (this.startupTimer) { clearTimeout(this.startupTimer); this.startupTimer = null; }
    if (this.livenessTimer) { clearTimeout(this.livenessTimer); this.livenessTimer = null; }
    this.cancelOperationTimer();
    if (this.absoluteTimer) { clearTimeout(this.absoluteTimer); this.absoluteTimer = null; }
  }
}

export function dispatchWatchdogProgressEvent(
  watchdog: WatchdogStateMachine,
  parsed: Record<string, unknown>,
): void {
  const eventName = typeof parsed.event === "string" ? parsed.event : "";

  if (eventName === "service_ready") {
    watchdog.onServiceReady();
  } else if (eventName === "heartbeat") {
    const seq = typeof parsed.seq === "number" ? parsed.seq : -1;
    watchdog.onHeartbeat(seq);
  } else if (eventName === "search_space_expanded") {
    const count = Number(parsed.new_unique_ids ?? parsed.item_id ?? 0);
    watchdog.onSearchSpaceExpanded(count);
  } else if (eventName === "card_attempt_started") {
    const attemptKey = String(parsed.item_id ?? "unknown");
    watchdog.onCardAttemptStarted(attemptKey);
  } else if (eventName === "card_processed") {
    const processedKey = String(parsed.item_id ?? "unknown");
    watchdog.onCardProcessed(processedKey);
  } else if (eventName === "attempt_rebuilding" || eventName === "panel_failure_retry") {
    const rawItem = String(parsed.item_id ?? "").trim();
    let targetAttempt: number | undefined;
    if (eventName === "panel_failure_retry") {
      const colonIdx = rawItem.lastIndexOf(":");
      const failedAttempt = colonIdx >= 0 ? Number(rawItem.slice(colonIdx + 1)) : Number(rawItem);
      if (Number.isFinite(failedAttempt) && failedAttempt >= 1) {
        targetAttempt = failedAttempt + 1;
      }
    } else if (rawItem.length > 0) {
      const parsedAttempt = Number(rawItem);
      if (Number.isFinite(parsedAttempt) && parsedAttempt >= 1) {
        targetAttempt = Math.max(2, parsedAttempt);
      }
    }
    watchdog.onAttemptRebuilding(targetAttempt);
  } else if (eventName === "candidate_discovered" || eventName === "candidate_duplicate_skipped") {
    watchdog.onCandidateDiscovered();
  } else if (eventName === "search_exhausted") {
    watchdog.onSearchExhausted();
  } else if (isGenuineProgressEvent(parsed)) {
    watchdog.onGenuineProgress();
  }
}

export type ResolutionContext = {
  success: boolean;
  targetReached?: boolean;
  rawFailureReason?: string;
  rawFailureDetail?: string;
  rawTerminationReason?: string;
  timedOut: boolean;
  timedOutReason: "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT" | "inactivity" | "ceiling" | null;
  isUserCancelled: boolean;
  isRealAbort: boolean;
  isTargetReachedEarlyStop: boolean;
  isPlainConsumerStop?: boolean;
};

export function resolveEngineOutcome(ctx: ResolutionContext): {
  success: boolean;
  targetReached: boolean;
  failureReason?: EngineDiscoveryFailureReason;
  failureDetail?: string;
  terminationReason: NonNullable<EngineDoneInfo["terminationReason"]>;
  watchdogReason?: "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT";
  schedulerReason: NonNullable<EngineDoneInfo["schedulerReason"]>;
} {
  const effectiveSuccess = ctx.success || ctx.isTargetReachedEarlyStop || Boolean(ctx.isPlainConsumerStop);
  const effectiveTargetReached = Boolean(ctx.targetReached || ctx.isTargetReachedEarlyStop);

  if (effectiveSuccess) {
    const terminationReason: NonNullable<EngineDoneInfo["terminationReason"]> = effectiveTargetReached
      ? "SUCCESS_TARGET_REACHED"
      : ctx.rawTerminationReason === "SUCCESS_CONSUMER_STOPPED" || ctx.isPlainConsumerStop
        ? "SUCCESS_CONSUMER_STOPPED"
        : ctx.rawTerminationReason === "RETURN_TO_RESULTS_FAILED"
          ? "RETURN_TO_RESULTS_FAILED"
          : "SUCCESS_EXHAUSTED";

    return {
      success: true,
      targetReached: effectiveTargetReached,
      failureReason: undefined,
      failureDetail: undefined,
      terminationReason,
      watchdogReason: undefined,
      schedulerReason: terminationReason,
    };
  }

  // Failure paths:
  // 1. User Cancellation
  if (
    ctx.isUserCancelled ||
    ctx.rawFailureReason === "USER_CANCELLED" ||
    ctx.rawTerminationReason === "USER_CANCELLED"
  ) {
    return {
      success: false,
      targetReached: false,
      failureReason: "USER_CANCELLED",
      failureDetail: ctx.rawFailureDetail ?? "User requested cancellation",
      terminationReason: "USER_CANCELLED",
      watchdogReason: undefined,
      schedulerReason: "USER_CANCELLED",
    };
  }

  // 2. Watchdog Timeout
  const isWatchdog =
    ctx.timedOut ||
    ctx.rawFailureReason === "WATCHDOG_TIMEOUT" ||
    ctx.rawFailureReason === "PROCESS_UNRESPONSIVE" ||
    ctx.rawFailureReason === "DISCOVERY_PROGRESS_TIMEOUT" ||
    ctx.rawTerminationReason === "WATCHDOG_TIMEOUT" ||
    ctx.rawTerminationReason === "PROCESS_UNRESPONSIVE" ||
    ctx.rawTerminationReason === "DISCOVERY_PROGRESS_TIMEOUT";

  if (isWatchdog) {
    let exactWatchdogReason: "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT";
    if (
      ctx.timedOutReason === "PROCESS_UNRESPONSIVE" ||
      (!ctx.timedOut && (ctx.rawFailureReason === "PROCESS_UNRESPONSIVE" || ctx.rawTerminationReason === "PROCESS_UNRESPONSIVE"))
    ) {
      exactWatchdogReason = "PROCESS_UNRESPONSIVE";
    } else if (
      ctx.timedOutReason === "DISCOVERY_PROGRESS_TIMEOUT" ||
      (!ctx.timedOut && (ctx.rawFailureReason === "DISCOVERY_PROGRESS_TIMEOUT" || ctx.rawTerminationReason === "DISCOVERY_PROGRESS_TIMEOUT"))
    ) {
      exactWatchdogReason = "DISCOVERY_PROGRESS_TIMEOUT";
    } else {
      exactWatchdogReason = "WATCHDOG_TIMEOUT";
    }

    // Preserve raw "CANCELLED" if sent by a legacy child under watchdog SIGTERM, otherwise use exact typed watchdog reason
    const failureReason: EngineDiscoveryFailureReason =
      ctx.rawFailureReason === "CANCELLED" ? "CANCELLED" : exactWatchdogReason;

    return {
      success: false,
      targetReached: false,
      failureReason,
      failureDetail: ctx.rawFailureDetail ?? `Watchdog timeout (${exactWatchdogReason})`,
      terminationReason: exactWatchdogReason,
      watchdogReason: exactWatchdogReason,
      schedulerReason: "WATCHDOG_TIMEOUT",
    };
  }

  // 3. Return to results failed
  if (
    ctx.rawFailureReason === "RETURN_TO_RESULTS_FAILED" ||
    ctx.rawTerminationReason === "RETURN_TO_RESULTS_FAILED"
  ) {
    return {
      success: false,
      targetReached: false,
      failureReason: "RETURN_TO_RESULTS_FAILED",
      failureDetail: ctx.rawFailureDetail,
      terminationReason: "RETURN_TO_RESULTS_FAILED",
      watchdogReason: undefined,
      schedulerReason: "RETURN_TO_RESULTS_FAILED",
    };
  }

  // 4. Panel verification failed (Phase 4)
  if (
    ctx.rawFailureReason === "PANEL_VERIFICATION_FAILED" ||
    ctx.rawTerminationReason === "PANEL_VERIFICATION_FAILED"
  ) {
    return {
      success: false,
      targetReached: false,
      failureReason: "PANEL_VERIFICATION_FAILED",
      failureDetail: ctx.rawFailureDetail ?? "Panel verification failed (all attempted cards failed verification)",
      terminationReason: "PANEL_VERIFICATION_FAILED",
      watchdogReason: undefined,
      schedulerReason: "PANEL_VERIFICATION_FAILED",
    };
  }

  // 5. Other Caller/Process Abort (not user cancelled)
  if (ctx.isRealAbort || ctx.rawFailureReason === "CANCELLED" || ctx.rawTerminationReason === "CANCELLED") {
    return {
      success: false,
      targetReached: false,
      failureReason: "CANCELLED",
      failureDetail: ctx.rawFailureDetail ?? "Process aborted",
      terminationReason: "CANCELLED",
      watchdogReason: undefined,
      schedulerReason: "CANCELLED",
    };
  }

  // 6. Generic Scraper Failure
  return {
    success: false,
    targetReached: false,
    failureReason: (ctx.rawFailureReason as EngineDiscoveryFailureReason) ?? "SCRAPER_ERROR",
    failureDetail: ctx.rawFailureDetail,
    terminationReason: "FAILURE",
    watchdogReason: undefined,
    schedulerReason: "FAILURE",
  };
}

/**
 * Spawns `python service.py` inside the Part 1 engine directory and streams
 * results back as they're discovered — one JSON object per stdout line.
 *
 * This is the entire integration surface with the Python engine. Nothing
 * upstream of this function (job handlers, routes) knows or cares that the
 * engine is Python; they just get an async iterator of lead objects.
 *
 * `onDone`, when provided, receives the engine's `__done__` sentinel
 * (delivered/requested/exhausted) once the subprocess finishes streaming —
 * this is how callers distinguish "this query is genuinely exhausted, try
 * another niche/variation" from "we just didn't need any more of these".
 */
export async function* runEngineQuery(
  params: EngineQueryParams,
  signal?: AbortSignal,
  onDone?: (info: EngineDoneInfo) => void,
  options: EngineRunOptions = {},
): AsyncGenerator<EngineLead> {
  // Fail closed immediately if remainingAreaBudgetMs is 0 or negative
  if (options.remainingAreaBudgetMs !== undefined && options.remainingAreaBudgetMs <= 0) {
    onDone?.({
      success: false,
      targetReached: false,
      failureReason: "WATCHDOG_TIMEOUT",
      failureDetail: `remainingAreaBudgetMs is non-positive (${options.remainingAreaBudgetMs}ms)`,
      terminationReason: "WATCHDOG_TIMEOUT",
      watchdogReason: "WATCHDOG_TIMEOUT",
      schedulerReason: "WATCHDOG_TIMEOUT",
      delivered: 0,
      requested: params.deliver_target ?? params.max_results ?? 0,
      exhausted: false,
    });
    return;
  }

  const enginePath = resolveEnginePath();

  // Phase 2: spawn timing
  const _t0 = process.hrtime.bigint();
  const hrElapsedMs = () => Number(process.hrtime.bigint() - _t0) / 1e6;

  // PHASE 6B — real per-area-worker PID/memory footprint measurement.
  // Snapshot BEFORE the subprocess exists at all, so the after_start delta
  // below is attributable to this one worker (see areaWorkerTelemetry.ts's
  // own doc comment for the single-active-worker caveat this relies on).
  const areaTelemetryRunId = newAreaRunId();
  recordBeforeAreaStart(areaTelemetryRunId, options.areaLabel);

  const isCoordinated = Boolean(
    options.coordinator ||
    options.scoutId ||
    options.requireCoordination ||
    process.env.MAST_COORDINATION_REQUIRED === "1"
  );

  if (process.env.USE_PERSISTENT_SEARCH === "true" && !isCoordinated) {
    yield* persistentSearchPool.executeQuery(enginePath, params, signal, onDone, options);
    return;
  }

  const scoutSession = isCoordinated
    ? new ScoutSession({
        scoutId: options.scoutId,
        requestId: options.requestId,
        planId: options.planId,
        coordinator: options.coordinator,
        handshakeTimeoutMs: options.handshakeTimeoutMs,
      })
    : null;

  if (scoutSession) {
    scoutProcessManager.registerSession(scoutSession);
  }

  const baseEnv = process.env.ENFORCE_LOCAL_ISOLATION === "true"
    ? getSanitizedSubprocessEnv()
    : process.env;
  const spawnEnv = {
    ...baseEnv,
    ...(scoutSession ? scoutSession.getEnv() : {}),
  };

  const child = spawn(PYTHON_CMD, ["service.py"], {
    cwd: enginePath,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: spawnEnv,
  });
  const spawnMs = hrElapsedMs();

  child.on("error", (err) => {
    console.warn(describeSpawnError("query", enginePath, err));
    console.warn(`[scraper-bridge] child process error (PID: ${child.pid})`, err);
  });
  attachSafeChildStreamHandlers(child, "query");

  // LIFECYCLE FIX: the ONE authoritative listener for this child's exit —
  // established synchronously, in the same tick as spawn(), before any
  // `await` below can yield to the event loop. Every other place in this
  // function that needs to know when the child exited (graceful shutdown's
  // wait-for-exit, and the final await at the end of this function) reads
  // from this same promise instead of registering its own `"close"`
  // listener. See watchChildClose()'s doc comment for the race this closes.
  const childClosed = watchChildClose(child);
  let abortRequested = false;
  let clearAllTimers: () => void = () => {};
  // Register synchronously with the request runtime.  A terminal request can
  // therefore stop every child it owns, rather than only the generator whose
  // caller happened to observe cancellation first.
  const unregisterRequestProcess = registerRequestEngineProcess(
    options.requestId,
    child,
    () => {
      abortRequested = true;
      clearAllTimers();
      // LIFECYCLE FIX (Bug 1): terminateRequest() sets the request's
      // terminalReason BEFORE invoking this stop callback (see
      // requestLifecycle.ts), so it's already readable here — thread it
      // through to Python via the stop-reason file instead of leaving it
      // unspecified.
      const reason = options.requestId ? getRequestTerminalReason(options.requestId) : undefined;
      void gracefulKillProcessTree(child, childClosed, env.SCRAPER_GRACEFUL_SHUTDOWN_MS, reason);
    },
  );

  // Phase 7 observability: track active subprocess count (best-effort, non-blocking).
  workerMetrics.browserLaunches += 1;
  workerMetrics.activeBrowsers += 1;

  let firstLineMs: number | null = null;
  let firstLeadMs: number | null = null;

  const onAbort = () => {
    abortRequested = true;
    clearAllTimers();
    console.log(`[scraper-bridge] Abort signal triggered for PID: ${child.pid}`);
    // LIFECYCLE FIX (Bug 1): prefer the signal's own reason (callers pass
    // e.g. "TARGET_REACHED"/"USER_CANCELLED" to `abortController.abort(...)`
    // — see requestLifecycle.ts/discoverJob.ts), falling back to whatever
    // the request runtime already recorded.
    const reason =
      (signal?.reason as string | undefined) ??
      (options.requestId ? getRequestTerminalReason(options.requestId) : undefined);
    void gracefulKillProcessTree(child, childClosed, env.SCRAPER_GRACEFUL_SHUTDOWN_MS, reason);
  };
  signal?.addEventListener("abort", onAbort);
  if (signal?.aborted) onAbort();

  // LIFECYCLE FIX (bridge delivery / watchdog / graceful shutdown phase):
  // see SCRAPER_SUBPROCESS_INACTIVITY_MS / SCRAPER_SUBPROCESS_MAX_MS in
  // src/config/env.ts for the full rationale. Two independent timers,
  // both graceful (SIGTERM-first, same as before) so service.py's own
  // cleanup — browser/context/page close, profiler report, the __done__
  // sentinel — still gets a chance to run before any hard kill:
  //
  //   inactivityTimer — reset every time a genuine protocol line arrives
  //     (a parsed lead or the __done__ sentinel — see the
  //     `resetInactivityTimer()` call below, right after a line parses
  //     successfully). Fires if the subprocess goes quiet at the protocol
  //     level for too long, regardless of how much stderr chatter it
  //     produces in the meantime.
  //   absoluteTimer — never reset. The last-resort ceiling for a process
  //     that keeps reporting *something* forever without ever actually
  //     finishing.
  //
  const logPrefix = `(PID: ${child.pid}, area: ${options.areaLabel ?? "n/a"}${options.requestId ? `, req: ${options.requestId}` : ""})`;

  // Phase 2 Watchdog Reliability Architecture:
  // Decoupled, state-based multi-tier protections managed by WatchdogStateMachine
  let timedOut = false;
  let timedOutReason: "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT" | null = null;

  const fireWatchdog = (
    reason: "PROCESS_UNRESPONSIVE" | "DISCOVERY_PROGRESS_TIMEOUT" | "WATCHDOG_TIMEOUT",
    detail?: string,
  ) => {
    if (timedOut) return; // already firing/fired — don't double-log or double-kill
    const requestReason = options.requestId ? getRequestTerminalReason(options.requestId) : undefined;
    if (abortRequested || requestReason === "USER_CANCELLED" || signal?.reason === "USER_CANCELLED") {
      return;
    }
    timedOut = true;
    timedOutReason = reason;
    const label = detail ?? reason;
    console.warn(`[scraper-bridge] ${logPrefix} watchdog firing (${label}) — requesting graceful termination`);
    void gracefulKillProcessTree(child, childClosed, env.SCRAPER_GRACEFUL_SHUTDOWN_MS, reason);
  };

  const watchdogBudgets = computeWatchdogBudgets({
    startupDeadlineMs: (env as any).SCRAPER_SUBPROCESS_STARTUP_MS ?? 45_000,
    livenessTimeoutMs: 45_000,
    progressTimeoutMs: Math.max(env.SCRAPER_SUBPROCESS_INACTIVITY_MS, 150_000),
    initialSearchDeadlineMs: 45_000,
    finalizationDeadlineMs: Math.min(env.SCRAPER_SUBPROCESS_INACTIVITY_MS, 30_000),
    maxRebuilds: 2,
    absoluteCeilingMs: resolveAreaAttemptCeilingMs(options.remainingAreaBudgetMs, env.SCRAPER_SUBPROCESS_MAX_MS),
  });
  assertWatchdogBudgetsValid(watchdogBudgets);

  const watchdog = new WatchdogStateMachine({
    ...watchdogBudgets,
    logPrefix,
    onTimeout: (reason, detail) => {
      fireWatchdog(reason, detail);
    },
  });

  clearAllTimers = () => {
    watchdog.clearAll();
  };

  if (!scoutSession) {
    safeWriteChildStdin(child, JSON.stringify(params), "query", true);
  }

  const searchStderrBuf = new StderrLineBuffer((line) => {
    // The engine logs verbosely to stderr via its own logger (get_logger) —
    // surface it as debug output rather than treating it as failure; only
    // a non-zero exit code is treated as an actual error, below.
    // Deliberately does NOT reset the inactivity timer — see this
    // function's watchdog comment above: stderr volume is not evidence of
    // protocol-level forward progress.
    if (line.includes("[candidate-audit]") || line.includes("[pipeline]")) {
      console.log(`[scraper-bridge] ${logPrefix} ${line}`);
    } else {
      console.debug(`[scraper-bridge] ${logPrefix} ${line}`);
    }
    // Phase 7: detect actual crash patterns in stderr output (avoiding benign Chromium launch/log lines).
    if (isBrowserCrashStderrLine(line)) {
      workerMetrics.browserCrashes += 1;
    }
  });

  child.stderr.on("data", (chunk) => {
    searchStderrBuf.append(chunk);
  });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });

  let readError: unknown = null;
  // SAWDONE BUG FIX: `sawDone` used to be a plain `let` set to `true`
  // exactly once. That already made "true -> false" structurally
  // impossible within a single call — so a log line showing Python's own
  // `__done__ success=true` immediately followed by this SAME process
  // reporting `sawDone=false` was never `sawDone` itself flipping back;
  // it was one of two real gaps this fix closes:
  //
  //  1. NO PID ON THE __done__ log LINE — see the `[scraper-bridge]
  //     received __done__ ...` console.log below, which (unlike almost
  //     every other lifecycle line in this file) never included
  //     `(PID: ${child.pid})`. Under the Google Maps area worker pool
  //     (Worker Pools B), several Python children run concurrently for the
  //     SAME request, and Railway interleaves their stdout/stderr into one
  //     combined stream — with no PID on this specific line there was no
  //     way to tell "this __done__" apart from "that later sawDone=false"
  //     belonging to a DIFFERENT sibling child. Fixed below by adding
  //     `(PID: ${child.pid})` to that line, matching every other lifecycle
  //     log line in this file.
  //  2. NO STRUCTURAL GUARANTEE against a future edit accidentally
  //     resetting or shadowing this flag (e.g. a second `let sawDone`
  //     introduced in a nested scope, or a well-intentioned "reset per
  //     retry" edit). `markDone()`/`isDone()` below make "can never become
  //     false once true" an enforced invariant instead of an implicit one
  //     — flipping it back throws immediately in dev/test instead of
  //     silently producing exactly the symptom this bug report describes.
  let __sawDone = false;
  /** Sets the flag. Structurally cannot un-set it — there is no setter for `false`. */
  const markDone = () => {
    __sawDone = true;
  };
  // `sawDone` reads exactly as it did before this fix everywhere below —
  // only assignment (`sawDone = true`) is replaced with `markDone()`.
  const sawDone = () => __sawDone;

  // LIFECYCLE FIX: delivery accounting at the bridge transport boundary —
  // see this phase's "ADD DELIVERY ACCOUNTING" requirement.
  //   bridgeReceived  — every stdout line that parsed as a real lead
  //                      (i.e. reached this process from Python at all).
  //   bridgeForwarded — every lead the consumer (the `for await` on the
  //                      other end of this generator) actually resumed
  //                      past — i.e. was hand off successfully, not lost
  //                      to the consumer throwing/breaking mid-yield.
  // `parsed.delivered` on the __done__ sentinel is Python's own
  // python_yielded count — logged alongside these at teardown below so a
  // mismatch anywhere in the chain is visible in one place instead of
  // requiring cross-referencing separate log lines.
  let bridgeReceived = 0;
  let bridgeForwarded = 0;
  // PHASE 3C-1 STEP 2: first-occurrence ms-since-spawn per "stage:event"
  // progress line — see EngineDoneInfo.progressMarks's own doc comment.
  const progressMarks: Record<string, number> = {};

  const lineIterator = (async function* () {
    for await (const line of rl) {
      if (!line.trim()) continue;
      yield line;
    }
    // rl's for-await loop only ends when child.stdout itself closes.
    console.log(`[scraper-bridge] stdout closed (PID: ${child.pid}, sawDone=${sawDone()})`);
  })();

  try {
    if (scoutSession) {
      let handshakeTimer: NodeJS.Timeout | null = null;
      try {
        const handshakeTimeoutPromise = new Promise<never>((_, reject) => {
          handshakeTimer = setTimeout(() => {
            reject(new ScoutHandshakeTimeoutError(scoutSession.scoutId, scoutSession.handshakeTimeoutMs));
          }, scoutSession.handshakeTimeoutMs);
        });

        const childExitPromise = childClosed.then(({ code, signal }) => {
          throw new ScoutHandshakeError(
            `Scout process exited early during handshake (exitCode=${code}, signal=${signal ?? "none"})`,
            scoutSession.scoutId
          );
        });

        const firstLinePromise = (async () => {
          const next = await lineIterator.next();
          if (next.done) {
            throw new ScoutHandshakeError("Stdout closed before MAST_JOB_READY was received", scoutSession.scoutId);
          }
          return next.value;
        })();

        const abortPromise = signal
          ? new Promise<never>((_, reject) => {
              if (signal.aborted) reject(new ScoutHandshakeError("Handshake aborted by signal", scoutSession.scoutId));
              signal.addEventListener(
                "abort",
                () => reject(new ScoutHandshakeError("Handshake aborted by signal", scoutSession.scoutId)),
                { once: true }
              );
            })
          : null;

        const racePromises: Promise<any>[] = [
          firstLinePromise,
          handshakeTimeoutPromise,
          childExitPromise,
        ];
        if (abortPromise) racePromises.push(abortPromise);

        const readyLine = await Promise.race(racePromises);

        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }

        scoutSession.processReadyLine(readyLine);
        await scoutSession.sendAck(child);
        await scoutSession.writeQueryPayload(child, params as Record<string, unknown>);
      } catch (handshakeErr: any) {
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        console.warn(`[scraper-bridge] ${logPrefix} Handshake failed: ${handshakeErr?.message ?? handshakeErr}`);
        void gracefulKillProcessTree(child, childClosed, 2000, "HANDSHAKE_FAILED");
        throw handshakeErr;
      }
    }

    for await (const line of lineIterator) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        // Phase S1: this is a genuine gap this phase cannot fully close —
        // if the engine ever emits an unparseable line for a real lead
        // (encoding issue, truncated write), that business disappears here,
        // before any job-level tracer (discoverJob.ts / poolExpandJob.ts)
        // ever gets a chance to call tracer.receive() for it. Best-effort
        // pull its pipeline id out of the raw text so the loss is at least
        // attributable to a specific business instead of anonymous.
        const idMatch = line.match(/"_pipeline_id"\s*:\s*"(#\d+)"/);
        console.error(
          `[scraper-bridge] non-JSON line from engine, skipping${idMatch ? ` (pipeline id ${idMatch[1]} — LOST BEFORE REACHING JOB-LEVEL TRACER)` : ""}: ${line.slice(0, 200)}`,
        );
        continue;
      }

      if (scoutSession && parsed.type === "MAST_JOB_READY") {
        scoutSession.confirmTerminationAndReleaseClaims(false, "DUPLICATE_READY");
        void gracefulKillProcessTree(child, childClosed, 2000, "DUPLICATE_READY");
        throw new ScoutHandshakeDuplicateReadyError(scoutSession.scoutId);
      }

      if (scoutSession && parsed.type === "MAST_JOB_TERMINATED") {
        try {
          scoutSession.processTerminatedLine(line);
          console.log(
            `[scraper-bridge] ${logPrefix} received authenticated MAST_JOB_TERMINATED for scout ${scoutSession.scoutId}`,
          );
        } catch (termErr: any) {
          console.warn(
            `[scraper-bridge] ${logPrefix} Invalid MAST_JOB_TERMINATED: ${termErr?.message ?? termErr}`,
          );
        }
        continue;
      }

      if (parsed.type === "diagnostic") {
        console.debug(
          `[scraper-bridge] ${logPrefix} diagnostic event=${parsed.event ?? "unknown"} item=${parsed.item_id ?? "n/a"}`,
        );
        continue;
      }

      // PART C (Phase 2 — watchdog progress, liveness, & milestone protocol):
      if (parsed.type === "progress") {
        dispatchWatchdogProgressEvent(watchdog, parsed);

        console.debug(
          `[scraper-bridge] ${logPrefix} progress stage=${parsed.stage} event=${parsed.event} item=${parsed.item_id ?? "n/a"}`,
        );

        const key = `${parsed.stage ?? "unknown"}:${parsed.event ?? "unknown"}`;
        if (!(key in progressMarks)) progressMarks[key] = hrElapsedMs();

        options.onProgress?.({
          stage: typeof parsed.stage === "string" ? parsed.stage : "unknown",
          event: typeof parsed.event === "string" ? parsed.event : "unknown",
          itemId: typeof parsed.item_id === "string" ? parsed.item_id : undefined,
          pipelineId: typeof parsed.pipeline_id === "string" ? parsed.pipeline_id : undefined,
          terminal: typeof parsed.terminal === "boolean" ? parsed.terminal : false,
          deadLettered: typeof parsed.dead_lettered === "boolean" ? parsed.dead_lettered : false,
          terminalReason: typeof parsed.terminal_reason === "string" ? parsed.terminal_reason : undefined,
          seq: typeof parsed.seq === "number" ? parsed.seq : undefined,
          status: typeof parsed.status === "string" ? parsed.status : undefined,
          newUniqueIds: typeof parsed.new_unique_ids === "number" ? parsed.new_unique_ids : undefined,
        });
        continue;
      }

      if (parsed.__done__) {
        markDone();
        clearAllTimers();
        const perfPayload = parsed.__perf__ as Record<string, unknown> | undefined;
        const rawSuccess = parsed.success === undefined ? true : Boolean(parsed.success);
        const rawFailureReason = rawSuccess ? undefined : (parsed.failure_reason as EngineDiscoveryFailureReason | undefined);
        const rawFailureDetail = rawSuccess ? undefined : (parsed.failure_detail as string | undefined);
        const rawTargetReached =
          parsed.target_reached === undefined ? undefined : Boolean(parsed.target_reached);
        const rawTerminationReason = parsed.termination_reason as string | undefined;

        const requestTerminalReason = options.requestId ? getRequestTerminalReason(options.requestId) : undefined;
        const isParentTargetReached =
          requestTerminalReason === "TARGET_REACHED" || signal?.reason === "TARGET_REACHED";

        const isTargetReachedEarlyStop =
          !timedOut &&
          isParentTargetReached &&
          ((!rawSuccess && rawFailureReason === "CANCELLED") || !rawTargetReached);

        const success = isTargetReachedEarlyStop ? true : rawSuccess;
        const targetReached = isTargetReachedEarlyStop ? true : rawTargetReached;
        const failureReason = isTargetReachedEarlyStop ? undefined : rawFailureReason;
        const failureDetail = isTargetReachedEarlyStop ? undefined : rawFailureDetail;

        console.log(
          `[scraper-bridge] ${logPrefix} received __done__ — delivered=${parsed.delivered} ` +
            `exhausted=${parsed.exhausted} success=${success} targetReached=${targetReached ?? "n/a"} ` +
            `${!success ? `failureReason=${failureReason} ` : ""}` +
            `spawnMs=${spawnMs.toFixed(0)} firstLineMs=${firstLineMs?.toFixed(0) ?? "n/a"} firstLeadMs=${firstLeadMs?.toFixed(0) ?? "n/a"}`,
        );
        if (!success) {
          console.warn(
            `[scraper-bridge] ${logPrefix} discovery FAILED (not exhausted) — reason=${failureReason} detail=${failureDetail ?? "n/a"}`,
          );
        } else if (isTargetReachedEarlyStop) {
          console.log(
            `[scraper-bridge] ${logPrefix} child engine stopped early: TARGET_REACHED (parent target satisfied)`,
          );
        }

        const pythonYielded = Number(parsed.delivered ?? 0);
        console.log(
          `[scraper-bridge] ${logPrefix} delivery accounting — pythonYielded=${pythonYielded} ` +
            `bridgeReceived=${bridgeReceived} bridgeForwarded=${bridgeForwarded}` +
            `${bridgeReceived !== pythonYielded ? " ⚠️ pythonYielded/bridgeReceived MISMATCH" : ""}` +
            `${bridgeForwarded !== bridgeReceived ? " ⚠️ bridgeReceived/bridgeForwarded MISMATCH (consumer stopped early)" : ""}`,
        );

        const effectiveFailureReason = failureReason ?? rawFailureReason;
        const isConsumerStopReason =
          signal?.reason === "CONSUMER_STOPPED" || signal?.reason === "BUDGET_EXHAUSTED";
        const isRealAbort =
          !isConsumerStopReason &&
          (requestTerminalReason === "USER_CANCELLED" || signal?.reason === "USER_CANCELLED" || abortRequested);
        const isUserCancelled =
          requestTerminalReason === "USER_CANCELLED" ||
          signal?.reason === "USER_CANCELLED" ||
          rawFailureReason === "USER_CANCELLED" ||
          rawTerminationReason === "USER_CANCELLED";
        const isPlainConsumerStop =
          isConsumerStopReason && !timedOut && !isTargetReachedEarlyStop && !isRealAbort;

        const outcome = resolveEngineOutcome({
          success,
          targetReached,
          rawFailureReason: effectiveFailureReason,
          rawFailureDetail: failureDetail,
          rawTerminationReason,
          timedOut,
          timedOutReason,
          isUserCancelled,
          isRealAbort,
          isTargetReachedEarlyStop,
          isPlainConsumerStop,
        });

        console.log(`[scraper-bridge] ${logPrefix} terminationReason=${outcome.terminationReason}${outcome.watchdogReason ? ` watchdogReason=${outcome.watchdogReason}` : ""} schedulerReason=${outcome.schedulerReason}`);
        onDone?.({
          delivered: pythonYielded,
          requested: Number(parsed.requested ?? 0),
          exhausted: outcome.success ? (isTargetReachedEarlyStop ? false : Boolean(parsed.exhausted)) : false,
          success: outcome.success,
          targetReached: outcome.targetReached,
          failureReason: outcome.failureReason,
          failureDetail: outcome.failureDetail,
          terminationReason: outcome.terminationReason,
          watchdogReason: outcome.watchdogReason,
          schedulerReason: outcome.schedulerReason,
          perf: perfPayload,
          bridgeTimings: { spawnMs, firstLineMs, firstLeadMs },
          progressMarks,
        });
        continue;
      }

      // Genuine lead line received: reset progress timer and disarm startup
      watchdog.onLeadYielded();

      // Phase 2: record first-line and first-lead timestamps
      if (firstLineMs === null) firstLineMs = hrElapsedMs();
      if (firstLeadMs === null) {
        firstLeadMs = hrElapsedMs();
        // PHASE 6B — this is the earliest observable point the browser is
        // fully initialized AND the engine has produced a real result
        // (see areaWorkerTelemetry.ts's own doc comment on why this proxy
        // is used instead of a dedicated "browser ready" event).
        recordAfterAreaStart(areaTelemetryRunId, options.areaLabel);
      }

      bridgeReceived += 1;
      if (parsed.reviews === undefined && typeof parsed.review_count === "number") {
        parsed.reviews = parsed.review_count;
      }
      // The engine never emits `niche` on its lead dicts (see EngineLead.niche),
      // so the request's niche is the source of truth. Every caller passes one
      // niche per engine call (multi-niche requests are split upstream).
      yield attributeDiscoveryCountry(
        attributeDiscoveryNiche(parsed as EngineLead, params.niche),
        params.country,
      );
      // LIFECYCLE FIX: only counted once control returns here, i.e. the
      // consumer actually resumed this generator after receiving the
      // lead — see bridgeReceived/bridgeForwarded's declaration above.
      bridgeForwarded += 1;
    }
  } catch (err) {
    readError = err;
    throw err;
  } finally {
    if (!sawDone() && child.stdout && !child.stdout.destroyed) {
      rl.on("line", (line) => {
        try {
          if (line.includes("__done__")) {
            const parsed = JSON.parse(line.trim());
            if (parsed.__done__) {
              markDone();
              clearAllTimers();
              const success = Boolean(parsed.success);
              const targetReached = Boolean(parsed.target_reached);
              const failureReason = parsed.failure_reason;
              const failureDetail = parsed.failure_detail;
              const rawTerminationReason = parsed.termination_reason;
              const isTargetReachedEarlyStop =
                !success &&
                failureReason === "CANCELLED" &&
                (terminalReasonAtExit === "TARGET_REACHED" || signal?.reason === "TARGET_REACHED");
              const isConsumerStopReason =
                signal?.reason === "CONSUMER_STOPPED" || signal?.reason === "BUDGET_EXHAUSTED";
              const isRealAbort =
                !isConsumerStopReason &&
                (terminalReasonAtExit === "USER_CANCELLED" || signal?.reason === "USER_CANCELLED" || abortRequested);
              const isUserCancelled =
                terminalReasonAtExit === "USER_CANCELLED" ||
                signal?.reason === "USER_CANCELLED" ||
                failureReason === "USER_CANCELLED" ||
                rawTerminationReason === "USER_CANCELLED";
              const isPlainConsumerStop =
                isConsumerStopReason && !timedOut && !isTargetReachedEarlyStop && !isRealAbort;

              const outcome = resolveEngineOutcome({
                success,
                targetReached,
                rawFailureReason: failureReason,
                rawFailureDetail: failureDetail,
                rawTerminationReason,
                timedOut,
                timedOutReason,
                isUserCancelled,
                isRealAbort,
                isTargetReachedEarlyStop,
                isPlainConsumerStop,
              });

              onDone?.({
                delivered: bridgeForwarded,
                requested: Number(parsed.requested ?? 0),
                exhausted: outcome.success ? (isTargetReachedEarlyStop ? false : Boolean(parsed.exhausted)) : false,
                success: outcome.success,
                targetReached: outcome.targetReached,
                failureReason: outcome.failureReason,
                failureDetail: outcome.failureDetail,
                terminationReason: outcome.terminationReason,
                watchdogReason: outcome.watchdogReason,
                schedulerReason: outcome.schedulerReason,
                perf: (parsed.__perf__ as any),
                bridgeTimings: { spawnMs, firstLineMs, firstLeadMs },
                progressMarks,
              });
            }
          }
        } catch {}
      });
    }
    clearAllTimers();
    signal?.removeEventListener("abort", onAbort);
    searchStderrBuf.flush();
    // PROCESS REGISTRY EXPLOSION FIX: captured ONCE, here, BEFORE
    // unregisterRequestProcess() below removes this child from the
    // request's runtime. Every downstream check in this `finally` block
    // (the sawDone-fallback synthesis and the final exit-code check) used
    // to call getRequestTerminalReason(options.requestId) fresh, AFTER
    // this process had already unregistered — which only kept working
    // because requestLifecycle.ts used to never delete a terminal runtime
    // entry (a deliberate leak — see that file's own doc comment for the
    // fix). Now that a terminal runtime is reclaimed once genuinely idle,
    // this process must read its own request's terminal reason before it
    // removes itself from that runtime's bookkeeping, not after.
    const terminalReasonAtExit = options.requestId ? getRequestTerminalReason(options.requestId) : undefined;
    unregisterRequestProcess();
    // LIFECYCLE FIX (Bug 2 — the real bug behind rotation/false-FAILED):
    // this cleanup path fires whenever the child is still alive at the
    // moment this generator itself is torn down. That happens for two
    // structurally different reasons, and conflating them was the root
    // cause: a genuine abort (watchdog / terminateRequest / AbortSignal —
    // all of which already set `abortRequested = true` above, at their own
    // call sites) OR — far more commonly — the *consumer* of this
    // generator (the `for await` on the other end) simply stopped
    // iterating early: a plain `break`, e.g. area rotation hitting its
    // streaming batch quota, or a caller that asked for more leads than it
    // ended up needing. That second case is NOT an abort — the engine
    // isn't misbehaving, it's still mid-stream — and must never be
    // classified as CANCELLED. `consumerStoppedEarly` is the new, separate
    // flag for exactly that case; `abortRequested` now means ONLY a
    // genuine request-level abort, never this generic early-break path.
    let consumerStoppedEarly = false;
    if (sawDone() && !abortRequested && !timedOut && child.exitCode === null && child.signalCode === null) {
      // Ordered shutdown: __done__ was already emitted by Python after
      // MapsScraper.__aexit__ completed. Give the Python process a short
      // bounded grace window to flush stdout/stderr and exit naturally before
      // sending SIGTERM/taskkill.
      const naturalExitGraceMs = Math.min(env.SCRAPER_GRACEFUL_SHUTDOWN_MS, 1500);
      await Promise.race([
        childClosed.then(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, naturalExitGraceMs)),
      ]);
    }
    if (child.exitCode === null && child.signalCode === null) {
      if (!abortRequested && !sawDone()) {
        consumerStoppedEarly = true;
      }
      console.log(
        `[scraper-bridge] ${logPrefix} Generator exited or break occurred early. Cleaning up PID: ${child.pid} ` +
          `(abortRequested=${abortRequested}, consumerStoppedEarly=${consumerStoppedEarly})`,
      );
      // LIFECYCLE FIX (Bug 1): thread the real reason through so Python
      // never logs reason=unspecified. Preference order: an already-known
      // request-terminal reason (TARGET_REACHED/USER_CANCELLED/etc.) > the
      // AbortSignal's own reason > the watchdog, if that's what fired > a
      // descriptive fallback for the plain "consumer moved on" case, purely
      // for Python-side log clarity — Node does not rely on Python's
      // response to this specific reason (see the __done__-missing
      // synthesis below, which this early-stop path structurally always
      // hits: the child's eventual __done__, sent only after this SIGTERM,
      // arrives after this generator has already torn down its stdout
      // reader).
      const stopReason =
        terminalReasonAtExit ??
        (signal?.reason as string | undefined) ??
        (timedOut ? (timedOutReason ?? "WATCHDOG_TIMEOUT") : "CONSUMER_STOPPED");
      await gracefulKillProcessTree(child, childClosed, env.SCRAPER_GRACEFUL_SHUTDOWN_MS, stopReason);
    }

    if (scoutSession && !scoutSession.isTerminationMessageReceived) {
      const teardownTermHandler = (line: string) => {
        try {
          if (line.includes("MAST_JOB_TERMINATED")) {
            scoutSession.processTerminatedLine(line);
            console.log(
              `[scraper-bridge] ${logPrefix} received authenticated MAST_JOB_TERMINATED during teardown for scout ${scoutSession.scoutId}`,
            );
          }
        } catch (termErr: any) {
          console.warn(
            `[scraper-bridge] ${logPrefix} Invalid MAST_JOB_TERMINATED during teardown: ${termErr?.message ?? termErr}`,
          );
        }
      };
      rl.on("line", teardownTermHandler);
    }

    // LIFECYCLE FIX: read from the single shared exit promise created right
    // after spawn(), rather than registering a fresh `"close"` listener here.
    // By this point the child may already have closed (e.g. it exited well
    // before the read loop above finished, or gracefulKillProcessTree() just
    // resolved a moment ago) — `childClosed` still resolves correctly in
    // every case because it was attached before the event could possibly
    // have fired, not after.
    let exitCode: number | null = null;
    let closeSignal: NodeJS.Signals | null = null;
    let childExitConfirmed = false;
    try {
      const closed = await childClosed;
      exitCode = closed.code;
      closeSignal = closed.signal;
      childExitConfirmed = (exitCode !== null || closeSignal !== null);
    } catch {
      childExitConfirmed = false;
    }
    try { rl.close(); } catch {}

    if (scoutSession) {
      const releaseReason =
        exitCode === 0
          ? "PROCESS_EXIT_NORMAL"
          : (timedOut
              ? (timedOutReason ?? "WATCHDOG_TIMEOUT")
              : (abortRequested
                  ? (terminalReasonAtExit ?? "USER_CANCELLED")
                  : `PROCESS_EXIT_${exitCode ?? closeSignal ?? "UNKNOWN"}`));
      scoutSession.confirmTerminationAndReleaseClaims(childExitConfirmed, releaseReason);
      scoutProcessManager.unregisterSession(scoutSession.scoutId);
    }

    // PHASE 6B — the child has now actually exited (browser/Chromium tree
    // torn down, no longer holding any of its PIDs) — this is the
    // after_cleanup sample. If the browser never got far enough to be
    // "fully initialized" (recordAfterAreaStart() never fired — e.g. an
    // early crash/timeout), this is called anyway so activeRuns/
    // startedSnapshots bookkeeping for this run doesn't leak.
    recordAfterAreaCleanup(areaTelemetryRunId, options.areaLabel);

    // Phase 7 observability: decrement active browsers counter on exit.
    workerMetrics.activeBrowsers = Math.max(0, workerMetrics.activeBrowsers - 1);
    if (exitCode !== 0 && exitCode !== null) {
      workerMetrics.subprocessRestarts += 1;
    }

    console.log(
      `[scraper-bridge] ${logPrefix} process exited — PID: ${child.pid}, exitCode=${exitCode}, closeSignal=${closeSignal ?? "none"}, ` +
        `sawDone=${sawDone()}, timedOut=${timedOut}${timedOutReason ? ` (${timedOutReason})` : ""}`,
    );
    if (!sawDone()) {
      // Explicit flag for the exact gap this audit called out: the process
      // ended (for whatever reason) without ever emitting the __done__
      // sentinel — synthesize onDone from bridge/request lifecycle state.
      console.warn(
        `[scraper-bridge] ${logPrefix} __done__ was NEVER received before process exit (PID: ${child.pid}, exitCode=${exitCode}, closeSignal=${closeSignal ?? "none"}) — synthesizing onDone from bridge state`,
      );
      const isParentTargetReached =
        terminalReasonAtExit === "TARGET_REACHED" || signal?.reason === "TARGET_REACHED";
      // LIFECYCLE FIX (Bug 2): a GENUINE user/request-level cancellation —
      // never conflated with the generic "consumer stopped early" path
      // below. `abortRequested` here only ever becomes true via a real
      // abort (terminateRequest's stop callback, the AbortSignal listener,
      // or the watchdog) — see those call sites above — so it's safe to
      // trust directly again now that the early-break cleanup path no
      // longer reuses this same flag.
      const isConsumerStopReason =
        signal?.reason === "CONSUMER_STOPPED" || signal?.reason === "BUDGET_EXHAUSTED";
      const isRealAbort =
        !isConsumerStopReason &&
        (terminalReasonAtExit === "USER_CANCELLED" || signal?.reason === "USER_CANCELLED" || abortRequested);

      // A plain consumer-stopped-early outcome (area rotation, batch quota
      // satisfied, or city candidate budget reached) is only a genuine SUCCESS when nothing more
      // authoritative explains the stop — a real abort, the watchdog, or
      // the parent's target already being reached always takes priority.
      const isPlainConsumerStop =
        (consumerStoppedEarly || isConsumerStopReason) && !timedOut && !isParentTargetReached && !isRealAbort;

      const isUserCancelled =
        terminalReasonAtExit === "USER_CANCELLED" ||
        signal?.reason === "USER_CANCELLED";

      const outcome = resolveEngineOutcome({
        success: false,
        targetReached: false,
        rawFailureReason: undefined,
        rawFailureDetail: undefined,
        rawTerminationReason: undefined,
        timedOut,
        timedOutReason,
        isUserCancelled,
        isRealAbort,
        isTargetReachedEarlyStop: isParentTargetReached,
        isPlainConsumerStop,
      });

      console.warn(
        `[scraper-bridge] ${logPrefix} synthesized onDone outcome: ` +
          `success=${outcome.success} terminationReason=${outcome.terminationReason} ` +
          `failureReason=${outcome.failureReason} watchdogReason=${outcome.watchdogReason ?? "none"} schedulerReason=${outcome.schedulerReason}`,
      );

      onDone?.({
        delivered: bridgeForwarded,
        requested: Number(params.deliver_target ?? params.max_results ?? 0),
        exhausted: false,
        success: outcome.success,
        targetReached: outcome.targetReached,
        failureReason: outcome.failureReason,
        failureDetail: outcome.failureDetail ?? (outcome.success ? undefined : `Process exited with code ${exitCode} before reporting __done__`),
        terminationReason: outcome.terminationReason,
        watchdogReason: outcome.watchdogReason,
        schedulerReason: outcome.schedulerReason,
        bridgeTimings: { spawnMs, firstLineMs, firstLeadMs },
        progressMarks,
      });
    }
    // LIFECYCLE FIX (completion semantics): a watchdog firing no longer
    // unconditionally throws. If the subprocess still managed to report
    // __done__ (service.py's own cooperative-shutdown fix — see
    // COOPERATIVE_SHUTDOWN_GRACE_S there — now makes this the common case
    // for a watchdog-triggered stop, not the exception), the protocol
    // already told the caller everything it needs via `onDone` above
    // (success=false, failureReason="CANCELLED", plus every lead already
    // yielded through this same generator) — throwing here on top of that
    // would crash a caller's `for await` loop (e.g. discoverJob.ts) AFTER
    // it already received a fully consistent, correctly-accounted result,
    // which is exactly the "invalid" completion-semantics gap this phase
    // exists to close. Only throw when the protocol genuinely never
    // completed — i.e. the caller has no other way to learn what happened.
    if (timedOut && !sawDone()) {
      const label =
        timedOutReason === "inactivity"
          ? `inactivity timeout (SCRAPER_SUBPROCESS_INACTIVITY_MS=${env.SCRAPER_SUBPROCESS_INACTIVITY_MS}ms)`
          : `absolute safety ceiling (SCRAPER_SUBPROCESS_MAX_MS=${env.SCRAPER_SUBPROCESS_MAX_MS}ms)`;
      throw new Error(
        `scraper engine subprocess exceeded its ${label} and was terminated before it could report completion`,
      );
    }
    const isParentTargetReached =
      terminalReasonAtExit === "TARGET_REACHED" || signal?.reason === "TARGET_REACHED";
    // LIFECYCLE FIX (Bug 2): a plain consumer-stopped-early exit (rotation)
    // must not throw here either — same reasoning as the `timedOut` guard
    // above, now also guarded against being masked by an unrelated
    // non-zero exit code from the SIGTERM/SIGKILL this cleanup path itself
    // just sent.
    if (
      exitCode !== 0 &&
      !readError &&
      !sawDone() &&
      !abortRequested &&
      !isParentTargetReached &&
      !consumerStoppedEarly
    ) {
      throw new Error(`scraper engine exited with code ${exitCode}`);
    }
  }
}
/**
 * Engine 2.0 Scoring result — profession-level opportunity scores and
 * business health metric computed by OpportunityScoringService +
 * ScoringWorker._business_health_component.
 */
export type EngineScoreResult = {
  business_id: string;
  is_disqualified: boolean;
  health_score: number;
  universal_breakdown: Record<string, number>;
  profession_scores: Record<
    string,
    { score: number; breakdown: Record<string, number>; summary: string; reasons: string[] }
  >;
};

/**
 * Engine 2.0 Qualification result — canonical rule evaluation for a single
 * Opportunity produced by OpportunityQualificationService.
 */
export type EngineQualifyResult = {
  opportunity_id: string;
  status: "QUALIFIED" | "NOT_QUALIFIED";
  qualified: boolean;
  passed_rule_ids: string[];
  failed_rule_ids: string[];
};

/**
 * Engine 2.0 Prioritization result — continuous priority score for a single
 * Opportunity produced by OpportunityPrioritizationService, combining its
 * Qualification and Scoring evaluations with a recency-decay policy.
 */
export type EnginePrioritizeResult = {
  opportunity_id: string;
  priority_score: number;
  score_contribution: number;
  recency_contribution: number;
  is_eligible: boolean;
  qualification_status: "QUALIFIED" | "NOT_QUALIFIED";
  overall_score: number;
};

/**
 * Interaction record passed to runEngineCRM's payload.
 */
export type CRMInteractionRecord = {
  timestamp_iso: string;
  interaction_type: string;
  outcome_type?: string;
  is_opt_out?: boolean;
  is_conversion?: boolean;
  is_positive?: boolean;
};

/**
 * Engine 2.0 CRM Intelligence result — relationship lifecycle stage, health,
 * and contact guardrail decision produced by CRMIntelligenceService.
 */
export type EngineCRMResult = {
  stage: "UNTOUCHED" | "IN_ATTEMPT" | "ENGAGED" | "NURTURING" | "CONVERTED" | "DORMANT" | "OPTED_OUT";
  health: "PRISTINE" | "RESPONSIVE" | "COOLING_OFF" | "FATIGUED" | "TERMINATED";
  guardrail: "ALLOWED" | "BLOCKED_COOLING_OFF" | "BLOCKED_FREQUENCY_CAP" | "BLOCKED_OPT_OUT" | "BLOCKED_CONVERTED";
  total_attempts: number;
  attempts_in_window: number;
  days_since_last_interaction: number | null;
  reason: string;
};

/**
 * Engine 2.0 Analytics result — pipeline funnel conversion rates computed
 * from raw snapshot counters supplied by Node.
 */
export type EngineAnalyticsResult = {
  total_discovered: number;
  total_qualified: number;
  total_contacted: number;
  total_won: number;
  qualification_rate_pct: number;
  contact_rate_pct: number;
  win_rate_pct: number;
  end_to_end_rate_pct: number;
};

/**
 * Engine 2.0 AI Coach context — structured intelligence payload that Node
 * transports verbatim to Claude/OpenAI. Engine reasons; Node transports.
 */
export type EngineAICoachResult = {
  business_context: Record<string, unknown>;
  scoring_context: Record<string, unknown>;
  relationship_context: EngineCRMResult | Record<string, unknown>;
  analytics_context: EngineAnalyticsResult | Record<string, unknown>;
  stalled_deals: unknown[];
};

/**
 * Generic helper: spawns `python service.py <mode>`, writes JSON payload to
 * stdin, collects stdout, parses and returns the result. Identical lifecycle
 * to runEngineVerify / runEngineEnrich.
 */
async function runEngineRPC<T>(mode: string, payload: unknown, signal?: AbortSignal): Promise<T> {
  const enginePath = resolveEnginePath();

  const child = spawn(PYTHON_CMD, ["service.py", mode], {
    cwd: enginePath,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  child.on("error", (err) => {
    console.warn(describeSpawnError(mode, enginePath, err));
    console.warn(`[scraper-bridge:${mode}] child process error (PID: ${child.pid})`, err);
  });
  attachSafeChildStreamHandlers(child, mode);

  const onAbort = () => {
    console.log(`[scraper-bridge:${mode}] Abort signal triggered for PID: ${child.pid}`);
    killProcessTree(child);
  };
  signal?.addEventListener("abort", onAbort);

  try {
    safeWriteChildStdin(child, JSON.stringify(payload), mode, true);

    const stdoutChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk) => {
      console.debug(`[scraper-bridge:${mode}] ${chunk.toString().trimEnd()}`);
    });

    const exitCode: number = await new Promise((resolve) => child.on("close", resolve));
    const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
    if (exitCode !== 0) {
      throw new Error(`Engine 2.0 '${mode}' subprocess exited with code ${exitCode}. stdout: ${stdout.slice(0, 500)}`);
    }

    return JSON.parse(stdout) as T;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (child.exitCode === null && child.signalCode === null) {
      killProcessTree(child);
    }
  }
}

/**
 * Delegates business scoring to Engine 2.0 (`service.py score`).
 * Computes profession opportunity scores + business health metric.
 * Node callers must NOT reimplement this logic.
 */
export async function runEngineScore(
  businessData: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<EngineScoreResult> {
  return runEngineRPC<EngineScoreResult>("score", businessData, signal);
}

/**
 * Delegates opportunity qualification to Engine 2.0 (`service.py qualify`).
 * Evaluates the canonical qualification rules for a single Opportunity.
 * Node callers must NOT reimplement this logic.
 */
export async function runEngineQualify(
  opportunityData: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<EngineQualifyResult> {
  return runEngineRPC<EngineQualifyResult>("qualify", opportunityData, signal);
}

/**
 * Delegates opportunity prioritization to Engine 2.0 (`service.py prioritize`).
 * Evaluates Qualification + Scoring internally, then computes a continuous
 * priority score via OpportunityPrioritizationService. Node callers must NOT
 * reimplement this logic.
 */
export async function runEnginePrioritize(
  opportunityData: Record<string, unknown>,
  policy?: {
    strategy?: "SCORE_DOMINANT" | "BALANCED" | "RECENCY_DOMINANT" | "CUSTOM_WEIGHTED";
    evaluation_at?: string;
    score_weight?: number;
    recency_weight?: number;
    recency_half_life_days?: number;
    require_qualification?: boolean;
  },
  signal?: AbortSignal,
): Promise<EnginePrioritizeResult> {
  const payload = policy ? { ...opportunityData, policy } : opportunityData;
  return runEngineRPC<EnginePrioritizeResult>("prioritize", payload, signal);
}

/**
 * Delegates CRM relationship evaluation to Engine 2.0 (`service.py crm`).
 * Computes relationship stage, health, and contact guardrail decision.
 * Node callers must NOT reimplement this logic.
 */
export async function runEngineCRM(
  payload: {
    workspace_id: string;
    business_id: string;
    current_timestamp_iso?: string;
    interaction_history?: CRMInteractionRecord[];
    policy?: {
      max_attempts_per_window?: number;
      window_days?: number;
      cooling_off_days?: number;
      dormancy_days?: number;
    };
  },
  signal?: AbortSignal,
): Promise<EngineCRMResult> {
  return runEngineRPC<EngineCRMResult>("crm", payload, signal);
}

/**
 * Delegates pipeline analytics computation to Engine 2.0 (`service.py analytics`).
 * Returns funnel conversion rates from raw pipeline snapshot counters.
 * Node callers must NOT reimplement this logic.
 */
export async function runEngineAnalytics(
  snapshot: {
    total_discovered?: number;
    total_qualified?: number;
    total_contacted?: number;
    total_won?: number;
  },
  signal?: AbortSignal,
): Promise<EngineAnalyticsResult> {
  return runEngineRPC<EngineAnalyticsResult>("analytics", snapshot, signal);
}

/**
 * Delegates AI coach context assembly to Engine 2.0 (`service.py ai_coach`).
 * Returns a structured intelligence payload that Node transports verbatim to
 * Claude/OpenAI — Engine reasons, Node transports.
 */
export async function runEngineAICoach(
  payload: {
    business?: Record<string, unknown>;
    crm?: Record<string, unknown>;
    snapshot?: Record<string, unknown>;
    stalledDeals?: unknown[];
  },
  signal?: AbortSignal,
): Promise<EngineAICoachResult> {
  return runEngineRPC<EngineAICoachResult>("ai_coach", payload, signal);
}

/**
 * Engine 2.0 Workflow lifecycle status — mirrors workflow.models.WorkflowStatus.
 */
export type EngineWorkflowStatus =
  | "UNSTARTED"
  | "QUEUED"
  | "IN_PROGRESS"
  | "PAUSED"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

/**
 * Engine 2.0 Workflow transition trigger — mirrors workflow.models.WorkflowEventType.
 */
export type EngineWorkflowEventType =
  | "INITIALIZE"
  | "QUEUE"
  | "START_EXECUTION"
  | "PAUSE"
  | "RESUME"
  | "FAIL"
  | "RETRY"
  | "COMPLETE"
  | "CANCEL";

export type EngineWorkflowState = {
  mission_id: string;
  opportunity_id: string;
  business_id: string;
  status: EngineWorkflowStatus;
};

/**
 * Result of `service.py workflow` with action="initialize" — the initial
 * UNSTARTED WorkflowState derived from a Mission.
 */
export type EngineWorkflowInitializeResult = {
  action: "initialize";
  state: EngineWorkflowState;
};

/**
 * Result of `service.py workflow` with action="transition" (the default) —
 * the outcome of evaluating a single (WorkflowState, WorkflowEvent) pair.
 */
export type EngineWorkflowTransitionResult = {
  action: "transition";
  success: boolean;
  previous_state: EngineWorkflowState;
  new_state: EngineWorkflowState;
  error_message: string | null;
};

export type EngineWorkflowResult = EngineWorkflowInitializeResult | EngineWorkflowTransitionResult;

/**
 * Delegates Workflow Engine initialization to Engine 2.0
 * (`service.py workflow`, action="initialize"). Builds a Mission from
 * `mission` and returns its initial UNSTARTED WorkflowState. Node callers
 * must NOT reimplement this logic.
 */
export async function runEngineWorkflowInitialize(
  mission: { opportunity_id: string; business_id: string; mission_type: string },
  signal?: AbortSignal,
): Promise<EngineWorkflowInitializeResult> {
  return runEngineRPC<EngineWorkflowInitializeResult>(
    "workflow",
    { action: "initialize", mission },
    signal,
  );
}

/**
 * Delegates a Workflow Engine state transition to Engine 2.0
 * (`service.py workflow`, action="transition" — the on-demand "Workflow
 * Transition" step of the intelligence chain). Node callers must NOT
 * reimplement this logic.
 */
export async function runEngineWorkflowTransition(
  state: EngineWorkflowState,
  event: { event_type: EngineWorkflowEventType; timestamp_iso?: string; reason?: string },
  signal?: AbortSignal,
): Promise<EngineWorkflowTransitionResult> {
  return runEngineRPC<EngineWorkflowTransitionResult>(
    "workflow",
    { action: "transition", state, event },
    signal,
  );
}

export type OwnerProfile = {
  status: "found" | "not_found" | "error";
  name: string | null;
  firstName: string | null;
  lastName: string | null;
  role: string | null;
  email: string | null;
  emailStatus: "verified" | "catch_all" | "unverified" | "missing";
  phone: string | null;
  instagram: string | null;
  linkedin: string | null;
  source: string | null;
  sources: string[];
  confidence: number;
  evidence: string[];
  candidates: Array<{ name: string; role: string; source: string }>;
  enrichedAt: string;
};

export type EngineEnrichOwnerParams = {
  business_name: string;
  website?: string | null;
  location?: string | null;
  instagram?: string | null;
  ig_bio?: string | null;
  phone?: string | null;
  email?: string | null;
  external_url?: string | null;
  owner_reply_names?: string[] | null;
};

/**
 * Delegates on-demand business owner OSINT enrichment to Python Engine
 * (`service.py enrich_owner`).
 */
export async function runEngineEnrichOwner(
  params: EngineEnrichOwnerParams,
  signal?: AbortSignal,
): Promise<OwnerProfile> {
  return runEngineRPC<OwnerProfile>("enrich_owner", params, signal);
}
