import { isTauri, invoke } from "@tauri-apps/api/core";

export interface DesktopInfo {
  is_desktop: boolean;
  platform: string;
  arch: string;
  version: string;
}

export interface DesktopWorkerStatus {
  is_running: boolean;
  status: "stopped" | "starting" | "running" | "error";
  pid?: number;
  last_error?: string;
  recent_logs: string[];
}

/**
 * Returns true if the frontend is currently running inside the Tauri Windows application shell.
 * Returns false when running in a web browser, mobile browser, or SSR environment.
 * 
 * Supports Tauri v2 native architecture by inspecting window.__TAURI_INTERNALS__ (the IPC
 * bridge Tauri v2 injects into all webviews) without requiring broad global exposure (withGlobalTauri).
 * Also recognizes custom desktop schemes (tauri.localhost / tauri://) and standard globals.
 */
export function isDesktopApp(): boolean {
  if (typeof window === "undefined") {
    // In SSR, test, or Node environments, check globalThis fallback flags
    const g = globalThis as Record<string, unknown> | undefined;
    if (g && (Boolean(g.isTauri) || typeof g.__TAURI_INTERNALS__ !== "undefined" || typeof g.__TAURI__ !== "undefined")) {
      return true;
    }
    return false;
  }

  try {
    const win = window as any;

    // 1. Primary Tauri v2 detection: __TAURI_INTERNALS__ is injected into window
    // in all Tauri v2 webviews (used internally by @tauri-apps/api/core invoke).
    if (typeof win.__TAURI_INTERNALS__ !== "undefined" && win.__TAURI_INTERNALS__ !== null) {
      return true;
    }

    // 2. Standard withGlobalTauri / isTauri flag
    if (typeof win.isTauri !== "undefined" && Boolean(win.isTauri)) {
      return true;
    }

    // 3. Global Tauri namespace (window.__TAURI__)
    if (typeof win.__TAURI__ !== "undefined" && win.__TAURI__ !== null) {
      return true;
    }

    // 4. Packaged desktop URL scheme (tauri.localhost on Windows WebView2, or tauri://)
    if (typeof win.location !== "undefined" && win.location) {
      const origin = typeof win.location.origin === "string" ? win.location.origin : "";
      const protocol = typeof win.location.protocol === "string" ? win.location.protocol : "";
      if (origin.includes("tauri.localhost") || protocol === "tauri:") {
        return true;
      }
    }

    // 5. Fallback check to @tauri-apps/api/core isTauri()
    if (typeof isTauri === "function" && isTauri()) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Retrieves platform and version metadata from the desktop host.
 * Returns null if running in web browser.
 */
export async function getDesktopInfo(): Promise<DesktopInfo | null> {
  if (!isDesktopApp()) return null;
  try {
    return await invoke<DesktopInfo>("get_desktop_info");
  } catch (error) {
    console.error("Failed to fetch desktop info:", error);
    return null;
  }
}

/**
 * Queries the current lifecycle status of the local discovery engine worker.
 */
export async function getDesktopWorkerStatus(): Promise<DesktopWorkerStatus> {
  if (!isDesktopApp()) {
    return {
      is_running: false,
      status: "stopped",
      recent_logs: [],
    };
  }
  try {
    return await invoke<DesktopWorkerStatus>("get_worker_status");
  } catch (error) {
    return {
      is_running: false,
      status: "error",
      last_error: error instanceof Error ? error.message : String(error),
      recent_logs: [],
    };
  }
}

/**
 * Starts the packaged Python discovery worker child process via the secure Tauri host.
 * The authentication token is handed off via environment variables to prevent leaking
 * into command line arguments, and access tokens are never logged.
 */
export async function startDesktopWorker(params: {
  apiUrl?: string;
  authToken: string;
}): Promise<DesktopWorkerStatus> {
  if (!isDesktopApp()) {
    throw new Error("Cannot start desktop worker in a web browser environment");
  }
  if (!params.authToken || !params.authToken.trim()) {
    throw new Error("A valid user JWT authentication token is required to start the desktop worker.");
  }
  const apiUrl = params.apiUrl?.trim();
  if (!apiUrl) {
    throw new Error("MAST API base URL is not configured. A valid coordination API URL is required to start the desktop worker.");
  }
  return await invoke<DesktopWorkerStatus>("start_worker", {
    apiUrl,
    authToken: params.authToken.trim(),
  });
}

/**
 * Stops the managed discovery worker child process cleanly.
 */
export async function stopDesktopWorker(): Promise<DesktopWorkerStatus> {
  if (!isDesktopApp()) {
    return {
      is_running: false,
      status: "stopped",
      recent_logs: [],
    };
  }
  return await invoke<DesktopWorkerStatus>("stop_worker");
}

/**
 * Propagates an updated/refreshed user authentication token to the desktop worker host.
 * Safely writes to the user-scoped secure token store so active and future discovery
 * tasks pick up the refreshed credentials without terminating running processes.
 */
export async function updateDesktopWorkerToken(authToken: string): Promise<void> {
  if (!isDesktopApp()) return;
  if (!authToken || !authToken.trim()) return;
  try {
    await invoke("update_worker_token", { authToken: authToken.trim() });
  } catch (error) {
    console.warn("Failed to propagate refreshed auth token to desktop host:", error);
  }
}

/**
 * Sets or clears the active discovery plan ID in the desktop host.
 * The local Python worker uses this to target tasks for the user's active search.
 */
export async function setActiveDesktopPlan(planId: string | null): Promise<void> {
  if (!isDesktopApp()) return;
  try {
    await invoke("set_active_plan", { planId: planId?.trim() || null });
  } catch (error) {
    console.warn("Failed to set active discovery plan in desktop host:", error);
  }
}

/**
 * Reads an auth storage item from the Tauri user-scoped desktop store
 * (%LOCALAPPDATA%\MAST\auth-storage.json). Returns null outside Tauri or on error.
 */
export async function getDesktopAuthItem(key: string): Promise<string | null> {
  if (!isDesktopApp() || !key) return null;
  try {
    return await invoke<string | null>("get_desktop_auth_item", { key });
  } catch {
    return null;
  }
}

/**
 * Persists an auth storage item to the Tauri user-scoped desktop store so
 * sessions survive origin hops and installer updates cleanly.
 */
export async function setDesktopAuthItem(key: string, value: string): Promise<void> {
  if (!isDesktopApp() || !key) return;
  try {
    await invoke("set_desktop_auth_item", { key, value });
  } catch {
    // Non-fatal: localStorage copy remains intact
  }
}

/**
 * Deletes an auth storage item from the Tauri user-scoped desktop store on sign-out.
 */
export async function removeDesktopAuthItem(key: string): Promise<void> {
  if (!isDesktopApp() || !key) return;
  try {
    await invoke("remove_desktop_auth_item", { key });
  } catch {
    // Non-fatal: localStorage removal already ran
  }
}

/**
 * Opens an external http(s) URL in a dedicated Google Chrome `--app` popup window
 * using the user's normal signed-in Chrome profile (falling back to the OS browser
 * if Chrome is not installed). Returns false outside Tauri or if invocation fails.
 */
export async function openDesktopChromePopup(url: string): Promise<boolean> {
  if (!isDesktopApp() || !url) return false;
  try {
    await invoke("open_external_popup", { url });
    return true;
  } catch {
    return false;
  }
}

export interface DesktopIgWatcherStatus {
  enabled: boolean;
  connected: boolean;
  windowOpen: boolean;
  windowVisible: boolean;
  state: "disabled" | "starting" | "watching" | "needs_login";
  lastCheckedMs: number | null;
  lastError: string | null;
  lastDebug?: string | null;
}

export interface DesktopIgObservedThread {
  handle?: string | null;
  displayName?: string | null;
  previewText?: string | null;
  threadUrl?: string | null;
  unread?: boolean | null;
}

export interface DesktopIgWatcherUpdateEvent {
  status: DesktopIgWatcherStatus;
  events: DesktopIgObservedThread[];
}

export async function getDesktopIgWatcherStatus(): Promise<DesktopIgWatcherStatus | null> {
  if (!isDesktopApp()) return null;
  try {
    return await invoke<DesktopIgWatcherStatus>("get_ig_watcher_status");
  } catch {
    return null;
  }
}

export async function openDesktopIgWatcher(
  autoHideAfterLogin?: boolean,
): Promise<DesktopIgWatcherStatus | null> {
  if (!isDesktopApp()) return null;
  return await invoke<DesktopIgWatcherStatus>("open_ig_watcher", {
    autoHideAfterLogin: autoHideAfterLogin ?? null,
  });
}

export async function ensureDesktopIgWatcherBackground(): Promise<DesktopIgWatcherStatus | null> {
  if (!isDesktopApp()) return null;
  try {
    return await invoke<DesktopIgWatcherStatus>("ensure_ig_watcher_background");
  } catch {
    return null;
  }
}

export async function refreshDesktopIgWatcher(): Promise<DesktopIgWatcherStatus | null> {
  if (!isDesktopApp()) return null;
  try {
    return await invoke<DesktopIgWatcherStatus>("refresh_ig_watcher");
  } catch {
    return null;
  }
}

export async function disconnectDesktopIgWatcher(): Promise<DesktopIgWatcherStatus | null> {
  if (!isDesktopApp()) return null;
  return await invoke<DesktopIgWatcherStatus>("disconnect_ig_watcher");
}

export interface DesktopIgProfileCheckResult {
  requestId: string;
  ok: boolean;
  handle: string;
  lastPostDaysAgo: number | null;
  lastPostAt: string | null;
  lastPostCaption: string | null;
  hasActiveStory: boolean | null;
  followersCount: number | null;
  postsCount: number | null;
  isPrivate: boolean | null;
  bio: string | null;
  note: string | null;
  needsLogin: boolean;
}

export async function checkDesktopIgProfile(
  handle: string,
): Promise<DesktopIgProfileCheckResult | null> {
  if (!isDesktopApp()) return null;
  try {
    return await invoke<DesktopIgProfileCheckResult>("check_ig_profile_desktop", {
      handle,
    });
  } catch {
    return null;
  }
}

export interface DesktopOwnerSearchInput {
  leadId: number;
  business_name: string;
  website?: string | null;
  location?: string | null;
  instagram?: string | null;
  ig_bio?: string | null;
  phone?: string | null;
  email?: string | null;
  owner_reply_names?: string[] | null;
}

export interface DesktopOwnerSearchOutput {
  results: Array<{
    leadId: number;
    ownerProfile: unknown | null;
    desktopContext?: {
      businessName: string;
      location?: string;
      website?: string;
      knownEmails?: string[];
      snippets: string[];
    };
    error?: string;
  }>;
}

/**
 * Runs Mast's Python owner finder locally on the user's machine (zero Railway compute cost).
 * Returns null if not running in Mast Desktop or if the local worker command isn't supported.
 */
export async function findDesktopOwners(
  leads: DesktopOwnerSearchInput[],
): Promise<DesktopOwnerSearchOutput | null> {
  if (!isDesktopApp() || leads.length === 0) return null;
  try {
    return await invoke<DesktopOwnerSearchOutput>("find_owners_desktop", { leads });
  } catch {
    return null;
  }
}

export interface DesktopDeepAuditInput {
  leadId: number;
  businessId?: string | null;
  businessName: string;
  category?: string | null;
  niche?: string | null;
  address?: string | null;
  location?: string | null;
  website?: string | null;
  email?: string | null;
  phone?: string | null;
  instagram?: string | null;
  facebook?: string | null;
  linkedin?: string | null;
  reviewsRating?: number | null;
  reviewsCount?: number | null;
  hasPhotos?: boolean | null;
  websiteIsWeak?: boolean | null;
  sslValid?: boolean | null;
  loadTimeMs?: number | null;
  isDisqualified?: boolean;
  maxPages?: number;
  pageTimeoutMs?: number;
  totalTimeoutS?: number;
  existingInstagram?: {
    instagramAccessible?: boolean | null;
    instagramBio?: string | null;
    instagramFollowers?: number | null;
    instagramPostsCount?: number | null;
    instagramLastPostDays?: number | null;
    instagramExternalUrl?: string | null;
  } | null;
}

export interface DesktopDeepAuditProgressEvent {
  type: "progress";
  requestId?: string;
  stage: string;
  detail: string;
}

/**
 * Executes a local Playwright deep audit on the user's own PC via Tauri.
 * NEVER falls back to cloud execution when running in MAST Desktop.
 */
export async function runDesktopDeepAudit(
  payload: DesktopDeepAuditInput,
  onProgress?: (event: DesktopDeepAuditProgressEvent) => void,
): Promise<import("@/opportunityIntelligence/deepInvestigation").DeepRawEvidence> {
  if (!isDesktopApp()) {
    throw new Error("Desktop deep audit requires the MAST Desktop application.");
  }

  let unlisten: (() => void) | null = null;
  if (onProgress) {
    try {
      const eventApi = await import("@tauri-apps/api/event");
      unlisten = await eventApi.listen<DesktopDeepAuditProgressEvent>(
        "deep-audit-progress",
        (ev) => {
          if (ev?.payload?.stage) {
            onProgress(ev.payload);
          }
        },
      );
    } catch {
      unlisten = null;
    }
  }

  try {
    return await invoke<import("@/opportunityIntelligence/deepInvestigation").DeepRawEvidence>(
      "run_deep_audit_desktop",
      { payload },
    );
  } finally {
    if (unlisten) {
      try {
        unlisten();
      } catch {
        // ignore unlisten failure
      }
    }
  }
}

/**
 * Cancels the active local desktop deep audit and terminates its Chromium/Python tree.
 */
export async function cancelDesktopDeepAudit(): Promise<void> {
  if (!isDesktopApp()) return;
  await invoke("cancel_deep_audit_desktop");
}

export async function getDesktopDeepAuditQueueState(key: string): Promise<string | null> {
  if (!isDesktopApp() || !key) return null;
  try {
    return await invoke<string | null>("get_deep_audit_queue_state", { key });
  } catch {
    return null;
  }
}

export async function setDesktopDeepAuditQueueState(key: string, value: string): Promise<void> {
  if (!isDesktopApp() || !key) return;
  try {
    await invoke("set_deep_audit_queue_state", { key, value });
  } catch {
    // non-fatal
  }
}
