/**
 * src/lib/instagramScrapeCircuitBreaker.ts
 *
 * Cost Optimization Phase A (A4) — Safe Feature Gate + Adaptive Circuit Breaker
 * for logged-out Instagram profile scraping (`InstagramWorker` via `scoreBusiness`).
 *
 * Context:
 *   Production Run 29cb1786 measured 0/97 bios and 1/97 follower counts across 97
 *   logged-out Instagram scrape attempts (~98.9% login-walled/blocked).
 *
 * Guarantees:
 *   - Feature-gated via `ENABLE_LOGGED_OUT_INSTAGRAM_SCRAPE` (default: false).
 *   - When enabled, automatically opens the circuit after `failureThreshold`
 *     consecutive blocked/zero-yield attempts and cools down for `cooldownMs`
 *     before permitting a single half-open probe.
 *   - Re-enabling or plugging in a reliable authenticated/API source simply flips
 *     the feature flag (or uses a separate working source) without losing any
 *     existing valid Instagram URLs.
 *   - Callers MUST preserve `instagram_access = "unknown"` when gated or blocked
 *     and NEVER convert blocked/skipped scrapes into proof that Instagram is absent.
 */

export type InstagramCircuitState = "closed" | "open" | "half_open";

export interface InstagramScrapeGateConfig {
  enabled: boolean;
  failureThreshold: number;
  cooldownMs: number;
}

export interface InstagramScrapeDecision {
  allow: boolean;
  reason: "allowed" | "half_open_probe" | "feature_disabled" | "circuit_open";
  state: InstagramCircuitState;
  consecutiveFailures: number;
  cooldownRemainingMs: number;
}

export interface InstagramScrapeOutcomeInput {
  instagram_reachable?: boolean | null;
  instagram_followers?: number | null;
  instagram_bio?: string | null;
  instagram_last_post_date?: string | null;
  threw?: boolean;
}

export interface InstagramScrapeCircuitSnapshot {
  state: InstagramCircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  totalAttempted: number;
  totalYielded: number;
  totalBlockedOrZeroYield: number;
  totalSkippedByGate: number;
  totalSkippedByCircuit: number;
}

/**
 * Returns true ONLY when the Instagram scrape actually returned usable
 * public profile metadata (followers, non-empty bio, or last post date).
 */
export function hasUsableInstagramProfileYield(result: InstagramScrapeOutcomeInput | null | undefined): boolean {
  if (!result || result.threw) return false;
  const hasFollowers =
    typeof result.instagram_followers === "number" && Number.isFinite(result.instagram_followers);
  const hasBio = typeof result.instagram_bio === "string" && result.instagram_bio.trim().length > 0;
  const hasLastPost =
    typeof result.instagram_last_post_date === "string" && result.instagram_last_post_date.trim().length > 0;
  return hasFollowers || hasBio || hasLastPost;
}

export class InstagramScrapeCircuitBreaker {
  private state: InstagramCircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;
  private halfOpenProbeInFlight = false;
  private totalAttempted = 0;
  private totalYielded = 0;
  private totalBlockedOrZeroYield = 0;
  private totalSkippedByGate = 0;
  private totalSkippedByCircuit = 0;

  shouldAttempt(config: InstagramScrapeGateConfig, nowMs: number = Date.now()): InstagramScrapeDecision {
    if (!config.enabled) {
      this.totalSkippedByGate += 1;
      return {
        allow: false,
        reason: "feature_disabled",
        state: this.state,
        consecutiveFailures: this.consecutiveFailures,
        cooldownRemainingMs: 0,
      };
    }

    if (this.state === "open") {
      const elapsed = this.openedAtMs != null ? nowMs - this.openedAtMs : 0;
      if (elapsed < config.cooldownMs) {
        this.totalSkippedByCircuit += 1;
        return {
          allow: false,
          reason: "circuit_open",
          state: "open",
          consecutiveFailures: this.consecutiveFailures,
          cooldownRemainingMs: Math.max(0, config.cooldownMs - elapsed),
        };
      }
      // Cooldown expired: allow exactly one half-open probe
      this.state = "half_open";
      this.halfOpenProbeInFlight = true;
      this.totalAttempted += 1;
      return {
        allow: true,
        reason: "half_open_probe",
        state: "half_open",
        consecutiveFailures: this.consecutiveFailures,
        cooldownRemainingMs: 0,
      };
    }

    if (this.state === "half_open" && this.halfOpenProbeInFlight) {
      this.totalSkippedByCircuit += 1;
      return {
        allow: false,
        reason: "circuit_open",
        state: "half_open",
        consecutiveFailures: this.consecutiveFailures,
        cooldownRemainingMs: 0,
      };
    }

    this.totalAttempted += 1;
    return {
      allow: true,
      reason: "allowed",
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      cooldownRemainingMs: 0,
    };
  }

  recordOutcome(
    outcome: InstagramScrapeOutcomeInput | null | undefined,
    config: InstagramScrapeGateConfig,
    nowMs: number = Date.now(),
  ): { yielded: boolean; state: InstagramCircuitState; consecutiveFailures: number } {
    this.halfOpenProbeInFlight = false;
    const yielded = hasUsableInstagramProfileYield(outcome);

    if (yielded) {
      this.totalYielded += 1;
      this.consecutiveFailures = 0;
      this.openedAtMs = null;
      this.state = "closed";
      return { yielded: true, state: this.state, consecutiveFailures: 0 };
    }

    this.totalBlockedOrZeroYield += 1;
    this.consecutiveFailures += 1;

    if (this.state === "half_open" || this.consecutiveFailures >= Math.max(1, config.failureThreshold)) {
      this.state = "open";
      this.openedAtMs = nowMs;
    }

    return {
      yielded: false,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  /**
   * F4: Releases a reserved attempt (especially a `half_open_probe`) when the
   * caller aborted BEFORE an Instagram scrape actually executed (for example,
   * due to a local PID-admission failure).
   *
   * - Never counts local admission/infrastructure errors as failed IG scrapes.
   * - Restores `state = "open"` (with the existing `openedAtMs`) when canceling
   *   a `half_open_probe` so the next eligible worker can immediately retry the
   *   probe instead of wedging `halfOpenProbeInFlight = true` permanently.
   */
  cancelAttempt(decision: InstagramScrapeDecision): void {
    if (!decision.allow) return;
    if (this.totalAttempted > 0) {
      this.totalAttempted -= 1;
    }
    if (decision.reason === "half_open_probe") {
      this.halfOpenProbeInFlight = false;
      if (this.state === "half_open") {
        this.state = "open";
      }
    }
  }

  snapshot(): InstagramScrapeCircuitSnapshot {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      openedAtMs: this.openedAtMs,
      totalAttempted: this.totalAttempted,
      totalYielded: this.totalYielded,
      totalBlockedOrZeroYield: this.totalBlockedOrZeroYield,
      totalSkippedByGate: this.totalSkippedByGate,
      totalSkippedByCircuit: this.totalSkippedByCircuit,
    };
  }

  reset(): void {
    this.state = "closed";
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.halfOpenProbeInFlight = false;
    this.totalAttempted = 0;
    this.totalYielded = 0;
    this.totalBlockedOrZeroYield = 0;
    this.totalSkippedByGate = 0;
    this.totalSkippedByCircuit = 0;
  }
}

export const loggedOutInstagramCircuitBreaker = new InstagramScrapeCircuitBreaker();
