import type { GenerationMode, PlanId, PlanConfig } from "./plans";
import { isDiscoveryModeAllowed, type DiscoveryMode } from "../config/plans.js";
import {
  findDesktopOwners,
  isDesktopApp,
  runDesktopDeepAudit,
  checkDesktopIgProfile,
  getDesktopIgWatcherStatus,
  getDesktopDeepAuditQueueState,
  setDesktopDeepAuditQueueState,
  type DesktopOwnerSearchInput,
} from "./desktop";
import {
  DEEP_AUDIT_STAGES,
  type DeepAuditStageId,
  type DeepInvestigationResult,
  type DeepRawEvidence,
} from "../opportunityIntelligence/deepInvestigation";
import { getDraftProvenance } from "./outreach/draftProvenance";
import { getPlan, PLANS } from "./plans";
import { supabase } from "./supabase";
import { maybeNotifyDailyCreditReset } from "./notifications";
import { buildPermissionsManager, getDevPlanOverride, type FeatureId } from "./permissions";
import { UsageService } from "./usage";
import { parseGeoScope, validateDiscoveryRegion } from "./geo/scope";
import { decideTerminalEmission, type DiscoverRunStatus, type PoolRankingInfo, type ShortfallReason } from "./discoverProgress";
import { GENUINE_SEND_TYPES } from "./outreach/continuity/read";
import { DAILY_GOAL_COUNT, type DailyGoalDraft, type DailyGoalInstance, type GoalEvidence } from "./dailyGoals";
import {
  buildDefaultHydratedFields,
  type HydratedBusinessFields,
  type LeadContactProvenance,
  type PersistedChannelStatus,
  type SanitizedChannelProvenance,
} from "./leadHydration";

export type {
  HydratedBusinessFields,
  LeadContactProvenance,
  PersistedChannelStatus,
  SanitizedChannelProvenance,
};


export type { GenerationMode, PlanId } from "./plans";

// ─── Error class (kept for components that import it) ─────────────────────────
export class ApiError extends Error {
  status: number;
  code?: string;
  payload: unknown;

  constructor(status: number, message: string, payload: unknown = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
    if (payload && typeof payload === "object" && "code" in payload) {
      this.code = String((payload as { code?: unknown }).code);
    }
  }
}

/** Always returns false — kept for AIAssistant / EmailForm compatibility. */
export function isMissingBackendEndpoint(_error: unknown): boolean {
  return false;
}

// ─── Opportunity Engine backend (Part 3) ───────────────────────────────────────
// Separate service from Supabase — see mast-backend. Only `/v1/discover` is
// called from here today; everything else (leads CRUD, settings, etc.)
// still talks to Supabase directly, unchanged.
function getApiBaseUrl(): string | undefined {
  const apiEnv = (typeof import.meta !== "undefined" && import.meta.env) ? import.meta.env : (process.env as Record<string, string | undefined>);
  const raw = (apiEnv?.VITE_API_BASE_URL || apiEnv?.VITE_API_URL || apiEnv?.VITE_BACKEND_URL) as string | undefined;
  return raw ? raw.trim().replace(/\/+$/, "") : undefined;
}

export function getPublicBackendBaseUrl(): string {
  return getApiBaseUrl() ?? "";
}

async function backendFetch<T>(
  path: string,
  options: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const baseUrl = getApiBaseUrl();
  if (!baseUrl) {
    throw new ApiError(0, "VITE_API_BASE_URL is not configured", {});
  }
  if (!supabase) throw new ApiError(0, "Supabase not configured", {});

  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) throw new ApiError(401, "Not authenticated", {});

  // Safety timeout so unresponsive/paused backends fail gracefully
  const { timeoutMs = 12000, ...fetchOptions } = options;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}${path}`, {
      ...fetchOptions,
      signal: fetchOptions.signal || controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.access_token}`,
        ...(fetchOptions.headers ?? {}),
      },
    });

    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errorMsg =
        (payload as { message?: string; error?: string }).message ??
        (payload as { message?: string; error?: string }).error ??
        res.statusText;
      throw new ApiError(res.status, errorMsg, payload);
    }
    return payload as T;
  } catch (err: any) {
    if (err?.name === "AbortError") {
      throw new ApiError(504, "Backend request timed out. Please check backend service status.", { code: "backend_timeout" });
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

// ─── Auth types ───────────────────────────────────────────────────────────────
export type AuthUser = {
  id: string;
  fullName: string;
  email: string;
  plan: PlanId;
  subscriptionStatus: string;
  creditsLimit: number;
  creditsUsed: number;
  creditsRemaining: number;
  emailConfirmed?: boolean;
  monthlyLeadsUsed: number;
  dailyLeadsUsed: number;
  nextDailyReset: string | null;
  nextMonthlyReset: string | null;
  pendingPlanChange: PlanId | null;
  workspaceStatus?: string;
  /** True once the user has completed the "Personalize Your Workspace" onboarding flow. */
  onboardingCompleted: boolean;
  /** Internal engineering role for ops dashboard access. Never set for regular users. */
  internalRole?: "engineer" | "admin" | "support" | null;
  /** Cropped profile avatar data URL or CDN URL. */
  avatarUrl?: string | null;
};

export type Account = {
  user: Pick<AuthUser, "id" | "fullName" | "email" | "plan" | "subscriptionStatus">;
  subscription: {
    plan: PlanId;
    name: string;
    status: string;
    priceMonthly: number;
    billingPeriodStartedAt?: string | null;
    billingPeriodEndsAt?: string | null;
    pendingPlanChange?: PlanId | null;
  };
  credits: {
    limit: number;
    used: number;
    remaining: number;
    bonusCredits?: number;
  };
  dailyUsage: {
    used: number;
    limit: number;
    remaining: number;
    bonus?: number;
    resetsAt?: string | null;
  };
  monthlyUsage: {
    used: number;
    limit: number;
    remaining: number;
    resetsAt?: string | null;
  };
  limits: {
    maxLeadRequest: number;
    allowedChannels: string[];
    allowInstantPool: boolean;
    allowPremiumPool: boolean;
    allowApiAccess: boolean;
  };
  plans: PlanConfig[];
};

// ─── Lead types ───────────────────────────────────────────────────────────────
export type LeadStatus =
  | "new"
  | "email_sent"
  | "called"
  | "instagram_sent"
  | "replied"
  | "meeting_booked"
  | "closed"
  | "dead";

export type OutreachChannel = "email" | "instagram" | "phone" | "contact_form";

export type LeadActivityType =
  | "opportunity_discovered"
  | "company_analyzed"
  | "contact_verified"
  | "workspace_prepared"
  | "ready_for_outreach"
  | "workspace_opened"
  | "email_sent"
  | "instagram_sent"
  | "call_completed"
  | "contact_form_sent"
  | "email_opened"
  | "instagram_opened"
  | "contact_form_opened"
  | "reply_received"
  | "meeting_booked"
  | "proposal_sent"
  | "deal_closed"
  | "message_generated"
  | "note_added"
  | "followup_scheduled"
  | "followup_completed"
  | "status_changed";

export type Lead = {
  id: number;
  userId?: number | null;
  businessName: string;
  instagramHandle?: string | null;
  email?: string | null;
  website?: string | null;
  phone?: string | null;
  niche?: string | null;
  category?: string | null;
  location?: string | null;
  status: string;
  igFollowers?: string | null;
  igBio?: string | null;
  igLastPost?: string | null;
  igPostDescription?: string | null;
  brandingNotes?: string | null;
  websiteNotes?: string | null;
  priority?: string | null;
  tags?: string | null;
  notes?: string | null;
  source?: string | null;
  createdAt: string;
  updatedAt: string;
  lastContactedAt?: string | null;
  followUpAt?: string | null;
  /** Opportunity Engine (Part 3) fields — populated for leads delivered via Discover, null for older/manual leads. */
  businessId?: string | null;
  opportunityScore?: number | null;
  opportunityReason?: string | null;
  opportunityAuditStatus?: string | null;
  opportunityScoreSource?: string | null;
  opportunityAuditId?: string | null;
  serviceProfileHash?: string | null;
  recommendedServices?: string[] | null;
  professionSlug?: string | null;
  /** Optional user-entered deal value. null/undefined = not provided (never estimated). */
  estimatedValue?: number | null;
  /** Optional assigned teammate user UUID inside an agency workspace. */
  assignedTo?: string | null;
  /** Nested on-demand business owner profile stored directly on the lead row. */
  ownerProfile?: OwnerProfile | null;
  ownerEnrichedAt?: string | null;
  /**
   * Authoritative hydrated `public.businesses` fields returned by `GET /v1/leads`
   * and `GET /v1/leads/:leadId` (null when unavailable or unlinked).
   */
  placeId?: string | null;
  secondaryCategories?: string[] | null;
  address?: string | null;
  city?: string | null;
  region?: string | null;
  countryCode?: string | null;
  rating?: number | null;
  reviewsCount?: number | null;
  isDisqualified?: boolean | null;
  disqualifyReason?: string | null;
  archivedAt?: string | null;
  archivedReason?: string | null;
  instagram?: string | null;
  contactProvenance?: LeadContactProvenance | null;
  websiteReachable?: boolean | null;
  addressStatus?: PersistedChannelStatus | null;
};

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

export type OutreachTarget = "owner" | "business";

export type CreateLeadBody = Partial<
  Pick<
    Lead,
    | "instagramHandle"
    | "email"
    | "website"
    | "phone"
    | "niche"
    | "location"
    | "status"
    | "igFollowers"
    | "igBio"
    | "igLastPost"
    | "igPostDescription"
    | "brandingNotes"
    | "websiteNotes"
    | "notes"
    | "priority"
    | "tags"
    | "source"
    | "estimatedValue"
  >
> & { businessName: string };

export type UpdateLeadBody = Partial<Omit<Lead, "id" | "userId" | "createdAt" | "updatedAt">>;

export type LeadsResponse = {
  leads: Lead[];
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasMore?: boolean;
    nextPage?: number | null;
    nextCursor?: string | null;
  };
};

export type AnalyticsSummary = {
  totalLeads: number;
  activeLeads?: number;
  archivedCount?: number;
  disqualifiedCount?: number;
  contacted: number;
  replied: number;
  interested: number;
  meetingBooked?: number;
  closed: number;
  dead: number;
  followupsDue: number;
  messagesThisWeek: number;
  replyRate: number;
};

export type PipelineStat = {
  status: string;
  count: number;
  label?: string;
};

export type ActivityItem = {
  id: number | string;
  type: string;
  description: string;
  leadName?: string | null;
  channel?: string | null;
  createdAt: string;
};

/** One lead_activities row, linked to its opportunity by lead_id (never by name). */
export type StageActivityItem = {
  id: string;
  leadId: number;
  type: string;
  description: string;
  channel: string | null;
  createdAt: string;
};

export type Message = {
  id: number | string;
  leadId: number;
  channel: string;
  template: string;
  subject?: string | null;
  content: string;
  status: string;
  sentAt?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Followup = {
  id: number | string;
  leadId: number;
  channel: string;
  dueAt: string;
  completedAt?: string | null;
  notes?: string | null;
  status: string;
  sequenceName?: string | null;
  stepNumber?: number | null;
  currentStep?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type FollowupWithLead = Followup & {
  lead?: Lead;
};

export type LeadActivity = {
  id: number | string;
  leadId: number;
  type: LeadActivityType;
  timestamp: string;
  content: string;
  channel?: OutreachChannel;
  subject?: string | null;
  body?: string | null;
  metadata?: Record<string, unknown> | null;
};

export type OutreachGenerationAction = "generate" | "rewrite" | "shorten" | "expand" | "objections";
export type OutreachTone = "friendly" | "professional" | "direct" | "casual" | "urgent";

export type PersonalizationSettings = {
  businessNameAndNiche?: boolean;
  recentInstagramActivity?: boolean;
  locationAndLocalMarket?: boolean;
  businessReviewsAndReputation?: boolean;
  similarBusinessSuccessStories?: boolean;
};

export type OutreachDraftRequest = {
  channel: OutreachChannel;
  action?: OutreachGenerationAction;
  tone?: OutreachTone | string;
  template?: string;
  customInstructions?: string;
  subject?: string;
  body?: string;
  senderName?: string;
  senderEmail?: string;
  signature?: string;
  personalization?: PersonalizationSettings;
  contextNotes?: string;
  tier?: "fast" | "pro";
  playbookId?: string | null;
  target?: OutreachTarget;
};

export type OutreachDraftResponse = {
  subject?: string | null;
  body?: string | null;
  channel?: OutreachChannel;
  action?: OutreachGenerationAction;
  model?: string;
  tier?: "fast" | "pro";
  message?: string | null;
  content?: string | null;
  draft?: {
    subject?: string | null;
    body?: string | null;
    message?: string | null;
  };
};

export type SendEmailRequest = {
  subject: string;
  body: string;
  target?: OutreachTarget;
  toEmail?: string;
};

export type SendLeadEmailResponse = {
  success: boolean;
  lead?: Lead;
  message?: Message;
  warning?: string;
};

export type BulkImportResult = {
  imported: number;
  skipped: number;
  failed?: number;
  leads?: Lead[];
  errors?: Array<{ row: number; reason: string }>;
};

export type BulkUpdateResult = {
  updated: number;
};

export type BulkDeleteResult = {
  deleted: number;
};

export type SettingsMap = Record<string, string>;

export type LeadGenerationRequest = {
  quantity: number;
  region: string;
  niche: string;
  /** Legacy/informational only — kept for existing callers, but NOT what
   * decides backend behavior. Use `method` for that. */
  mode: GenerationMode;
  /**
   * The discovery method the user picked (Live Scraping / Instant Pool
   * Access / Ranked Instant Results). This IS sent to and honored by the
   * backend, re-validated there against the resolved plan
   * (isDiscoveryModeAllowed) — never trusted as-is. Omitted → the plan's
   * default (ceiling) method.
   */
  method?: DiscoveryMode;
  channels: string[];
  /** Target currencies, if any — narrows which countries get searched per
   * region to ones where discovered businesses can realistically pay in
   * that currency. */
  currencies?: string[];
  /**
   * Set ONLY by the explicit "Find remaining leads with Live Discovery"
   * action: the id of the partial Instant run this separate live run
   * continues. Requires `method: "live"`.
   */
  followsJobId?: string;
  /**
   * Execution target: "cloud" (default, cloud worker pool) or "desktop" (local desktop worker).
   */
  execution_target?: "cloud" | "desktop";
};

export type LeadGenerationResponse = {
  leads: Lead[];
  /** What the run was asked for — server-clamped to remaining credits, NOT the slider. */
  requested: number;
  /** What the user typed/selected before any server-side clamp. */
  requestedByUser?: number;
  /** Leads actually saved by this run. Always distinct from `requested`. */
  delivered: number;
  /** requested - delivered (never negative). */
  shortfall: number;
  /** Server-reported run status for this call. */
  status: DiscoverRunStatus;
  shortfallReason?: ShortfallReason;
  /** Instant runs only: how faithfully results follow Opportunity Score. */
  ranking?: PoolRankingInfo;
  /** Instant runs only: a Live Discovery follow-up is OFFERED, never started. */
  liveFollowUp?: { available: boolean; remaining: number };
  followsJobId?: string;
  generated: number;
  cost: number;
  source: string;
  credits: {
    limit: number;
    used: number;
    remaining: number;
  };
  /** The scrape_jobs id — pass to subscribeToDiscoverJob() to watch it resolve. */
  jobId: string;
  /**
   * The discovery_plans id — present ONLY for a Live Discovery run
   * (method "live", including an explicit follow-up). Instant Pool and
   * Ranked Instant are pool-only and never carry one. Pass to
   * useLiveDiscoveryState() to render the live scouting UI.
   */
  planId?: string;
  /** The ACTUAL mode the backend used, derived server-side from the user's real plan — not necessarily what was requested. */
  mode: GenerationMode;
  /**
   * True only for a Live Discovery run: nothing has landed yet and results
   * will stream in under this job id. Instant runs are always complete when
   * the call returns (pending === false).
   */
  pending: boolean;
};

type DiscoverBackendResponse = {
  jobId: string;
  /** Present only when POST /v1/discover took the live-discovery branch. */
  planId?: string;
  mode: GenerationMode;
  /** "streaming" is only emitted by older servers that still backfilled live. */
  status: "queued" | "streaming" | "completed" | "completed_partial" | "failed";
  requested: number;
  requestedByUser?: number;
  delivered?: number;
  shortfall?: number;
  shortfallReason?: ShortfallReason;
  ranking?: PoolRankingInfo;
  liveFollowUp?: { available: boolean; remaining: number };
  followsJobId?: string;
  backgroundExpansionQueued?: boolean;
  results?: Array<{ businessId: string; opportunityScore: number | null }>;
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function dbRowToLead(row: Record<string, unknown>): Lead {
  const defaults = buildDefaultHydratedFields(row);
  return {
    id: row.id as number,
    userId: (row.user_id as number | null) ?? null,
    businessName: (row.business_name as string) ?? "",
    instagramHandle: (row.instagram_handle as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    website: (row.website as string | null) ?? null,
    phone: (row.phone as string | null) ?? null,
    niche: (row.niche as string | null) ?? null,
    category: (row.category as string | null) ?? null,
    location: (row.location as string | null) ?? null,
    status: (row.status as string) ?? "discovered",
    igFollowers: (row.ig_followers as string | null) ?? null,
    igBio: (row.ig_bio as string | null) ?? null,
    igLastPost: (row.ig_last_post as string | null) ?? null,
    igPostDescription: (row.ig_post_description as string | null) ?? null,
    brandingNotes: (row.branding_notes as string | null) ?? null,
    websiteNotes: (row.website_notes as string | null) ?? null,
    priority: (row.priority as string | null) ?? null,
    tags: (row.tags as string | null) ?? null,
    notes: (row.notes as string | null) ?? null,
    source: (row.source as string | null) ?? null,
    createdAt: (row.created_at as string) ?? new Date().toISOString(),
    updatedAt: (row.updated_at as string) ?? new Date().toISOString(),
    lastContactedAt: (row.last_contacted_at as string | null) ?? null,
    followUpAt: (row.follow_up_at as string | null) ?? null,
    businessId: (row.business_id as string | null) ?? null,
    opportunityScore: row.opportunity_score == null ? null : Number(row.opportunity_score),
    opportunityReason: (row.opportunity_reason as string | null) ?? null,
    opportunityAuditStatus: (row.opportunity_audit_status as string | null) ?? null,
    opportunityScoreSource: (row.opportunity_score_source as string | null) ?? null,
    opportunityAuditId: (row.opportunity_audit_id as string | null) ?? null,
    serviceProfileHash: (row.service_profile_hash as string | null) ?? null,
    recommendedServices: Array.isArray(row.recommended_services)
      ? (row.recommended_services as string[])
      : null,
    professionSlug: (row.profession_slug as string | null) ?? null,
    estimatedValue: row.estimated_value == null ? null : Number(row.estimated_value),
    assignedTo: (row.assigned_to as string | null) ?? null,
    ownerProfile: (row.owner_profile as OwnerProfile | null) ?? null,
    ownerEnrichedAt: (row.owner_enriched_at as string | null) ?? null,
    ...defaults,
  };
}

function leadToDbRow(body: Partial<Lead & CreateLeadBody>) {
  const row: Record<string, unknown> = {};
  if (body.businessName !== undefined) row.business_name = body.businessName;
  if (body.instagramHandle !== undefined) row.instagram_handle = body.instagramHandle;
  if (body.email !== undefined) row.email = body.email;
  if (body.website !== undefined) row.website = body.website;
  if (body.phone !== undefined) row.phone = body.phone;
  if (body.niche !== undefined) row.niche = body.niche;
  if (body.location !== undefined) row.location = body.location;
  if (body.status !== undefined) row.status = body.status;
  if (body.igFollowers !== undefined) row.ig_followers = body.igFollowers;
  if (body.igBio !== undefined) row.ig_bio = body.igBio;
  if (body.igLastPost !== undefined) row.ig_last_post = body.igLastPost;
  if (body.igPostDescription !== undefined) row.ig_post_description = body.igPostDescription;
  if (body.brandingNotes !== undefined) row.branding_notes = body.brandingNotes;
  if (body.websiteNotes !== undefined) row.website_notes = body.websiteNotes;
  if (body.priority !== undefined) row.priority = body.priority;
  if (body.tags !== undefined) row.tags = body.tags;
  if (body.notes !== undefined) row.notes = body.notes;
  if (body.source !== undefined) row.source = body.source;
  if (body.lastContactedAt !== undefined) row.last_contacted_at = body.lastContactedAt;
  if (body.followUpAt !== undefined) row.follow_up_at = body.followUpAt;
  if (body.estimatedValue !== undefined) row.estimated_value = body.estimatedValue;
  if (body.assignedTo !== undefined) row.assigned_to = body.assignedTo;
  if (body.ownerProfile !== undefined) row.owner_profile = body.ownerProfile;
  if (body.ownerEnrichedAt !== undefined) row.owner_enriched_at = body.ownerEnrichedAt;
  return row;
}

function backendModeToGenerationMode(mode: string): GenerationMode {
  if (mode === "live") return "scrape";
  if (mode === "instant_pool_ranked") return "premium";
  return "pool"; // instant_pool
}

async function currentCreditsSnapshot(userId: string) {
  const status = await UsageService.getUsageStatus(userId);
  return { limit: status.monthlyLimit, used: status.monthlyUsed, remaining: status.monthlyRemaining };
}

/**
 * Subscribes to a discover job's live results. Calls `onLead` for every new
 * CRM row (`leads`) that lands under this job id, and `onStatusChange`
 * whenever the job's `scrape_jobs` row moves (queued -> streaming ->
 * completed | completed_partial | cancelled | failed). Returns an unsubscribe
 * function.
 *
 * This is what makes both Free's Live Discovery AND a Starter/Pro Instant
 * Discovery shortfall's follow-up feel like one continuous stream — the
 * caller never needs to know which underlying path produced a given lead.
 */
export type DiscoverJobStatus = "queued" | "running" | "streaming" | "completed" | "completed_partial" | "cancelled" | "failed";

/** How often a non-terminal job is re-read as a fallback for lost realtime events. */
export const DISCOVER_RECONCILE_POLL_MS = 5_000;

export function subscribeToDiscoverJob(
  jobId: string,
  handlers: {
    onLead: (lead: Lead) => void;
    onStatusChange: (status: DiscoverJobStatus, resultsCount: number) => void;
  },
  options?: {
    requestedQuantity?: number;
  },
): () => void {
  if (!supabase) return () => {};

  const seenLeadIds = new Set<string | number>();
  const pendingHydrationIds = new Set<string | number>();
  let terminalStatus: DiscoverJobStatus | null = null;
  let terminalResultsCount = 0;
  let requestedQuantity: number | null = options?.requestedQuantity ?? null;
  let hasEmittedTerminal = false;
  let reconciled = false;
  let isReconciling = false;
  let unsubscribed = false;

  let lastNonTerminalKey = "";
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const stopPolling = () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  };

  const checkTerminalEmission = async () => {
    if (hasEmittedTerminal || !terminalStatus) return;

    // See decideTerminalEmission: a lost/delayed realtime event is recovered by
    // ONE reconciliation fetch; after that the terminal state is reported with
    // the leads actually seen instead of refetching forever (the old `completed`
    // branch had no such guard and could never finish).
    const decision = decideTerminalEmission({
      terminalStatus,
      terminalResultsCount,
      requestedQuantity: requestedQuantity ?? undefined,
      seenCount: seenLeadIds.size,
      reconciled,
      isReconciling,
    });
    if (decision === "reconcile") {
      await reconcile();
    } else if (decision === "emit") {
      hasEmittedTerminal = true;
      stopPolling();
      handlers.onStatusChange(
        terminalStatus,
        terminalStatus === "completed" ? seenLeadIds.size : Math.max(seenLeadIds.size, terminalResultsCount),
      );
    }
  };

  const processLead = (lead: Lead) => {
    if (unsubscribed || seenLeadIds.has(lead.id)) return;
    seenLeadIds.add(lead.id);
    pendingHydrationIds.delete(lead.id);
    handlers.onLead(lead);
    void checkTerminalEmission();
  };

  const handleRealtimeInsert = (rawRow: Record<string, unknown>) => {
    const fallbackLead = dbRowToLead(rawRow);
    if (seenLeadIds.has(fallbackLead.id) || pendingHydrationIds.has(fallbackLead.id)) return;

    // When the authoritative backend API is not configured (e.g. offline/unit tests),
    // preserve synchronous emission immediately.
    if (!getApiBaseUrl()) {
      processLead(fallbackLead);
      return;
    }

    pendingHydrationIds.add(fallbackLead.id);
    void (async () => {
      try {
        const res = await backendFetch<{ lead: Lead }>(`/v1/leads/${fallbackLead.id}`, {
          timeoutMs: 3500,
        });
        processLead(res?.lead ?? fallbackLead);
      } catch (err) {
        console.warn(`[subscribeToDiscoverJob] realtime hydration fallback for lead=${fallbackLead.id}:`, err);
        processLead(fallbackLead);
      } finally {
        pendingHydrationIds.delete(fallbackLead.id);
      }
    })();
  };

  const reconcile = async () => {
    if (isReconciling) return;
    isReconciling = true;
    try {
      const [missedLeads, { data: jobRow }] = await Promise.all([
        fetchHydratedLeadsForScrapeJob(jobId),
        supabase!.from("scrape_jobs").select("status, results_count, query").eq("id", jobId).maybeSingle(),
      ]);

      if (
        terminalStatus ||
        (jobRow &&
          (jobRow.status === "completed" ||
            jobRow.status === "completed_partial" ||
            jobRow.status === "cancelled" ||
            jobRow.status === "failed"))
      ) {
        reconciled = true;
      }

      if (jobRow?.query && typeof jobRow.query === "object" && "quantity" in jobRow.query) {
        const q = Number((jobRow.query as { quantity?: unknown }).quantity);
        if (!isNaN(q) && q > 0 && requestedQuantity === null) {
          requestedQuantity = q;
        }
      }

      for (const lead of missedLeads) {
        processLead(lead);
      }

      if (jobRow) {
        const st = jobRow.status as DiscoverJobStatus;
        const count = jobRow.results_count ?? 0;
        if (st === "completed" || st === "completed_partial" || st === "cancelled" || st === "failed") {
          terminalStatus = st;
          terminalResultsCount = count;
        } else {
          const key = `${st}:${count}`;
          if (key !== lastNonTerminalKey) {
            lastNonTerminalKey = key;
            handlers.onStatusChange(st, count);
          }
        }
      }
    } catch (err) {
      console.warn("[subscribeToDiscoverJob] reconciliation fetch failed (non-fatal):", err);
    } finally {
      isReconciling = false;
    }

    void checkTerminalEmission();
  };

  const handleStatusUpdate = (status: DiscoverJobStatus, count: number) => {
    if (status === "completed" || status === "completed_partial" || status === "cancelled" || status === "failed") {
      terminalStatus = status;
      terminalResultsCount = count;
      void checkTerminalEmission();
    } else {
      handlers.onStatusChange(status, count);
    }
  };

  const channel = supabase
    .channel(`discover-job-${jobId}`)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "leads", filter: `scrape_job_id=eq.${jobId}` },
      (payload) => handleRealtimeInsert(payload.new as Record<string, unknown>),
    )
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "scrape_jobs", filter: `id=eq.${jobId}` },
      (payload) => {
        const row = payload.new as { status: string; results_count: number; query?: { quantity?: number } };
        if (row.query?.quantity && requestedQuantity === null) {
          requestedQuantity = row.query.quantity;
        }
        handleStatusUpdate(row.status as DiscoverJobStatus, row.results_count ?? 0);
      },
    )
    .subscribe((status) => {
      if (status === "SUBSCRIBED") {
        void reconcile();
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.warn(`[subscribeToDiscoverJob] realtime ${status} for job ${jobId}; relying on polling reconciliation`);
      }
    });

  // Safety net: realtime delivery is best-effort. While the job is not yet
  // terminal, re-read the job row + leads on a slow interval so progress and
  // completion can never depend solely on a WebSocket event arriving.
  pollTimer = setInterval(() => {
    if (!hasEmittedTerminal) void reconcile();
  }, DISCOVER_RECONCILE_POLL_MS);

  return () => {
    unsubscribed = true;
    stopPolling();
    supabase?.removeChannel(channel);
  };
}

/**
 * Cancels an in-flight discover job. The worker will detect the status
 * change on its next per-lead loop iteration and stop cleanly.
 * Resolves with { jobId, status: "cancelled" } on success.
 * Throws ApiError if the job is already terminal (409) or not found (404).
 */
export async function cancelDiscoverJob(jobId: string): Promise<{ jobId: string; status: string }> {
  try {
    return await backendFetch<{ jobId: string; status: string }>(`/v1/discover/${jobId}/cancel`, { method: "POST" });
  } catch (err) {
    // Retry once on transient auth-verifier / session-expiry / timeout failures
    // so a stale token or brief JWKS hiccup never silently leaves a run burning credits.
    if (err instanceof ApiError && (err.status === 401 || err.status === 503 || err.status === 504)) {
      if (err.status === 401 && supabase) {
        try {
          await supabase.auth.refreshSession();
        } catch {
          // Proceed with retry even if refreshSession throws
        }
      } else {
        await new Promise((r) => setTimeout(r, 400));
      }
      return await backendFetch<{ jobId: string; status: string }>(`/v1/discover/${jobId}/cancel`, { method: "POST" });
    }
    throw err;
  }
}



async function requireUserId(): Promise<string> {
  if (!supabase) throw new ApiError(0, "Supabase not configured", {});
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new ApiError(401, "Not authenticated", {});
  return session.user.id;
}

/**
 * Distinguishes a genuine auth-level rejection (PostgREST refused the
 * request's JWT — wrong/rotated project keys, revoked token, etc.) from an
 * ordinary query error (network hiccup, RLS-filtered empty row, etc.).
 *
 * This matters because `getSession()` only checks the token's local expiry —
 * it never verifies the signature against the server — so a browser can
 * hold a session that looks valid locally while every authenticated REST
 * call to `profiles` is rejected with 401 by PostgREST itself. Without this
 * check, that failure was being swallowed and the app fell back to a
 * default "profile missing" user, which onboarding reads as
 * "onboarding not completed" — trapping the user in an onboarding loop
 * that can never succeed, instead of prompting them to sign in again.
 */
function isAuthRejection(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  // PGRST301: "JWT expired" / "JWT invalid" — PostgREST's auth-layer codes,
  // distinct from RLS or query errors (which come back as PGRST1xx/PGRST2xx
  // for other reasons, or simply an empty/filtered result set).
  if (error.code === "PGRST301") return true;
  const message = (error.message ?? "").toLowerCase();
  return message.includes("jwt") || message.includes("invalid authentication credentials");
}

/**
 * PGRST303 ("JWT issued at future") is a distinct auth rejection that is
 * NOT a broken/expired/wrong-project session — it means PostgREST's own
 * clock currently disagrees with the `iat` Supabase Auth stamped onto the
 * token (both server-side, both Supabase-managed; nothing the browser or
 * this app controls). The token itself is fine and the SAME session is
 * expected to work again once the two clocks re-agree, typically within
 * seconds. Treating this the same as a genuinely invalid session (i.e.
 * signing out) destroys a perfectly good session over a transient
 * condition and throws away the exact evidence needed to diagnose it.
 */
function isFutureIatRejection(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "PGRST303") return true;
  return (error.message ?? "").toLowerCase().includes("issued at future");
}

/**
 * Single canonical message/status for the confirmed-persistent PGRST303
 * condition (Supabase's own Auth-issuer/PostgREST-validator disagreement,
 * not a client-side or session problem). Shared by every throw site so the
 * message is consistent and callers (e.g. useSaveSettings's onError) can
 * pattern-match on it to specifically skip re-fetching `me` for this error
 * without changing behavior for any other 401.
 */
const FUTURE_IAT_ERROR_STATUS = 401;
const FUTURE_IAT_ERROR_MESSAGE = "Supabase authentication service is temporarily rejecting the session.";

/** True for the specific, non-retriable PGRST303 error surfaced by getMe()/updateSettings(). */
export function isFutureIatApiError(err: unknown): boolean {
  return err instanceof ApiError && err.status === FUTURE_IAT_ERROR_STATUS && err.message === FUTURE_IAT_ERROR_MESSAGE;
}

/**
 * Safely decodes only the non-secret claims of a JWT's payload segment.
 * Never call with intent to log the return value's raw input, and never
 * log `token` itself — only the fields pulled off the returned object.
 * Returns null if the token isn't a well-formed 3-part JWT.
 */
function decodeJwtClaims(token: string): { iss?: string; aud?: string; exp?: number; iat?: number; nbf?: number; sub?: string } | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const json = atob(padded);
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** Extracts the project ref (subdomain) from a Supabase URL, e.g.
 * "https://jsbxonmlhkrtuiivehwx.supabase.co" -> "jsbxonmlhkrtuiivehwx". */
function projectRefFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.split(".")[0];
  } catch {
    return null;
  }
}

/**
 * Diagnostic-only: on an auth rejection, safely log enough to distinguish a
 * JWT/project mismatch from every other possible cause, WITHOUT ever
 * logging the token itself or any other secret. Call this BEFORE signing
 * out — clearRejectedSession() destroys the very session we need to inspect.
 */
function logAuthRejectionDiagnostics(session: { access_token: string; expires_at?: number } | null | undefined, error: { code?: string; message?: string } | null | undefined) {
  const configuredUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  const configuredRef = projectRefFromUrl(configuredUrl);
  const claims = session?.access_token ? decodeJwtClaims(session.access_token) : null;
  const tokenRef = projectRefFromUrl(claims?.iss);

  // Client-observed "now", in whole seconds, matching JWT numeric-date
  // convention — needed to compute skew against `iat`/`nbf`. This is the
  // BROWSER's clock, not the Auth server's or PostgREST's; a mismatch here
  // only tells us this device's clock disagrees with the token, not which
  // of the two Supabase-side clocks (Auth issuer vs. PostgREST validator)
  // is actually off. See the summary string below for that caveat.
  const nowSeconds = Math.floor(Date.now() / 1000);
  const iatSkewSeconds = typeof claims?.iat === "number" ? claims.iat - nowSeconds : null;
  const nbfSkewSeconds = typeof claims?.nbf === "number" ? claims.nbf - nowSeconds : null;

  let summary: string | null = null;
  if (error?.code === "PGRST303") {
    summary =
      iatSkewSeconds !== null
        ? `JWT iat is ${iatSkewSeconds}s ahead of this browser's clock (browser clock is NOT the PostgREST validator — see note below).`
        : "PGRST303 received but iat claim was unreadable.";
  }

  console.error("[Mast:authRejection] PostgREST rejected the request's JWT", {
    postgrestErrorCode: error?.code ?? null,
    postgrestErrorMessage: error?.message ?? null,
    tokenPresent: !!session?.access_token,
    tokenLength: session?.access_token?.length ?? null,
    tokenIat: claims?.iat ?? null,
    tokenIatIso: typeof claims?.iat === "number" ? new Date(claims.iat * 1000).toISOString() : null,
    tokenNbf: claims?.nbf ?? null,
    tokenExpiresAt: session?.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
    browserNowSeconds: nowSeconds,
    browserNowIso: new Date(nowSeconds * 1000).toISOString(),
    iatMinusBrowserNowSeconds: iatSkewSeconds,
    nbfMinusBrowserNowSeconds: nbfSkewSeconds,
    tokenAud: claims?.aud ?? null,
    tokenIss: claims?.iss ?? null,
    tokenProjectRef: tokenRef,
    clientConfiguredUrl: configuredUrl ?? null,
    clientConfiguredProjectRef: configuredRef,
    projectRefsMatch: tokenRef && configuredRef ? tokenRef === configuredRef : null,
    summary,
    note:
      "iatMinusBrowserNowSeconds compares the token to THIS BROWSER's clock only. " +
      "PGRST303 means PostgREST's own clock (Supabase-managed infra) thinks iat is in " +
      "the future relative to ITSELF — that comparison happens entirely on Supabase's " +
      "side, between their Auth issuer and their PostgREST validator, and cannot be " +
      "observed from the browser or this app's backend. A large browser-vs-iat skew " +
      "here is suggestive but not proof of which Supabase-side clock is off.",
  });
}

/**
 * Handles a confirmed PostgREST auth-layer rejection. Always logs the safe
 * diagnostic snapshot first (before anything below can destroy the
 * evidence). Then either:
 *
 * - PGRST303 ("JWT issued at future" — see isFutureIatRejection doc above):
 *   preserves the session untouched. No signOut, no local session clear.
 *   The session is expected to keep working once Supabase's Auth-issuer
 *   and PostgREST-validator clocks re-agree.
 * - Every other auth rejection (expired/invalid JWT, revoked token,
 *   wrong-project token, etc.): unchanged prior behavior — local-only
 *   sign-out, since those sessions are genuinely bad and retrying with the
 *   same token will never succeed.
 *
 * Returns whether the session was preserved, so callers can pick an
 * accurate message instead of always saying "session expired".
 */
async function clearRejectedSession(
  session?: { access_token: string; expires_at?: number } | null,
  error?: { code?: string; message?: string } | null,
): Promise<{ sessionPreserved: boolean }> {
  if (session !== undefined || error !== undefined) {
    logAuthRejectionDiagnostics(session, error);
  }

  if (isFutureIatRejection(error)) {
    console.warn(
      "[Mast:authRejection] PGRST303 (JWT issued at future) — preserving session, NOT signing out. " +
        "This is a clock-skew condition between Supabase's Auth issuer and PostgREST validator, not an " +
        "invalid session. The same session is expected to work again shortly.",
    );
    return { sessionPreserved: true };
  }

  await supabase?.auth.signOut({ scope: "local" });
  return { sessionPreserved: false };
}

function isTransientRefreshError(error: { status?: number; name?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.name === "AuthRetryableFetchError") return true;
  if (typeof error.status === "number" && (error.status === 0 || error.status >= 500)) return true;
  const msg = (error.message ?? "").toLowerCase();
  return msg.includes("failed to fetch") || msg.includes("network") || msg.includes("timeout");
}

async function recoverSessionOnAuthRejection(
  session: { access_token: string; expires_at?: number; user: any },
  error: any,
) {
  if (!supabase) return { session: null, profile: null, activeProfile: null };

  console.warn("[Mast:getMe] profiles query rejected (stale/expired JWT); attempting session refresh before clearing.", {
    message: error?.message,
    code: error?.code,
  });

  const { data: refreshed, error: refreshError } = await supabase.auth.refreshSession();
  if (refreshError || !refreshed?.session) {
    if (isTransientRefreshError(refreshError)) {
      console.warn("[Mast:getMe] session refresh failed transiently — preserving local session.", {
        message: refreshError?.message,
        status: (refreshError as any)?.status,
      });
      throw new ApiError(503, refreshError?.message || "Temporary network error refreshing session", refreshError);
    }
    await clearRejectedSession(session, error);
    return { session: null, profile: null, activeProfile: null };
  }

  invalidateProfileCache();
  try {
    const res = await fetchProfileWithDedup(refreshed.session.user.id);
    return { session: refreshed.session, profile: res.profile, activeProfile: res.activeProfile };
  } catch (retryError: any) {
    if (retryError?.code === "PGRST116") {
      return { session: refreshed.session, profile: null, activeProfile: null };
    }
    if (isFutureIatRejection(retryError)) {
      logAuthRejectionDiagnostics(refreshed.session, retryError);
      throw new ApiError(FUTURE_IAT_ERROR_STATUS, FUTURE_IAT_ERROR_MESSAGE, retryError);
    }
    if (isAuthRejection(retryError)) {
      await clearRejectedSession(refreshed.session, retryError);
      return { session: null, profile: null, activeProfile: null };
    }
    return { session: refreshed.session, profile: null, activeProfile: null };
  }
}

async function enforceCapability(featureId: FeatureId): Promise<void> {
  const actorUserId = await requireUserId();
  const workspaceOwnerId = await getWorkspaceOwnerId();
  let plan: PlanId = "free";
  if (workspaceOwnerId !== actorUserId) {
    const account = await getAccount();
    plan = getDevPlanOverride() || ((account.subscription.plan as PlanId) || "free");
  } else {
    const { data: profile } = await supabase!
      .from("profiles")
      .select("subscription_plan")
      .eq("id", actorUserId)
      .single();
    plan = getDevPlanOverride() || ((profile?.subscription_plan as PlanId) || "free");
  }
  const permissions = buildPermissionsManager(plan);
  if (!permissions.can(featureId)) {
    throw new ApiError(403, `Access denied: feature '${featureId}' is restricted under your plan.`, {});
  }
}

export async function enforceTeamSeatLimit(): Promise<void> {
  const actorUserId = await requireUserId();
  const workspaceOwnerId = await getWorkspaceOwnerId();
  const account = await getAccount();
  const plan = getDevPlanOverride() || ((account.subscription.plan as PlanId) || "free");
  const permissions = buildPermissionsManager(plan);
  if (permissions.limits.isUnlimitedSeats) return;

  let activeMembersCount = 0;
  if (supabase) {
    const { count, error } = await supabase
      .from("workspace_members")
      .select("id", { count: "exact", head: true })
      .eq("owner_id", workspaceOwnerId)
      .eq("status", "active");
    if (!error && typeof count === "number") {
      activeMembersCount = count;
    } else if (workspaceOwnerId !== actorUserId) {
      activeMembersCount = 1;
    }
  }

  const currentSeatsCount = 1 + activeMembersCount;
  if (currentSeatsCount > permissions.limits.teamSeats) {
    throw new ApiError(
      403,
      `Active team members exceed the limit of ${permissions.limits.teamSeats} seat(s) for your plan.`,
      {},
    );
  }
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

// ─── Reset & Usage State checks (Lazy reset) ──────────────────────────────────

async function checkAndResetUsage(profile: any): Promise<any> {
  if (!supabase || !profile) return profile;

  const now = new Date();
  let dailyUsed = profile.daily_leads_used ?? 0;
  let monthlyUsed = profile.monthly_leads_used ?? 0;
  let dailyReset = profile.next_daily_reset;
  let monthlyReset = profile.next_monthly_reset;
  let activePlan = profile.subscription_plan || "free";
  let pendingPlan = profile.pending_plan_change || null;
  let needsUpdate = false;
  let monthlyResetTriggered = false;

  // Daily Reset check
  if (!dailyReset || new Date(dailyReset) <= now) {
    const previousResetAt = profile.next_daily_reset;
    const previousDailyUsed = profile.daily_leads_used ?? 0;
    dailyUsed = 0;
    dailyReset = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
    needsUpdate = true;
    maybeNotifyDailyCreditReset({
      userId: profile.id,
      previousResetAt,
      dailyLeadsUsed: previousDailyUsed,
      nowMs: now.getTime(),
    });
  }

  // Monthly Reset check
  if (!monthlyReset || new Date(monthlyReset) <= now) {
    monthlyUsed = 0;
    monthlyResetTriggered = true;

    // Apply pending downgrade plan on monthly cycle reset
    if (pendingPlan) {
      activePlan = pendingPlan;
      pendingPlan = null;
    }

    const nextMonth = new Date();
    nextMonth.setMonth(now.getMonth() + 1);
    monthlyReset = nextMonth.toISOString();
    needsUpdate = true;
  }

  if (needsUpdate) {
    console.log("[Mast:checkAndResetUsage] Lazy reset triggered for user", profile.id);
    const updateObj: Record<string, unknown> = {
      daily_leads_used: dailyUsed,
      monthly_leads_used: monthlyUsed,
      next_daily_reset: dailyReset,
      next_monthly_reset: monthlyReset,
    };

    // Only touch plan fields when the monthly branch actually recomputed them.
    // A daily-only reset must never re-write subscription_plan / pending_plan_change,
    // since doing so can clobber a plan change that committed concurrently elsewhere.
    if (monthlyResetTriggered) {
      updateObj.subscription_plan = activePlan;
      updateObj.pending_plan_change = pendingPlan;
    }

    // In-memory calculation only: direct client writes to profiles usage columns are restricted.
    // The authoritative database update is executed atomically on the backend
    // via try_increment_lead_usage upon the next credit-consuming action.
    return {
      ...profile,
      ...updateObj,
    };
  }

  return profile;
}

// ─── Profile Caching & In-flight Deduplication ────────────────────────────────
type ProfileCacheEntry = {
  userId: string;
  profile: any;
  activeProfile: any;
  fetchedAt: number;
};

let cachedProfileEntry: ProfileCacheEntry | null = null;
let profileInFlight: { userId: string; promise: Promise<{ profile: any; activeProfile: any }> } | null = null;
let cachedWorkspaceOwner: { userId: string; ownerId: string; fetchedAt: number } | null = null;
let workspaceOwnerInFlight: { userId: string; promise: Promise<string> } | null = null;

export function invalidateProfileCache() {
  cachedProfileEntry = null;
  profileInFlight = null;
  cachedWorkspaceOwner = null;
  workspaceOwnerInFlight = null;
}

export async function getWorkspaceOwnerId(): Promise<string> {
  const userId = await requireUserId();
  const now = Date.now();
  if (
    cachedWorkspaceOwner &&
    cachedWorkspaceOwner.userId === userId &&
    now - cachedWorkspaceOwner.fetchedAt < 30_000
  ) {
    return cachedWorkspaceOwner.ownerId;
  }

  if (workspaceOwnerInFlight && workspaceOwnerInFlight.userId === userId) {
    return workspaceOwnerInFlight.promise;
  }

  const promise = (async () => {
    try {
      const { data, error } = await supabase!
        .from("workspace_members")
        .select("owner_id")
        .eq("member_id", userId)
        .eq("status", "active")
        .maybeSingle();

      const ownerId = !error && data?.owner_id ? String(data.owner_id) : userId;
      cachedWorkspaceOwner = { userId, ownerId, fetchedAt: Date.now() };
      return ownerId;
    } catch {
      return userId;
    } finally {
      if (workspaceOwnerInFlight?.userId === userId) {
        workspaceOwnerInFlight = null;
      }
    }
  })();

  workspaceOwnerInFlight = { userId, promise };
  return promise;
}

export async function fetchProfileWithDedup(userId: string): Promise<{ profile: any; activeProfile: any }> {
  const now = Date.now();
  if (cachedProfileEntry && cachedProfileEntry.userId === userId && now - cachedProfileEntry.fetchedAt < 30_000) {
    return {
      profile: cachedProfileEntry.profile,
      activeProfile: cachedProfileEntry.activeProfile,
    };
  }

  if (profileInFlight && profileInFlight.userId === userId) {
    return profileInFlight.promise;
  }

  let promise!: Promise<{ profile: any; activeProfile: any }>;
  promise = (async () => {
    try {
      console.log("[Mast:fetchProfileWithDedup] profiles query → request started", { userId });
      const { data: profile, error } = await supabase!
        .from("profiles")
        .select("*")
        .eq("id", userId)
        .single();

      if (error) throw error;
      const activeProfile = profile ? await checkAndResetUsage(profile) : profile;
      cachedProfileEntry = {
        userId,
        profile,
        activeProfile,
        fetchedAt: Date.now(),
      };
      return { profile, activeProfile };
    } finally {
      if (profileInFlight?.promise === promise) {
        profileInFlight = null;
      }
    }
  })();

  profileInFlight = { userId, promise };
  return promise;
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

export async function getMe() {
  if (!supabase) return { user: null };
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return { user: null };

  let activeSession = session;
  let profile: any = null;
  let activeProfile: any = null;

  try {
    const res = await fetchProfileWithDedup(activeSession.user.id);
    profile = res.profile;
    activeProfile = res.activeProfile;
    console.log("[Mast:getMe] profiles query → success", { plan: profile?.subscription_plan ?? "none" });
  } catch (error: any) {
    if (error.code === "PGRST116") {
      console.warn("[Mast:getMe] profiles query → no row found (PGRST116).", { userId: activeSession.user.id });
    } else if (isFutureIatRejection(error)) {
      logAuthRejectionDiagnostics(activeSession, error);
      console.error(
        "[Mast:getMe] profiles query → PGRST303, session preserved, surfacing error (no retry, no sign-out)",
        { message: error.message, code: error.code },
      );
      throw new ApiError(FUTURE_IAT_ERROR_STATUS, FUTURE_IAT_ERROR_MESSAGE, error);
    } else if (isAuthRejection(error)) {
      const recovered = await recoverSessionOnAuthRejection(activeSession, error);
      if (!recovered.session) {
        return { user: null };
      }
      activeSession = recovered.session;
      profile = recovered.profile;
      activeProfile = recovered.activeProfile;
    } else {
      console.error("[Mast:getMe] profiles query → error", { message: error.message, code: error.code });
    }
  }

  const emailConfirmed = activeSession.user.email_confirmed_at ? true : false;
  if (!activeProfile && profile) {
    activeProfile = await checkAndResetUsage(profile);
  }

  let resolvedPlan = getDevPlanOverride() || ((activeProfile?.subscription_plan as PlanId) || "free");
  let bonusCredits = Math.max(0, Number(activeProfile?.bonus_credits ?? 0));
  let monthlyUsed = activeProfile?.monthly_leads_used ?? 0;
  let dailyUsed = activeProfile?.daily_leads_used ?? 0;
  let pendingPlanChange: PlanId | null = (activeProfile?.pending_plan_change as PlanId | null) || null;

  try {
    const workspaceOwnerId = await getWorkspaceOwnerId();
    if (workspaceOwnerId !== activeSession.user.id) {
      const sharedAcc = await backendFetch<{
        subscription: { plan: PlanId; pendingPlanChange: PlanId | null };
        credits: { used: number; bonusCredits: number };
        dailyUsage: { used: number };
      }>("/v1/account");
      resolvedPlan = getDevPlanOverride() || sharedAcc.subscription.plan || resolvedPlan;
      bonusCredits = sharedAcc.credits.bonusCredits ?? bonusCredits;
      monthlyUsed = sharedAcc.credits.used ?? monthlyUsed;
      dailyUsed = sharedAcc.dailyUsage.used ?? dailyUsed;
      pendingPlanChange = sharedAcc.subscription.pendingPlanChange ?? null;
    }
  } catch {
    // Non-fatal fallback to user's own profile when backend is offline
  }

  const permissions = buildPermissionsManager(resolvedPlan);
  const monthlyLimit = permissions.limits.monthlyOpportunities + bonusCredits;
  const monthlyRemaining = Math.max(0, permissions.limits.monthlyOpportunities - monthlyUsed) + bonusCredits;

  const user: AuthUser = {
    id: activeSession.user.id,
    fullName: activeProfile?.full_name || activeSession.user.user_metadata?.full_name || activeSession.user.user_metadata?.fullName || "",
    email: activeSession.user.email || "",
    plan: resolvedPlan,
    subscriptionStatus: "active",
    creditsLimit: monthlyLimit,
    creditsUsed: monthlyUsed,
    creditsRemaining: monthlyRemaining,
    emailConfirmed,
    monthlyLeadsUsed: monthlyUsed,
    dailyLeadsUsed: dailyUsed,
    nextDailyReset: activeProfile?.next_daily_reset ?? null,
    nextMonthlyReset: activeProfile?.next_monthly_reset ?? null,
    pendingPlanChange,
    workspaceStatus: (activeProfile?.settings as Record<string, any>)?.workspaceStatus || "active",
    onboardingCompleted: (activeProfile?.settings as Record<string, any>)?.onboardingCompleted === "true",
    // Phase 7: expose internal_role for ops dashboard gating (null for all regular users).
    internalRole: (activeProfile?.internal_role as AuthUser["internalRole"]) ?? null,
    avatarUrl: (activeProfile?.settings as Record<string, any>)?.avatarUrl || null,
  };
  return { user };
}

export async function login(body: { email: string; password: string }) {
  if (!supabase) throw new Error("Supabase is not configured.");
  console.log("[Mast:login] signInWithPassword → request started", { email: body.email });
  const { data, error } = await supabase.auth.signInWithPassword({ email: body.email, password: body.password });
  if (error) { console.error("[Mast:login] error", { message: error.message }); throw error; }
  if (!data.user) throw new Error("No user found");
  const me = await getMe();
  if (!me.user) throw new Error("Failed to load user profile");
  return { user: me.user };
}

export async function signup(body: { fullName: string; email: string; password: string; phoneNumber?: string }) {
  if (!supabase) throw new Error("Supabase is not configured.");
  console.log("[Mast:signup] signUp → request started", { email: body.email });
  const { data, error } = await supabase.auth.signUp({
    email: body.email,
    password: body.password,
    options: {
      emailRedirectTo: `${window.location.origin}/auth/callback`,
      data: { full_name: body.fullName, phone_number: body.phoneNumber || "" },
    },
  });
  if (error) { console.error("[Mast:signup] error", { message: error.message }); throw error; }
  if (!data.user) throw new Error("Registration failed");
  if (!data.session) {
    return { user: null, needsEmailVerification: true, pendingUserId: data.user.id };
  }
  const me = await getMe();
  return { user: me.user ?? null, needsEmailVerification: false };
}

export async function logout() {
  invalidateProfileCache();
  if (!supabase) return { success: true };
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
  return { success: true };
}

export async function startGoogleLogin() {
  if (!supabase) throw new Error("Supabase is not configured.");
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      skipBrowserRedirect: true,
      redirectTo: `${window.location.origin}/auth/callback`,
      queryParams: {
        prompt: "select_account",
      },
    },
  });
  if (error) throw error;
  return { url: data.url };
}

// ─── Account (Supabase-only) ──────────────────────────────────────────────────

function buildAccountFromProfile(userId: string, activeProfile: any): Account {
  const resolvedPlan = getDevPlanOverride() || ((activeProfile?.subscription_plan as PlanId) || "free");
  const permissions = buildPermissionsManager(resolvedPlan);
  const planConfig = getPlan(permissions.plan);

  const bonusCredits = Math.max(0, Number(activeProfile?.bonus_credits ?? 0));
  const dailyLimitBonus = Math.max(0, Number(activeProfile?.daily_limit_bonus ?? 0));

  const dailyLimit = permissions.limits.dailyOpportunities + dailyLimitBonus;
  const monthlyLimit = permissions.limits.monthlyOpportunities + bonusCredits;

  const dailyUsed = activeProfile?.daily_leads_used ?? 0;
  const monthlyUsed = activeProfile?.monthly_leads_used ?? 0;

  const dailyRemaining = Math.max(0, dailyLimit - dailyUsed);
  const monthlyRemaining = Math.max(0, permissions.limits.monthlyOpportunities - monthlyUsed) + bonusCredits;

  // Determine allowed channels from permissions
  const allowedChannels: string[] = ["email", "phone"];
  if (permissions.can("instagramChannel")) allowedChannels.push("instagram");
  if (permissions.can("websiteChannel")) allowedChannels.push("website");

  return {
    user: {
      id: userId,
      fullName: activeProfile?.full_name ?? "",
      email: activeProfile?.email ?? "",
      plan: permissions.plan,
      subscriptionStatus: "active",
    },
    subscription: {
      plan: permissions.plan,
      name: planConfig.name,
      status: "active",
      priceMonthly: planConfig.priceMonthly,
      billingPeriodStartedAt: null,
      billingPeriodEndsAt: activeProfile?.next_monthly_reset || null,
      pendingPlanChange: (activeProfile?.pending_plan_change as PlanId) || null,
    },
    credits: { limit: monthlyLimit, used: monthlyUsed, remaining: monthlyRemaining, bonusCredits },
    dailyUsage: {
      used: dailyUsed,
      limit: dailyLimit,
      remaining: dailyRemaining,
      bonus: dailyLimitBonus,
      resetsAt: activeProfile?.next_daily_reset || null,
    },
    monthlyUsage: {
      used: monthlyUsed,
      limit: monthlyLimit,
      remaining: monthlyRemaining,
      resetsAt: activeProfile?.next_monthly_reset || null,
    },
    limits: {
      maxLeadRequest: planConfig.maxLeadRequest,
      allowedChannels,
      allowInstantPool: permissions.can("instantPool"),
      allowPremiumPool: permissions.can("premiumPool"),
      allowApiAccess: permissions.plan !== "free" && permissions.plan !== "starter",
    },
    plans: PLANS,
  };
}

export async function getAccount(): Promise<Account> {
  const userId = await requireUserId();
  try {
    const workspaceOwnerId = await getWorkspaceOwnerId();
    if (workspaceOwnerId !== userId) {
      const remote = await backendFetch<{
        user: { id: string; fullName: string; email: string; plan: PlanId; subscriptionStatus: string };
        subscription: { plan: PlanId; status: string; pendingPlanChange: PlanId | null };
        credits: { limit: number; used: number; remaining: number; bonusCredits: number };
        dailyUsage: { used: number; limit: number; remaining: number; bonus: number };
        monthlyUsage: { used: number; limit: number; remaining: number };
      }>("/v1/account");
      const syntheticProfile = {
        full_name: remote.user.fullName,
        email: remote.user.email,
        subscription_plan: remote.subscription.plan,
        subscription_status: remote.subscription.status,
        pending_plan_change: remote.subscription.pendingPlanChange,
        bonus_credits: remote.credits.bonusCredits,
        daily_limit_bonus: remote.dailyUsage.bonus,
        daily_leads_used: remote.dailyUsage.used,
        monthly_leads_used: remote.monthlyUsage.used,
      };
      return buildAccountFromProfile(userId, syntheticProfile);
    }
    const { activeProfile } = await fetchProfileWithDedup(userId);
    return buildAccountFromProfile(userId, activeProfile);
  } catch (error: any) {
    throw new ApiError(500, error.message || "Failed to load account profile", error);
  }
}

export async function updateSubscription(plan: PlanId): Promise<Account> {
  const userId = await requireUserId();

  // In pre-launch without Creem payment integration, self-assigning paid plans is disabled.
  if (plan !== "free") {
    throw new ApiError(
      402,
      "Payment gateway integration pending. Self-upgrading to paid plans is currently disabled.",
    );
  }

  // Route subscription change through the server-authoritative endpoint.
  // Direct client-side updates to profiles.subscription_plan are restricted by column privileges.
  const response = await backendFetch<{
    success: boolean;
    plan: string;
    profile: Record<string, unknown>;
  }>("/v1/account/subscription", {
    method: "POST",
    body: JSON.stringify({ plan }),
  });

  invalidateProfileCache();
  const updatedProfile = response.profile ?? (await supabase!.from("profiles").select("*").eq("id", userId).single()).data;
  return buildAccountFromProfile(userId, updatedProfile);
}

// ─── Leads (Authoritative /v1/leads with safe chunked pagination) ─────────────

const SERVER_LEADS_CHUNK_SIZE = 500;
const MAX_CLIENT_LEADS_FETCH = 10_000;
const MAX_JOB_HYDRATION_LEADS = 2_000;

function buildLeadsQueryString(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined || val === null || val === "") continue;
    qs.set(key, String(val));
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : "";
}

async function fetchHydratedLeadsForScrapeJob(jobId: string): Promise<Lead[]> {
  if (getApiBaseUrl()) {
    try {
      const collected: Lead[] = [];
      const seenIds = new Set<number>();
      let cursor: string | null = null;

      while (collected.length < MAX_JOB_HYDRATION_LEADS) {
        const remaining = MAX_JOB_HYDRATION_LEADS - collected.length;
        const chunkLimit = Math.min(SERVER_LEADS_CHUNK_SIZE, remaining);
        const qs = buildLeadsQueryString({
          scrapeJobId: jobId,
          order: "asc",
          limit: chunkLimit,
          ...(cursor ? { cursor } : {}),
        });
        const pageRes = await backendFetch<LeadsResponse>(`/v1/leads${qs}`, { timeoutMs: 8000 });
        const batch = Array.isArray(pageRes.leads) ? pageRes.leads : [];
        for (const lead of batch) {
          if (!seenIds.has(lead.id)) {
            seenIds.add(lead.id);
            collected.push(lead);
          }
        }
        if (!pageRes.pagination?.hasMore || !pageRes.pagination?.nextCursor || batch.length === 0) {
          break;
        }
        cursor = pageRes.pagination.nextCursor;
      }

      return collected;
    } catch (err) {
      console.warn(`[Mast:fetchHydratedLeadsForScrapeJob] /v1/leads fallback for job=${jobId}:`, err);
    }
  }

  const { data: rows, error } = await supabase!
    .from("leads")
    .select("*")
    .eq("scrape_job_id", jobId)
    .order("created_at", { ascending: true });
  if (error) throw new ApiError(500, error.message, error);
  return (rows ?? []).map((r) => dbRowToLead(r as Record<string, unknown>));
}

export async function getLeads(params: Record<string, string | number | undefined> = {}): Promise<LeadsResponse> {
  const rawLimit = Number(params.limit ?? 100);
  const requestedLimit = Number.isFinite(rawLimit) && rawLimit >= 1
    ? Math.min(Math.floor(rawLimit), MAX_CLIENT_LEADS_FETCH)
    : 100;
  const rawPage = Number(params.page ?? 1);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const explicitCursor = typeof params.cursor === "string" && params.cursor.trim() ? params.cursor.trim() : undefined;

  // Primary path: authoritative server-side GET /v1/leads (joins businesses with
  // workspace-scoped authorization and sanitized provenance projection).
  if (getApiBaseUrl()) {
    const isSinglePageRequest =
      Boolean(explicitCursor) || page > 1 || requestedLimit <= SERVER_LEADS_CHUNK_SIZE;

    if (isSinglePageRequest) {
      const qs = buildLeadsQueryString({
        ...params,
        page,
        limit: Math.min(requestedLimit, SERVER_LEADS_CHUNK_SIZE),
        ...(explicitCursor ? { cursor: explicitCursor } : {}),
      });
      return backendFetch<LeadsResponse>(`/v1/leads${qs}`);
    }

    // Multi-chunk pagination for large requests (> 500) so callers never hit
    // PostgREST's 1,000-row silent truncation while remaining strictly bounded.
    const collected: Lead[] = [];
    const seenIds = new Set<number>();
    let total = 0;
    let hasMore = false;
    let nextCursor: string | null = null;
    let currentPage = 1;
    let cursor: string | null = null;
    const hasSearch = Boolean(params.search && String(params.search).trim());

    while (collected.length < requestedLimit) {
      const chunkLimit = Math.min(SERVER_LEADS_CHUNK_SIZE, requestedLimit - collected.length);
      const qs = buildLeadsQueryString({
        search: params.search,
        status: params.status,
        niche: params.niche,
        scrapeJobId: params.scrapeJobId,
        order: params.order,
        limit: chunkLimit,
        ...(cursor && !hasSearch ? { cursor } : { page: currentPage }),
      });

      const pageRes = await backendFetch<LeadsResponse>(`/v1/leads${qs}`);
      const batch = Array.isArray(pageRes.leads) ? pageRes.leads : [];
      for (const lead of batch) {
        if (!seenIds.has(lead.id)) {
          seenIds.add(lead.id);
          collected.push(lead);
        }
      }

      total = pageRes.pagination?.total ?? Math.max(total, collected.length);
      hasMore = Boolean(pageRes.pagination?.hasMore);
      nextCursor = pageRes.pagination?.nextCursor ?? null;

      if (!hasMore || batch.length === 0) {
        break;
      }
      if (!hasSearch && nextCursor) {
        cursor = nextCursor;
      } else {
        currentPage += 1;
      }
    }

    const effectiveTotal = Math.max(total, collected.length);
    const remainingAfterRequested = hasMore || collected.length < effectiveTotal;
    return {
      leads: collected,
      pagination: {
        page: 1,
        limit: requestedLimit,
        total: effectiveTotal,
        totalPages: Math.max(1, Math.ceil(effectiveTotal / requestedLimit)),
        hasMore: remainingAfterRequested,
        nextPage: remainingAfterRequested ? 2 : null,
        nextCursor: remainingAfterRequested ? nextCursor : null,
      },
    };
  }

  // Fallback path when VITE_API_BASE_URL is unset (offline/dev): chunked direct
  // Supabase pagination (<= 500 rows/query) to prevent silent 1,000-row truncation.
  const userId = await getWorkspaceOwnerId();
  const buildBaseQuery = () => {
    let q = supabase!.from("leads").select("*", { count: "exact" }).eq("user_id", userId);
    if (params.search) {
      const s = `%${String(params.search).replace(/[,()]/g, " ").trim()}%`;
      q = q.or(`business_name.ilike.${s},email.ilike.${s},instagram_handle.ilike.${s}`);
    }
    if (params.status) q = q.eq("status", params.status);
    if (params.niche) q = q.eq("niche", params.niche);
    return q.order("created_at", { ascending: false }).order("id", { ascending: false });
  };

  const collected: Lead[] = [];
  const seenIds = new Set<number>();
  let totalCount: number | null = null;
  let offset = (page - 1) * requestedLimit;

  while (collected.length < requestedLimit) {
    const chunkLimit = Math.min(SERVER_LEADS_CHUNK_SIZE, requestedLimit - collected.length);
    const { data, error, count } = await buildBaseQuery().range(offset, offset + chunkLimit - 1);
    if (error) throw new ApiError(500, error.message, error);
    if (typeof count === "number") totalCount = count;
    const rows = data ?? [];
    for (const row of rows) {
      const mapped = dbRowToLead(row as Record<string, unknown>);
      if (!seenIds.has(mapped.id)) {
        seenIds.add(mapped.id);
        collected.push(mapped);
      }
    }
    if (rows.length < chunkLimit) break;
    offset += rows.length;
  }

  const total = totalCount ?? collected.length;
  const hasMore = (page - 1) * requestedLimit + collected.length < total;
  return {
    leads: collected,
    pagination: {
      page,
      limit: requestedLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / requestedLimit)),
      hasMore,
      nextPage: hasMore ? page + 1 : null,
      nextCursor: null,
    },
  };
}

export async function getLead(id: number | string): Promise<Lead> {
  if (getApiBaseUrl()) {
    const res = await backendFetch<{ lead: Lead }>(`/v1/leads/${id}`);
    return res.lead;
  }
  const userId = await getWorkspaceOwnerId();
  const { data, error } = await supabase!.from("leads").select("*").eq("id", id).eq("user_id", userId).single();
  if (error) throw new ApiError(404, "Lead not found", error);
  return dbRowToLead(data);
}

export async function createLead(body: CreateLeadBody): Promise<Lead> {
  const userId = await requireUserId();
  
  // Call atomic RPC create_crm_lead which handles quota check, dynamic plan limit lookup,
  // atomic credit reservation, and lead insertion in a single transaction with rollback safety.
  const { data, error } = await supabase!.rpc("create_crm_lead", {
    p_lead: body as unknown as Record<string, unknown>,
  });

  if (error) {
    if (error.code === "54000" || error.message?.includes("quota exceeded")) {
      throw new ApiError(400, "Daily or monthly lead quota exceeded. Upgrade your plan for more leads.", error);
    }
    throw new ApiError(500, error.message, error);
  }

  return dbRowToLead(data);
}

export async function updateLead(id: number, body: UpdateLeadBody): Promise<Lead> {
  const userId = await getWorkspaceOwnerId();

  // updateLead is the general-purpose lead data-access function: ordinary
  // CRM status changes, follow-up updates, notes/metadata updates, and
  // outreach "Mark Sent" actions all go through here for every plan. The
  // `pipeline` capability gates the Pipeline Kanban feature itself (see
  // dashboard.pipeline.tsx's drag/reorder handlers and getPipelineStats()
  // above), not ordinary lead field updates — it must not be enforced here.
  const row = leadToDbRow(body as Partial<Lead>);
  row.updated_at = new Date().toISOString();
  const { data, error } = await supabase!.from("leads").update(row).eq("id", id).eq("user_id", userId).select().single();
  if (error) throw new ApiError(500, error.message, error);
  return dbRowToLead(data);
}

export async function deleteLead(id: number): Promise<void> {
  const userId = await getWorkspaceOwnerId();
  const { error } = await supabase!.from("leads").delete().eq("id", id).eq("user_id", userId);
  if (error) throw new ApiError(500, error.message, error);
}

export async function bulkUpdateLeads(body: { ids: number[]; updates: UpdateLeadBody }): Promise<BulkUpdateResult> {
  await Promise.all(body.ids.map((id) => updateLead(id, body.updates)));
  return { updated: body.ids.length };
}

export async function bulkDeleteLeads(body: { ids: number[] }): Promise<BulkDeleteResult> {
  const userId = await getWorkspaceOwnerId();
  const { error } = await supabase!.from("leads").delete().in("id", body.ids).eq("user_id", userId);
  if (error) throw new ApiError(500, error.message, error);
  return { deleted: body.ids.length };
}

export async function bulkImportLeads(body: { leads: CreateLeadBody[] }): Promise<BulkImportResult> {
  const userId = await getWorkspaceOwnerId();

  // ── Fetch ALL existing leads for this user via bounded 500-row chunks ──
  // Paginates past PostgREST's 1,000-row default ceiling so dedup stays complete.
  const existingRows: Array<Record<string, unknown>> = [];
  let dedupOffset = 0;
  while (true) {
    const { data: chunk, error: fetchErr } = await supabase!
      .from("leads")
      .select("id, business_id, business_name, email, instagram_handle, website, phone")
      .eq("user_id", userId)
      .order("id", { ascending: true })
      .range(dedupOffset, dedupOffset + SERVER_LEADS_CHUNK_SIZE - 1);
    if (fetchErr) throw new ApiError(500, fetchErr.message, fetchErr);
    const rows = chunk ?? [];
    existingRows.push(...rows);
    if (rows.length < SERVER_LEADS_CHUNK_SIZE) break;
    dedupOffset += rows.length;
  }

  // ── Build identity index for O(1) lookups ──
  const byEmail = new Set<string>();
  const byHandle = new Set<string>();
  const byDomain = new Set<string>();
  const byPhone = new Set<string>();
  const byNameKey = new Set<string>();

  const normEmail = (v: string | null) => (v ? v.trim().toLowerCase() : "");
  const normHandle = (v: string | null) => (v ? v.trim().toLowerCase().replace(/^@/, "") : "");
  const normDomain = (v: string | null) => {
    if (!v) return "";
    let u = v.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "");
    u = (u.split(/[/?#]/)[0] ?? "").replace(/[./]+$/, "");
    return u;
  };
  const normPhone = (v: string | null) => {
    if (!v) return "";
    let digits = v.replace(/\D/g, "");
    if (digits.length > 7 && digits.startsWith("1")) {
      digits = digits.slice(1);
    }
    return digits;
  };
  const normName = (v: string | null) => (v ? v.trim().toLowerCase().replace(/[^a-z0-9]/g, "") : "");

  for (const row of existingRows ?? []) {
    const e = normEmail(row.email as string | null);
    if (e) byEmail.add(e);
    const h = normHandle(row.instagram_handle as string | null);
    if (h) byHandle.add(h);
    const d = normDomain(row.website as string | null);
    if (d) byDomain.add(d);
    const p = normPhone(row.phone as string | null);
    if (p) byPhone.add(p);
    const n = normName(row.business_name as string | null);
    if (n) byNameKey.add(n);
  }

  /** Check if a CreateLeadBody matches any existing record */
  function isDuplicate(lead: CreateLeadBody): boolean {
    const email = normEmail(lead.email ?? null);
    if (email && byEmail.has(email)) return true;
    const handle = normHandle(lead.instagramHandle ?? null);
    if (handle && byHandle.has(handle)) return true;
    const domain = normDomain(lead.website ?? null);
    if (domain && byDomain.has(domain)) return true;
    const phone = normPhone(lead.phone ?? null);
    if (phone && byPhone.has(phone)) return true;
    // Business name is the weakest signal — only use when no stronger identity exists
    const hasStronger = email || handle || domain || phone;
    if (!hasStronger) {
      const nameKey = normName(lead.businessName ?? null);
      if (nameKey && byNameKey.has(nameKey)) return true;
    }
    return false;
  }

  // ── Partition into new vs duplicate ──
  const newLeads: Array<{ index: number; lead: CreateLeadBody }> = [];
  let skipped = 0;
  for (const [index, lead] of body.leads.entries()) {
    if (isDuplicate(lead)) {
      skipped += 1;
    } else {
      newLeads.push({ index, lead });
    }
  }

  // Only check allowance for the truly-new rows
  if (newLeads.length > 0) {
    await UsageService.checkAllowance(userId, newLeads.length);
  }

  const leads: Lead[] = [];
  const errors: Array<{ row: number; reason: string }> = [];
  for (const { index, lead } of newLeads) {
    try {
      const created = await createLead(lead);
      leads.push(created);
      // Also add the newly created lead to the index so subsequent rows
      // within the same batch cannot duplicate it (race-safe within batch).
      const e = normEmail(lead.email ?? null);
      if (e) byEmail.add(e);
      const h = normHandle(lead.instagramHandle ?? null);
      if (h) byHandle.add(h);
      const d = normDomain(lead.website ?? null);
      if (d) byDomain.add(d);
      const p = normPhone(lead.phone ?? null);
      if (p) byPhone.add(p);
      const n = normName(lead.businessName ?? null);
      if (n) byNameKey.add(n);
    } catch (err) {
      errors.push({ row: index + 1, reason: err instanceof Error ? err.message : "Import failed" });
    }
  }
  return { imported: leads.length, skipped, failed: errors.length, leads, errors };
}

// Lead generation is handled by the external Python backend.
// When disconnected or during local operations, we validate limits and return mock leads.
export async function generateLeads(body: LeadGenerationRequest): Promise<LeadGenerationResponse> {
  const actorUserId = await requireUserId();
  const workspaceOwnerId = await getWorkspaceOwnerId();

  let resolvedPlan: PlanId = "free";
  if (workspaceOwnerId !== actorUserId) {
    const account = await getAccount();
    resolvedPlan = getDevPlanOverride() || ((account.subscription.plan as PlanId) || "free");
    if (account.dailyUsage.remaining <= 0) {
      throw new ApiError(429, "Daily opportunity limit reached", {});
    }
    if (account.monthlyUsage.remaining <= 0) {
      throw new ApiError(429, "Monthly credit limit reached", {});
    }
  } else {
    await UsageService.checkAllowance(actorUserId, body.quantity);
    const { data: profile, error: profileErr } = await supabase!.from("profiles").select("*").eq("id", actorUserId).single();
    if (profileErr) throw new ApiError(500, profileErr.message, profileErr);
    const activeProfile = await checkAndResetUsage(profile);
    resolvedPlan = getDevPlanOverride() || ((activeProfile?.subscription_plan as PlanId) || "free");
  }
  const permissions = buildPermissionsManager(resolvedPlan);

  const requiredChannels: Record<string, FeatureId> = {
    instagram: "instagramChannel",
    website: "websiteChannel",
  };
  for (const ch of body.channels) {
    const feat = requiredChannels[ch];
    if (feat && !permissions.can(feat)) {
      throw new ApiError(403, `Channel ${ch} is restricted under your plan.`, {});
    }
  }
  // Same validation the server runs (src/lib/geo/scope.ts) so the pre-flight
  // can never disagree with the enforced rule.
  const geo = validateDiscoveryRegion(body.region, { regionalSearch: permissions.can("regionalSearch") });
  if (!geo.ok) {
    throw new ApiError(geo.code === "invalid_region" ? 400 : 403, geo.message, {});
  }

  // Discovery Method: fast-fail pre-check only — the gateway
  // (src/server/routes/discover.ts) re-validates this itself
  // (isDiscoveryModeAllowed) and is the authoritative enforcement, exactly
  // like the channel/region checks above. `body.mode` (legacy) is still
  // NOT sent — it's informational-only and superseded by `method`, which
  // the backend actually reads and honors.
  if (body.method && !isDiscoveryModeAllowed(resolvedPlan, body.method)) {
    throw new ApiError(403, `The '${body.method}' discovery method requires a higher plan.`, {});
  }

  const backendResponse = await backendFetch<DiscoverBackendResponse>("/v1/discover", {
    method: "POST",
    body: JSON.stringify({
      quantity: body.quantity,
      region: geo.region,
      niche: body.niche,
      channels: body.channels,
      currencies: body.currencies ?? [],
      method: body.method,
      followsJobId: body.followsJobId,
      execution_target: body.execution_target ?? "cloud",
    }),
  });

  const credits =
    workspaceOwnerId !== actorUserId
      ? await getAccount().then((a) => ({
          used: a.credits.used,
          limit: a.credits.limit,
          remaining: a.credits.remaining,
        }))
      : await currentCreditsSnapshot(actorUserId);
  const mode = backendModeToGenerationMode(backendResponse.mode);

  if (backendResponse.status === "queued") {
    // Free tier — nothing has been delivered yet. Caller must subscribe via
    // subscribeToDiscoverJob(jobId, ...) to receive leads as they stream in.
    return {
      leads: [],
      requested: backendResponse.requested,
      requestedByUser: backendResponse.requestedByUser,
      delivered: 0,
      shortfall: backendResponse.requested,
      status: "queued",
      followsJobId: backendResponse.followsJobId,
      generated: 0,
      cost: 0,
      source: "live_scrape",
      credits,
      jobId: backendResponse.jobId,
      planId: backendResponse.planId,
      mode,
      pending: true,
    };
  }

  // Instant Discovery — whatever the pool already had is in `leads` by now;
  // hydrate via authoritative `/v1/leads?scrapeJobId=...` so Discover results
  // immediately carry business identity, rating/reviews, and sanitized provenance.
  const leads = await fetchHydratedLeadsForScrapeJob(backendResponse.jobId);
  const delivered = backendResponse.delivered ?? leads.length;

  return {
    leads,
    requested: backendResponse.requested,
    requestedByUser: backendResponse.requestedByUser,
    delivered,
    shortfall: backendResponse.shortfall ?? Math.max(0, backendResponse.requested - delivered),
    status: backendResponse.status,
    shortfallReason: backendResponse.shortfallReason ?? null,
    ranking: backendResponse.ranking,
    liveFollowUp: backendResponse.liveFollowUp,
    generated: leads.length,
    cost: leads.length,
    source: backendResponse.mode,
    credits,
    jobId: backendResponse.jobId,
    // Instant runs are pool-only: no plan, no scouts. (An older server that
    // still queued a live backfill would send planId + "streaming"; honoring
    // that keeps a mixed-version deploy from hiding live results.)
    planId: backendResponse.planId,
    mode,
    pending: backendResponse.status === "streaming",
  };
}

// ─── Opportunity Intelligence (Part 3, Phase 8) ────────────────────────────────
// All calls go through backendFetch — same gateway as /v1/discover — never a
// second AI implementation on the frontend. Every shape here mirrors
// mast-backend src/routes/intelligence.ts's response bodies exactly.

export type OpportunityExplanationReason = {
  component: "website" | "branding" | "social" | "growth" | "newness";
  label: string;
  detail: string;
  weight: number;
  value: number;
};

export type OpportunityExplanation = {
  score: number;
  professionSlug: string;
  professionMatch: "strong" | "moderate" | "weak";
  reasons: OpportunityExplanationReason[];
  summary: string;
};

/** Deterministic — reads the real Opportunity Score breakdown, not AI. Available on every plan. */
export async function getOpportunityExplanation(leadId: number | string): Promise<OpportunityExplanation> {
  return backendFetch<OpportunityExplanation>(`/v1/intelligence/explain/${leadId}`);
}

// ─── Trust / Business Health (Priority 2/3/7) ──────────────────────────────────
// Mirrors mast-backend src/server/routes/intelligence.ts's GET /v1/intelligence/trust/:leadId
// response body exactly — see fieldTrust.ts / businessHealth.ts for how these
// are computed server-side. Deterministic, no AI, available on every plan.

export type FieldTrustMethod = "google_maps" | "google_business" | "website_crawl" | "instagram_bio" | "schema_org" | "unknown";

export type FieldTrustEntry = {
  value?: string | null;
  status?: PersistedChannelStatus | null;
  reason?: string | null;
  source?: string | null;
  method?: FieldTrustMethod;
  confidence?: number | null;
  verifiedAt?: string | null;
};

export type BusinessHealthBreakdown = {
  website: number;
  brand: number;
  seo: number;
  social: number;
  reviews: number;
  trust: number;
  tech: number;
  freshness: number;
};

export type LeadTrust = {
  overallConfidence: number | null;
  lastVerifiedAt: string | null;
  lastVerificationKind: string | null;
  fieldTrust: Record<string, FieldTrustEntry>;
  contacts: {
    emails: string[];
    phones: string[];
    linkedin: string | null;
  };
  businessHealth: {
    score: number;
    breakdown: BusinessHealthBreakdown;
    computedAt: string;
  } | null;
  // Disqualification & archive transparency — passthrough of authoritative
  // business fields (never fabricated on the frontend).
  isDisqualified: boolean;
  disqualifyReason: string | null;
  archivedAt?: string | null;
  archivedReason?: string | null;
  websiteReachable?: boolean | null;
  addressStatus?: PersistedChannelStatus | null;
};

/** Deterministic — reads stored field provenance/confidence + the Business Health Score. Available on every plan. */
export async function getLeadTrust(leadId: number | string): Promise<LeadTrust> {
  return backendFetch<LeadTrust>(`/v1/intelligence/trust/${leadId}`);
}

export type OpportunityInsight = {
  headline: string;
  talking_points: string[];
  opening_line: string;
  score_snapshot: number;
  generated_at: string;
  explanation: OpportunityExplanation;
  cached: boolean;
};

/** AI-generated (Premium) — cached per business+profession on the backend. */
export async function getOpportunityInsight(businessId: string): Promise<OpportunityInsight> {
  return backendFetch<OpportunityInsight>(`/v1/intelligence/opportunities/${businessId}`);
}

export type ExecutiveBriefing = {
  summary: string;
  priorities: string[];
  tone: "brand" | "warning" | "success";
  generatedAt: string;
  cached: boolean;
};

/** AI-generated (Premium) — cached once per user per day. */
export async function getExecutiveBriefing(): Promise<ExecutiveBriefing> {
  return backendFetch<ExecutiveBriefing>("/v1/intelligence/briefing");
}

export type WeeklyIntelligence = {
  reflection: string;
  wins: string[];
  focusForNextWeek: string[];
  generatedAt: string;
  cached: boolean;
};

/** AI-generated (Premium) — cached once per user per ISO week. */
export async function getWeeklyIntelligence(): Promise<WeeklyIntelligence> {
  return backendFetch<WeeklyIntelligence>("/v1/intelligence/weekly");
}

export type PipelineCoachingAlert = { businessName: string; message: string; suggestedAction: string };
export type PipelineCoaching = {
  alerts: PipelineCoachingAlert[];
  allClear: boolean;
  generatedAt: string;
  cached: boolean;
};

/** AI-generated (Pro+) — cached once per user per day. */
export async function getPipelineCoaching(): Promise<PipelineCoaching> {
  return backendFetch<PipelineCoaching>("/v1/intelligence/coaching");
}

export type DiscoverOverview = {
  label: string;
  headline: string;
  body: string;
  confidence: "High Confidence" | "Recommended" | "Worth Testing" | "Watch Closely";
  tone: "brand" | "warning" | "success" | "neutral";
  patterns: string[];
  promisingOpportunities: string[];
  nextSteps: string[];
  action?: { label: string; href: string };
  generatedAt: string;
  cached: boolean;
};

/** AI-generated Discover Overview (Pro/Premium) — cached on backend. */
export async function getDiscoverOverview(): Promise<DiscoverOverview> {
  return backendFetch<DiscoverOverview>("/v1/intelligence/discover-overview");
}

export type MissionCoachResult = {
  briefing: string;
  recommendedLeadId: number | null;
  recommendedAction: string;
  rationale: string;
  reasons: string[];
  generatedAt: string;
  cached: boolean;
};

/** AI-generated Mission Coach (Pro/Premium) — cached on backend. */
export async function getMissionCoach(): Promise<MissionCoachResult> {
  return backendFetch<MissionCoachResult>("/v1/intelligence/mission-coach");
}

export type IntelligenceStatusResponse = {
  aiConfigured: boolean;
  model: string | null;
};

export async function getIntelligenceStatus(): Promise<IntelligenceStatusResponse> {
  return backendFetch<IntelligenceStatusResponse>("/v1/intelligence/status");
}

export type InvestigateWebsiteSnapshot = {
  checked: boolean;
  url: string | null;
  finalUrl: string | null;
  statusCode: number | null;
  https: boolean;
  title: string | null;
  metaDescription: string | null;
  cmsOrTech: string[];
  bookingTools: string[];
  analyticsTools: string[];
  emailsFound: string[];
  socialLinks: string[];
  ownerHints: string[];
  hasContactForm: boolean;
  hasMobileViewport: boolean;
  error: string | null;
};

export type InvestigateLeadResult = {
  question: string;
  answer: string;
  mode: "ai" | "verified_data";
  confidence: "high" | "medium" | "low";
  evidence: string[];
  gaps: string[];
  websiteSnapshot: InvestigateWebsiteSnapshot;
  checkedAt: string;
};

export async function investigateLead(
  leadId: number | string,
  question: string,
): Promise<InvestigateLeadResult> {
  return backendFetch<InvestigateLeadResult>(`/v1/intelligence/investigate/${leadId}`, {
    method: "POST",
    body: JSON.stringify({ question }),
  });
}

// ─── Analytics & Pipeline Stats (Server-side full-workspace aggregation) ──────

type WorkspaceLeadsSummaryResponse = {
  summary: AnalyticsSummary;
  pipelineStats: PipelineStat[];
  stageCounts: Record<string, number>;
};

async function fetchWorkspaceSummaryFallbackRows(
  userId: string,
  columns: string,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  let offset = 0;
  while (true) {
    const { data, error } = await supabase!
      .from("leads")
      .select(columns)
      .eq("user_id", userId)
      .order("id", { ascending: true })
      .range(offset, offset + SERVER_LEADS_CHUNK_SIZE - 1);
    if (error) throw new ApiError(500, error.message, error);
    const batch = (data ?? []) as unknown as Array<Record<string, unknown>>;
    rows.push(...batch);
    if (batch.length < SERVER_LEADS_CHUNK_SIZE) break;
    offset += batch.length;
  }
  return rows;
}

export async function getAnalyticsSummary(): Promise<AnalyticsSummary> {
  if (getApiBaseUrl()) {
    const res = await backendFetch<WorkspaceLeadsSummaryResponse>("/v1/leads/summary");
    return res.summary;
  }

  const userId = await getWorkspaceOwnerId();
  const leads = await fetchWorkspaceSummaryFallbackRows(
    userId,
    "status, follow_up_at, last_contacted_at, created_at",
  );
  const contacted = leads.filter((l) =>
    ["contacted", "called", "instagram_sent", "email_sent", "contact_form_sent", "replied", "interested", "meeting_booked", "closed", "won", "closed_won"].includes(String(l.status ?? "").toLowerCase()),
  ).length;
  const replied = leads.filter((l) =>
    ["replied", "interested", "meeting_booked", "closed", "won", "closed_won"].includes(String(l.status ?? "").toLowerCase()),
  ).length;
  const interested = replied;
  const meetingBooked = leads.filter((l) =>
    ["meeting_booked", "meeting", "closed", "won", "closed_won"].includes(String(l.status ?? "").toLowerCase()),
  ).length;
  const closed = leads.filter((l) =>
    ["closed", "won", "closed_won"].includes(String(l.status ?? "").toLowerCase()),
  ).length;
  const dead = leads.filter((l) =>
    ["dead", "lost", "closed_lost"].includes(String(l.status ?? "").toLowerCase()),
  ).length;
  const followupsDue = leads.filter((l) => Boolean(l.follow_up_at)).length;
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const messagesThisWeek = leads.filter(
    (l) => typeof l.last_contacted_at === "string" && l.last_contacted_at >= weekAgo,
  ).length;
  const replyRate = contacted > 0 ? Math.round((replied / contacted) * 100) : 0;

  return {
    totalLeads: leads.length,
    contacted,
    replied,
    interested,
    meetingBooked,
    closed,
    dead,
    followupsDue,
    messagesThisWeek,
    replyRate,
  };
}

export type MissionWeekStats = {
  /** Sends + completed follow-ups logged in the last 7 days. */
  actions: number;
  /** Leads currently at replied / meeting booked / closed that moved this week. */
  replies: number;
  /** Leads currently at meeting booked that moved this week. */
  meetings: number;
  /** Leads currently closed that moved this week. */
  closed: number;
  /** Per-day buckets (oldest → today), 7 entries each, for sparklines. */
  daily: { actions: number[]; replies: number[]; meetings: number[]; closed: number[] };
};

/**
 * Real "This Week" numbers for the Mission page. Actions come from logged
 * activity (genuine sends + completed follow-ups); replies / meetings / closed
 * come from the lead's current status and when it last changed.
 */
export async function getMissionWeekStats(): Promise<MissionWeekStats> {
  const userId = await getWorkspaceOwnerId();
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 6);
  const startIso = start.toISOString();

  const actionTypes = [...GENUINE_SEND_TYPES, "followup_completed"];
  const [actRes, leadRes] = await Promise.all([
    supabase!.from("lead_activities").select("type, timestamp").eq("user_id", userId).in("type", actionTypes).gte("timestamp", startIso).limit(2000),
    supabase!.from("leads").select("status, updated_at").eq("user_id", userId).gte("updated_at", startIso).limit(2000),
  ]);
  if (actRes.error) throw new ApiError(500, actRes.error.message, actRes.error);
  if (leadRes.error) throw new ApiError(500, leadRes.error.message, leadRes.error);

  const bucket = (iso: string | null | undefined) => {
    if (!iso) return -1;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return -1;
    d.setHours(0, 0, 0, 0);
    const idx = Math.round((d.getTime() - start.getTime()) / 86_400_000);
    return idx >= 0 && idx < 7 ? idx : -1;
  };
  const empty = () => new Array<number>(7).fill(0);
  const daily = { actions: empty(), replies: empty(), meetings: empty(), closed: empty() };

  for (const row of (actRes.data ?? []) as { timestamp: string }[]) {
    const i = bucket(row.timestamp);
    if (i >= 0) daily.actions[i] += 1;
  }

  const REPLIED = new Set(["replied", "interested", "meeting_booked", "closed", "conversation", "meeting", "proposal", "negotiation", "closed_won", "won"]);
  const MEETING = new Set(["meeting_booked", "meeting"]);
  const CLOSED = new Set(["closed", "closed_won", "won"]);
  for (const row of (leadRes.data ?? []) as { status: string; updated_at: string }[]) {
    const i = bucket(row.updated_at);
    if (i < 0) continue;
    const status = (row.status ?? "").toLowerCase().trim();
    if (REPLIED.has(status)) daily.replies[i] += 1;
    if (MEETING.has(status)) daily.meetings[i] += 1;
    if (CLOSED.has(status)) daily.closed[i] += 1;
  }

  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  return { actions: sum(daily.actions), replies: sum(daily.replies), meetings: sum(daily.meetings), closed: sum(daily.closed), daily };
}

export async function getPipelineStats(): Promise<PipelineStat[]> {
  await enforceCapability("pipeline");

  if (getApiBaseUrl()) {
    const res = await backendFetch<WorkspaceLeadsSummaryResponse>("/v1/leads/summary");
    return res.pipelineStats;
  }

  const userId = await getWorkspaceOwnerId();
  const rows = await fetchWorkspaceSummaryFallbackRows(userId, "status");

  const counts = new Map<string, number>();
  for (const row of rows) {
    const st = String(row.status ?? "new");
    counts.set(st, (counts.get(st) ?? 0) + 1);
  }
  return Array.from(counts.entries()).map(([status, count]) => ({ status, count }));
}

export async function getRecentActivity(): Promise<ActivityItem[]> {
  const userId = await getWorkspaceOwnerId();
  const { data, error } = await supabase!
    .from("lead_activities")
    .select("id, type, content, leads(business_name), channel, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(20);

  if (error) {
    // Table may not exist yet — return empty gracefully
    console.warn("[Mast:getRecentActivity] query failed, returning empty", error.message);
    return [];
  }

  return (data ?? []).map((row: Record<string, unknown>) => ({
    id: row.id as string,
    type: row.type as string,
    description: row.content as string,
    leadName: (row.leads as { business_name?: string } | null)?.business_name ?? null,
    channel: (row.channel as string | null) ?? null,
    createdAt: row.created_at as string,
  }));
}

/**
 * Newest activity for a specific set of opportunities, joined on
 * lead_activities.lead_id -> leads.id. The ids are the caller's stage leads, so a quiet
 * stage still returns its own (older) activity instead of being crowded out by a global
 * "newest N". Ids are chunked to keep request URLs small; each chunk returns its own
 * newest `limit` rows, and the newest `limit` of the union is always inside the union
 * of those, so the merged result is exact.
 */
export async function getStageActivity(leadIds: number[], limit = 5): Promise<StageActivityItem[]> {
  if (leadIds.length === 0) return [];
  const userId = await getWorkspaceOwnerId();
  const CHUNK = 100;
  const chunks: number[][] = [];
  for (let i = 0; i < leadIds.length; i += CHUNK) chunks.push(leadIds.slice(i, i + CHUNK));

  const results = await Promise.all(
    chunks.map(async (ids) => {
      const { data, error } = await supabase!
        .from("lead_activities")
        .select("id, lead_id, type, content, channel, created_at")
        .eq("user_id", userId)
        .in("lead_id", ids)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) throw new ApiError(500, error.message, error);
      return data ?? [];
    }),
  );

  return results
    .flat()
    .map((row: Record<string, unknown>) => ({
      id: row.id as string,
      leadId: row.lead_id as number,
      type: row.type as string,
      description: row.content as string,
      channel: (row.channel as string | null) ?? null,
      createdAt: row.created_at as string,
    }))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit);
}

// ─── Settings (Supabase profiles.settings jsonb column) ──────────────────────

export async function getSettings(): Promise<SettingsMap> {
  const userId = await requireUserId();
  const now = Date.now();
  if (cachedProfileEntry && cachedProfileEntry.userId === userId && now - cachedProfileEntry.fetchedAt < 30_000) {
    return omitSmtpPassword((cachedProfileEntry.activeProfile?.settings as SettingsMap) ?? {});
  }
  const { data, error } = await supabase!.from("profiles").select("settings").eq("id", userId).single();
  if (error) {
    console.warn("[Mast:getSettings] failed, returning empty settings", error.message);
    return {};
  }
  return omitSmtpPassword((data?.settings as SettingsMap) ?? {});
}

/**
 * SMTP passwords live only in server-side encrypted storage (/api/smtp-settings).
 * profiles.settings may still hold a legacy plaintext `smtpPassword` for users
 * who have not been migrated; it must never reach UI state and must never be
 * written by the client.
 */
function omitSmtpPassword(settings: SettingsMap): SettingsMap {
  const { smtpPassword: _legacy, ...rest } = settings ?? {};
  return rest;
}

export async function updateSettings(body: SettingsMap, fullName?: string): Promise<SettingsMap> {
  const userId = await requireUserId();
  const { data: existing, error: readError } = await supabase!.from("profiles").select("settings").eq("id", userId).single();
  if (readError && isAuthRejection(readError)) {
    const { data: { session } } = await supabase!.auth.getSession();
    const { sessionPreserved } = await clearRejectedSession(session, readError);
    throw new ApiError(
      401,
      sessionPreserved ? FUTURE_IAT_ERROR_MESSAGE : "Your session has expired. Please sign in again.",
      readError,
    );
  }
  // Never write an SMTP password into profiles.settings. An existing legacy
  // value in the stored row is left untouched here (server-side migration
  // handles it) so a settings save cannot destroy the only copy.
  const merged = { ...(existing?.settings as SettingsMap ?? {}), ...omitSmtpPassword(body) };
  
  const updateData: Record<string, any> = { settings: merged };
  if (fullName !== undefined) {
    updateData.full_name = fullName;
  }
  
  const { error } = await supabase!.from("profiles").update(updateData).eq("id", userId);
  if (error) {
    if (isAuthRejection(error)) {
      const { data: { session } } = await supabase!.auth.getSession();
      const { sessionPreserved } = await clearRejectedSession(session, error);
      throw new ApiError(
        401,
        sessionPreserved ? FUTURE_IAT_ERROR_MESSAGE : "Your session has expired. Please sign in again.",
        error,
      );
    }
    throw new ApiError(500, error.message, error);
  }
  
  if (fullName !== undefined) {
    await supabase!.auth.updateUser({ data: { full_name: fullName } });
  }
  
  invalidateProfileCache();
  return omitSmtpPassword(merged);
}

// ─── XP (Supabase) ────────────────────────────────────────────────────────────
//
// XP lives on `profiles.xp` and only ever increases. It is awarded solely by
// `claimDailyGoal` (see the Daily Goals section below), which is idempotent per
// goal via the `claim_daily_goal` Postgres function and the `goal_completions`
// ledger, so refreshes, duplicate tabs, and multiple devices can never
// double-award. This module only reads the running total.

export async function getXp(): Promise<number> {
  const userId = await requireUserId();
  const { data, error } = await supabase!.from("profiles").select("xp").eq("id", userId).single();
  if (error) {
    console.warn("[Mast:getXp] failed, defaulting to 0", error.message);
    return 0;
  }
  return (data?.xp as number | null) ?? 0;
}

// ─── Milestone Tier Rewards (Supabase) ────────────────────────────────────────

export type MilestoneRewardClaim = {
  tierId: string;
  bonusCredits: number;
  dailyLimitBonus: number;
  claimedAt: string;
};

export type ClaimMilestoneRewardResult = {
  tierId: string;
  awarded: boolean;
  bonusCredits: number;
  dailyLimitBonus: number;
  totalBonusCredits: number;
  effectiveDailyLimitBonus: number;
};

export async function getMilestoneRewardClaims(): Promise<MilestoneRewardClaim[]> {
  const userId = await requireUserId();
  const { data, error } = await supabase!
    .from("milestone_reward_claims")
    .select("tier_id, bonus_credits, daily_limit_bonus, claimed_at")
    .eq("user_id", userId)
    .order("claimed_at", { ascending: true });
  if (error) {
    console.warn("[Mast:getMilestoneRewardClaims] failed, returning []:", error.message);
    return [];
  }
  return (data ?? []).map((row: Record<string, unknown>) => ({
    tierId: String(row.tier_id),
    bonusCredits: Number(row.bonus_credits ?? 0),
    dailyLimitBonus: Number(row.daily_limit_bonus ?? 0),
    claimedAt: String(row.claimed_at ?? ""),
  }));
}

export async function claimMilestoneReward(tierId: string): Promise<ClaimMilestoneRewardResult> {
  await requireUserId();
  const { data, error } = await supabase!.rpc("claim_milestone_reward", {
    p_tier_id: tierId,
  });
  if (error) throw new ApiError(400, error.message, error);
  invalidateProfileCache();
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
  return {
    tierId: String(row?.tier_id ?? tierId),
    awarded: Boolean(row?.awarded),
    bonusCredits: Number(row?.bonus_credits ?? 0),
    dailyLimitBonus: Number(row?.daily_limit_bonus ?? 0),
    totalBonusCredits: Number(row?.total_bonus_credits ?? 0),
    effectiveDailyLimitBonus: Number(row?.effective_daily_limit_bonus ?? 0),
  };
}

// ─── Daily Goals (Supabase) ───────────────────────────────────────────────────
//
// Persistent per-local-day goal instances (migration 035). Reads are plain
// selects under RLS; every write goes through a SECURITY DEFINER RPC:
//   ensure_daily_goals      create today's set once (race-safe)
//   set_daily_goal_progress monotonic progress, flips to completed at target
//   claim_daily_goal        awards the STORED xp exactly once via goal_completions
// The pure engine lives in ./dailyGoals; this section is only I/O.

function dbRowToDailyGoal(row: Record<string, unknown>): DailyGoalInstance {
  return {
    id: String(row.id),
    goalDate: String(row.goal_date),
    slot: Number(row.slot),
    definitionId: String(row.goal_definition_id),
    family: row.family as DailyGoalInstance["family"],
    title: String(row.title),
    description: String(row.description ?? ""),
    target: Number(row.target),
    progress: Number(row.progress ?? 0),
    status: row.status === "completed" ? "completed" : "active",
    xp: Number(row.xp),
    plan: row.plan as PlanId,
    metadata: (row.metadata ?? {}) as DailyGoalInstance["metadata"],
    createdAt: String(row.created_at),
    completedAt: (row.completed_at as string | null) ?? null,
    claimed: Boolean(row.claimed_at),
  };
}

/** Today's persisted goals for a LOCAL date key (YYYY-MM-DD). Empty = not generated yet. */
export async function getDailyGoals(goalDate: string): Promise<DailyGoalInstance[]> {
  const userId = await requireUserId();
  const { data, error } = await supabase!
    .from("daily_goals")
    .select("*")
    .eq("user_id", userId)
    .eq("goal_date", goalDate)
    .order("slot", { ascending: true });
  if (error) throw new ApiError(500, error.message, error);
  return (data ?? []).map((row: Record<string, unknown>) => dbRowToDailyGoal(row));
}

/**
 * Persist today's set if — and only if — none exists yet. Always returns the
 * authoritative rows, so a second tab that loses the race adopts the winner's.
 */
export async function ensureDailyGoals(goalDate: string, drafts: DailyGoalDraft[]): Promise<DailyGoalInstance[]> {
  await requireUserId();
  if (drafts.length !== DAILY_GOAL_COUNT) {
    throw new ApiError(400, `Cannot persist daily goals: exactly ${DAILY_GOAL_COUNT} goals required, got ${drafts.length}.`, { drafts });
  }
  const { data, error } = await supabase!.rpc("ensure_daily_goals", { p_goal_date: goalDate, p_goals: drafts });
  if (error) throw new ApiError(500, error.message, error);
  return ((data ?? []) as Record<string, unknown>[]).map(dbRowToDailyGoal);
}

export async function setDailyGoalProgress(id: string, progress: number): Promise<DailyGoalInstance> {
  await requireUserId();
  const { data, error } = await supabase!.rpc("set_daily_goal_progress", { p_id: id, p_progress: progress });
  if (error) throw new ApiError(500, error.message, error);
  return dbRowToDailyGoal((Array.isArray(data) ? data[0] : data) as Record<string, unknown>);
}

/** Claim XP for a COMPLETED daily goal. XP amount is server-side; safe to call repeatedly. */
export async function claimDailyGoal(id: string): Promise<{ xp: number; awarded: boolean }> {
  await requireUserId();
  const { data, error } = await supabase!.rpc("claim_daily_goal", { p_id: id });
  if (error) throw new ApiError(500, error.message, error);
  const row = Array.isArray(data) ? data[0] : data;
  return { xp: (row?.xp as number) ?? 0, awarded: !!row?.awarded };
}

/**
 * Durable evidence for goal progress. Each field is read from the record type
 * that represents exactly one kind of action, so goals cannot cross-count.
 * `leads` / `followups` are passed in (already loaded by the Focus page).
 */
export async function getDailyGoalEvidence(
  windowStart: string,
  leads: Lead[],
  followups: FollowupWithLead[],
): Promise<GoalEvidence> {
  const userId = await requireUserId();
  const sendTypes = [...GENUINE_SEND_TYPES];

  const [sendsRes, notesRes, jobsRes, priorJobsRes] = await Promise.all([
    supabase!.from("lead_activities").select("lead_id, type, timestamp").eq("user_id", userId).in("type", sendTypes).gte("timestamp", windowStart).limit(1000),
    supabase!.from("lead_activities").select("lead_id, timestamp").eq("user_id", userId).eq("type", "note_added").gte("timestamp", windowStart).limit(1000),
    supabase!.from("scrape_jobs").select("created_at, status, results_count, query").eq("user_id", userId).gte("created_at", windowStart).limit(200),
    supabase!.from("scrape_jobs").select("query").eq("user_id", userId).lt("created_at", windowStart).gt("results_count", 0).limit(2000),
  ]);
  for (const res of [sendsRes, notesRes, jobsRes, priorJobsRes]) {
    if (res.error) throw new ApiError(500, res.error.message, res.error);
  }

  const sends = ((sendsRes.data ?? []) as { lead_id: number | string; type: string; timestamp: string }[]).map((r) => ({
    leadId: r.lead_id,
    type: r.type,
    timestamp: r.timestamp,
  }));

  // First-touch = no genuine send BEFORE the window. Only look up leads we saw send today.
  const sentIds = Array.from(new Set(sends.map((s) => s.leadId)));
  let priorSendLeadIds = new Set<string>();
  if (sentIds.length > 0) {
    const { data: prior, error: priorErr } = await supabase!
      .from("lead_activities")
      .select("lead_id")
      .eq("user_id", userId)
      .in("type", sendTypes)
      .in("lead_id", sentIds)
      .lt("timestamp", windowStart)
      .limit(5000);
    if (priorErr) throw new ApiError(500, priorErr.message, priorErr);
    priorSendLeadIds = new Set(((prior ?? []) as { lead_id: number | string }[]).map((r) => String(r.lead_id)));
  }

  const regionOf = (q: unknown) => String((q as { region?: unknown } | null)?.region ?? "");
  const priorSearchedCountryCodes = new Set<string>();
  for (const row of (priorJobsRes.data ?? []) as { query: unknown }[]) {
    for (const c of parseGeoScope(regionOf(row.query)).countries) priorSearchedCountryCodes.add(c.code);
  }

  return {
    leads,
    followups,
    genuineSends: sends,
    priorSendLeadIds,
    notes: ((notesRes.data ?? []) as { lead_id: number | string; timestamp: string }[]).map((r) => ({ leadId: r.lead_id, timestamp: r.timestamp })),
    discoveryJobs: ((jobsRes.data ?? []) as { created_at: string; status: string; results_count: number | null; query: unknown }[]).map((r) => ({
      createdAt: r.created_at,
      region: regionOf(r.query),
      resultsCount: r.results_count ?? 0,
      status: r.status,
    })),
    priorSearchedCountryCodes,
  };
}

// ─── Lead Activities (Supabase) ───────────────────────────────────────────────

export async function getLeadActivities(id: number | string): Promise<LeadActivity[]> {
  const userId = await getWorkspaceOwnerId();
  const { data, error } = await supabase!
    .from("lead_activities")
    .select("*")
    .eq("lead_id", id)
    .eq("user_id", userId)
    .order("timestamp", { ascending: false });

  if (error) {
    console.warn("[Mast:getLeadActivities] failed, returning empty", error.message);
    return [];
  }

  return (data ?? []).map((row: Record<string, unknown>) => ({
    id: row.id as string,
    leadId: row.lead_id as number,
    type: row.type as LeadActivityType,
    timestamp: row.timestamp as string,
    content: row.content as string,
    channel: (row.channel as OutreachChannel | undefined) ?? undefined,
    subject: (row.subject as string | null) ?? null,
    body: (row.body as string | null) ?? null,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
  }));
}

export async function createLeadActivity(
  id: number | string,
  body: Omit<LeadActivity, "id" | "leadId">,
): Promise<LeadActivity> {
  const userId = await getWorkspaceOwnerId();
  const row = {
    lead_id: Number(id),
    user_id: userId,
    type: body.type,
    timestamp: body.timestamp ?? new Date().toISOString(),
    content: body.content,
    channel: body.channel ?? null,
    subject: body.subject ?? null,
    body: body.body ?? null,
    metadata: body.metadata ?? null,
  };

  const { data, error } = await supabase!.from("lead_activities").insert(row).select().single();
  if (error) {
    throw new ApiError(500, error.message, error);
  }

  return {
    id: (data as Record<string, unknown>).id as string,
    leadId: Number(id),
    ...body,
  };
}

// ─── Messages (Supabase lead_messages table, graceful fallback) ───────────────

export async function getLeadMessages(id: number | string): Promise<Message[]> {
  const userId = await getWorkspaceOwnerId();
  const { data, error } = await supabase!
    .from("lead_messages")
    .select("*")
    .eq("lead_id", id)
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (error) { console.warn("[Mast:getLeadMessages] failed", error.message); return []; }

  return (data ?? []).map((row: Record<string, unknown>) => ({
    id: row.id as string,
    leadId: row.lead_id as number,
    channel: row.channel as string,
    template: (row.template as string) ?? "initial",
    subject: (row.subject as string | null) ?? null,
    content: row.content as string,
    status: (row.status as string) ?? "draft",
    sentAt: (row.sent_at as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: (row.updated_at as string) ?? row.created_at as string,
  }));
}

export async function createMessage(body: {
  leadId: number;
  channel: string;
  template: string;
  content: string;
  subject?: string;
  status?: string;
  direction?: "outbound" | "inbound";
  externalMessageId?: string | null;
  metadata?: Record<string, unknown> | null;
}): Promise<Message> {
  const userId = await getWorkspaceOwnerId();
  const baseRow = {
    lead_id: body.leadId,
    user_id: userId,
    channel: body.channel,
    template: body.template,
    content: body.content,
    subject: body.subject ?? null,
    status: body.status ?? "draft",
  };

  const extendedRow = {
    ...baseRow,
    ...(body.direction ? { direction: body.direction } : {}),
    ...(body.externalMessageId ? { external_message_id: body.externalMessageId } : {}),
    ...(body.metadata ? { metadata: body.metadata } : {}),
  };

  let { data, error } = await supabase!.from("lead_messages").insert(extendedRow).select().single();
  if (error && (body.direction || body.externalMessageId || body.metadata)) {
    // Graceful fallback if migration 054 columns aren't deployed yet
    ({ data, error } = await supabase!.from("lead_messages").insert(baseRow).select().single());
  }
  if (error) {
    throw new ApiError(500, error.message, error);
  }

  const d = data as Record<string, unknown>;
  return {
    id: d.id as string,
    leadId: body.leadId,
    channel: body.channel,
    template: body.template,
    subject: body.subject ?? null,
    content: body.content,
    status: body.status ?? "draft",
    sentAt: null,
    createdAt: d.created_at as string,
    updatedAt: d.updated_at as string,
  };
}

// ─── Follow-ups (Supabase lead_followups table, graceful fallback) ────────────

export async function getLeadFollowups(id: number | string): Promise<Followup[]> {
  const userId = await getWorkspaceOwnerId();
  await enforceCapability("mission");
  const { data, error } = await supabase!
    .from("lead_followups")
    .select("*")
    .eq("lead_id", id)
    .eq("user_id", userId)
    .order("due_at", { ascending: true });

  if (error) { console.warn("[Mast:getLeadFollowups] failed", error.message); return []; }

  return (data ?? []).map(dbRowToFollowup);
}

export async function getFollowups(params: Record<string, string | number | undefined> = {}): Promise<FollowupWithLead[]> {
  const userId = await getWorkspaceOwnerId();
  await enforceCapability("mission");
  let query = supabase!
    .from("lead_followups")
    .select("*, leads(*)")
    .eq("user_id", userId)
    .order("due_at", { ascending: true });

  if (params.status) query = query.eq("status", params.status);

  const limit = Number(params.limit ?? 1000);
  query = query.limit(limit);

  const { data, error } = await query;
  if (error) {
    console.warn("[Mast:getFollowups] failed, falling back to leads.follow_up_at", error.message);
    // Graceful fallback: derive from leads table
    const { data: leads } = await supabase!.from("leads").select("*").eq("user_id", userId).not("follow_up_at", "is", null);
    return (leads ?? []).map((l) => {
      const lead = dbRowToLead(l);
      return {
        id: lead.id,
        leadId: lead.id,
        channel: "email",
        dueAt: lead.followUpAt!,
        status: "pending",
        notes: null,
        sequenceName: null,
        stepNumber: null,
        currentStep: null,
        createdAt: lead.createdAt,
        updatedAt: lead.updatedAt,
        completedAt: null,
        lead,
      } satisfies FollowupWithLead;
    });
  }

  return (data ?? []).map((row: Record<string, unknown>) => {
    const followup = dbRowToFollowup(row);
    const rawLead = row.leads as Record<string, unknown> | null;
    return { ...followup, lead: rawLead ? dbRowToLead(rawLead) : undefined };
  });
}

export async function createFollowup(body: { leadId: number; channel: string; dueAt: string; notes?: string }): Promise<Followup> {
  const userId = await getWorkspaceOwnerId();
  await enforceCapability("mission");
  const row = {
    lead_id: body.leadId,
    user_id: userId,
    channel: body.channel,
    due_at: body.dueAt,
    notes: body.notes ?? null,
    status: "pending",
  };

  const { data, error } = await supabase!.from("lead_followups").insert(row).select().single();
  if (error) {
    console.warn("[Mast:createFollowup] insert failed, falling back to updateLead", error.message);
    const updated = await updateLead(body.leadId, { followUpAt: body.dueAt, status: "follow_up_due" });
    return { id: updated.id, leadId: updated.id, channel: body.channel, dueAt: body.dueAt, notes: body.notes ?? null, status: "pending", sequenceName: null, stepNumber: null, currentStep: null, completedAt: null, createdAt: updated.createdAt, updatedAt: updated.updatedAt };
  }
  return dbRowToFollowup(data as Record<string, unknown>);
}

export async function updateFollowup(id: number | string, body: {
  status?: string;
  completedAt?: string;
  notes?: string;
  dueAt?: string;
  sequenceName?: string | null;
  stepNumber?: number | null;
  currentStep?: string | null;
}): Promise<Followup> {
  const userId = await getWorkspaceOwnerId();
  await enforceCapability("mission");
  const row: Record<string, unknown> = {};
  if (body.status !== undefined) row.status = body.status;
  if (body.completedAt !== undefined) row.completed_at = body.completedAt;
  if (body.notes !== undefined) row.notes = body.notes;
  if (body.dueAt !== undefined) row.due_at = body.dueAt;
  if (body.sequenceName !== undefined) row.sequence_name = body.sequenceName;
  if (body.stepNumber !== undefined) row.step_number = body.stepNumber;
  if (body.currentStep !== undefined) row.current_step = body.currentStep;

  const { data, error } = await supabase!.from("lead_followups").update(row).eq("id", id).eq("user_id", userId).select().single();
  if (error) {
    console.warn("[Mast:updateFollowup] update failed, falling back", error.message);
    const leadId = Number(id);
    if (!Number.isFinite(leadId)) throw new ApiError(500, error.message, error);
    const updated = await updateLead(leadId, { followUpAt: body.status === "completed" ? null : body.dueAt, ...(body.status === "completed" ? { status: "contacted" } : {}) });
    return { id: updated.id, leadId: updated.id, channel: "email", dueAt: updated.followUpAt ?? body.dueAt ?? new Date().toISOString(), status: body.status ?? "pending", completedAt: body.completedAt ?? null, notes: body.notes ?? null, sequenceName: body.sequenceName ?? null, stepNumber: body.stepNumber ?? null, currentStep: body.currentStep ?? null, createdAt: updated.createdAt, updatedAt: updated.updatedAt };
  }
  return dbRowToFollowup(data as Record<string, unknown>);
}

// ─── Outreach draft (AI endpoint powered by OpenRouter Free) ─────────────────────────
export type OutreachStatusResponse = {
  aiConfigured: boolean;
  model: string | null;
};

export async function getOutreachStatus(): Promise<OutreachStatusResponse> {
  return backendFetch<OutreachStatusResponse>("/v1/outreach/status");
}

// Free generation does NOT come through here — it is deterministic and local
// (src/lib/outreach/pipeline.ts). This endpoint is the Paid/AI path used by
// AIAssistant for generate, rewrite, shorten, expand, and objection replies.
export async function generateOutreachDraft(leadId: number, body: OutreachDraftRequest): Promise<OutreachDraftResponse> {
  return backendFetch<OutreachDraftResponse>("/v1/outreach/draft", {
    method: "POST",
    body: JSON.stringify({
      leadId,
      ...body,
    }),
  });
}

export async function sendLeadEmail(leadId: number, body: SendEmailRequest): Promise<SendLeadEmailResponse> {
  await requireUserId();
  const lead = await getLead(leadId);
  const resolvedToEmail =
    body.toEmail?.trim() ||
    (body.target === "owner" ? lead.ownerProfile?.email?.trim() : null) ||
    lead.email;
  if (!resolvedToEmail) {
    throw new Error(
      body.target === "owner"
        ? "Owner does not have a direct email address."
        : "Lead does not have an email address.",
    );
  }

  let outgoingBody = body.body;

  // Enforce workspace Do-Not-Contact list & optional 1-click opt-out footer
  try {
    const safety = await checkLeadSafety(leadId);
    if (safety.blocked) {
      const target = safety.match ? `${safety.match.kind} (${safety.match.value})` : "this contact";
      throw new Error(`Blocked by your Do-Not-Contact list (${target}). Remove it in Settings to email this lead.`);
    }

    const userSettings = await getSettings().catch(() => ({} as SettingsMap));
    const backendBase = getPublicBackendBaseUrl();
    if (
      userSettings.includeUnsubscribeFooter === "true" &&
      safety.unsubscribeToken &&
      backendBase &&
      !outgoingBody.includes("/v1/safety/unsubscribe")
    ) {
      const optOutUrl = `${backendBase}/v1/safety/unsubscribe?token=${encodeURIComponent(safety.unsubscribeToken)}`;
      outgoingBody = `${outgoingBody.trimEnd()}\n\n---\nIf you'd rather not hear from me again, reply "stop" or opt out here: ${optOutUrl}`;
    }
  } catch (safetyErr) {
    if (safetyErr instanceof Error && safetyErr.message.startsWith("Blocked by your Do-Not-Contact list")) {
      throw safetyErr;
    }
    // Non-fatal if safety endpoint is temporarily unreachable
  }

  const { data: { session } } = await supabase!.auth.getSession();
  const token = session?.access_token;
  if (!token) throw new ApiError(401, "Not authenticated", {});

  const response = await fetch(resolveWebApiUrl("/api/send-email"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({ to: resolvedToEmail, subject: body.subject, body: outgoingBody })
  });

  const resData = await response.json().catch(() => ({}));
  if (!response.ok || !resData.success) {
    throw new Error(resData.error || "Failed to send email");
  }

  // Once the SMTP endpoint has confirmed delivery, CRM and activity persistence
  // is best-effort. Delivery has occurred in reality — downstream persistence errors
  // must never cause the client to claim delivery failed (which would prompt duplicate sends).
  // Run the three independent DB writes in parallel so status updates reflect without delay.
  const warnings: string[] = [];
  const sentAt = new Date().toISOString();

  // Structured outreach continuity, attached to the genuine send. Rides on
  // the existing lead_activities.metadata column — no new table, no
  // migration — and is null when the body wasn't produced by the
  // deterministic generator.
  const continuityMetadata = getDraftProvenance(leadId, "email");
  const outboundMessageId =
    typeof resData.messageId === "string" && resData.messageId.trim() ? resData.messageId.trim() : null;
  const activityMetadata =
    continuityMetadata || outboundMessageId
      ? { ...(continuityMetadata ?? {}), ...(outboundMessageId ? { externalMessageId: outboundMessageId } : {}) }
      : null;

  const [updatedLead, , msg] = await Promise.all([
    updateLead(leadId, {
      status: "email_sent",
      lastContactedAt: sentAt,
    }).catch((err) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[Mast:sendLeadEmail] Lead status update failed: ${errMsg}`);
      warnings.push("Email delivered, but lead status could not be updated in the CRM.");
      return undefined;
    }),
    createLeadActivity(leadId, {
      type: "email_sent",
      timestamp: sentAt,
      content: `Sent email: "${body.subject}"`,
      channel: "email",
      subject: body.subject,
      body: body.body,
      metadata: activityMetadata,
    }).catch((err) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[Mast:sendLeadEmail] Sent activity persistence failed: ${errMsg}`);
      warnings.push("Email delivered, but sent activity could not be recorded.");
      return undefined;
    }),
    createMessage({
      leadId,
      channel: "email",
      template: "outreach",
      content: body.body,
      subject: body.subject,
      status: "sent",
      direction: "outbound",
      externalMessageId: outboundMessageId,
    }).catch((err) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[Mast:sendLeadEmail] Message persistence failed: ${errMsg}`);
      warnings.push("Email delivered, but message record could not be saved.");
      return undefined;
    }),
  ]);

  return {
    success: true,
    lead: updatedLead,
    message: msg,
    ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
  };
}

// ─── SMTP settings (server-side encrypted; see api/smtp-settings.ts) ─────────

export type SmtpUiStatus = "not_configured" | "untested" | "connected" | "failed";

/** Everything the browser ever receives about SMTP. Never includes the password. */
export type SmtpSettings = {
  configured: boolean;
  host: string;
  port: string;
  username: string;
  encryption: string;
  hasPassword: boolean;
  status: SmtpUiStatus;
  lastTestedAt: string | null;
  lastTestError: string | null;
  updatedAt: string | null;
  encryptionConfigured: boolean;
};

export class SmtpApiError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
    this.name = "SmtpApiError";
  }
}

const DEFAULT_DESKTOP_WEB_ORIGIN = "https://mast-flow.vercel.app";

/**
 * Returns the public shareable web origin (`https://mast-flow.vercel.app` when
 * inside the Tauri desktop app instead of `http://tauri.localhost`).
 */
export function getPublicWebOrigin(): string {
  const origin =
    typeof window !== "undefined" && typeof window.location?.origin === "string"
      ? window.location.origin
      : "";
  const isTauriOrigin = origin.includes("tauri.localhost") || origin.startsWith("tauri:");
  if (!isDesktopApp() && !isTauriOrigin && origin) {
    return origin.replace(/\/+$/, "");
  }
  const apiEnv = (typeof import.meta !== "undefined" && import.meta.env)
    ? import.meta.env
    : (process.env as Record<string, string | undefined>);
  const raw = (apiEnv?.VITE_WEB_APP_URL || apiEnv?.VITE_APP_URL || DEFAULT_DESKTOP_WEB_ORIGIN) as string;
  return raw.trim().replace(/\/+$/, "");
}

/**
 * Resolves Vercel `/api/*` serverless routes (`/api/smtp-settings`, `/api/test-smtp`,
 * `/api/send-email`). On web deployments they live on the same origin; inside the Tauri
 * desktop shell (`tauri.localhost` / `localhost:5173`), relative `/api/*` resolves to the
 * local frontend asset server instead of Vercel, so target the deployed web origin.
 */
function resolveWebApiUrl(
  path: "/api/smtp-settings" | "/api/test-smtp" | "/api/send-email",
): string {
  if (!isDesktopApp()) {
    return path;
  }
  return `${getPublicWebOrigin()}${path}`;
}

async function smtpRequest(
  path: "/api/smtp-settings" | "/api/test-smtp",
  method: "GET" | "PUT" | "DELETE" | "POST",
  body?: Record<string, unknown>,
): Promise<{ status: number; data: any }> {
  const { data: { session } } = await supabase!.auth.getSession();
  const token = session?.access_token;
  if (!token) throw new SmtpApiError(401, "Not authenticated", "auth_failed");

  const controller = new AbortController();
  const timeoutMs = path === "/api/test-smtp" ? 20000 : 12000;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(resolveWebApiUrl(path), {
      method,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new SmtpApiError(0, "Could not reach the server. Check your connection and try again.", "network_error");
  } finally {
    clearTimeout(timeoutId);
  }

  let data: any = null;
  try {
    data = await response.json();
  } catch {
    // non-JSON body (e.g. platform error page) handled below
  }
  return { status: response.status, data: data ?? {} };
}

function smtpFailure(status: number, data: any, fallback: string): SmtpApiError {
  return new SmtpApiError(status, data?.error || fallback, data?.code);
}

export async function getSmtpSettings(): Promise<SmtpSettings> {
  const { status, data } = await smtpRequest("/api/smtp-settings", "GET");
  if (status !== 200 || !data.settings) throw smtpFailure(status, data, "Could not load SMTP settings.");
  return data.settings as SmtpSettings;
}

export async function saveSmtpSettings(input: {
  host: string;
  port: string;
  username: string;
  encryption: string;
  /** Omit (or leave empty) to keep the stored password. */
  password?: string;
}): Promise<SmtpSettings> {
  const { status, data } = await smtpRequest("/api/smtp-settings", "PUT", input);
  if (status !== 200 || !data.settings) throw smtpFailure(status, data, "Could not save SMTP settings.");
  return data.settings as SmtpSettings;
}

export async function deleteSmtpSettings(): Promise<SmtpSettings> {
  const { status, data } = await smtpRequest("/api/smtp-settings", "DELETE");
  if (status !== 200 || !data.settings) throw smtpFailure(status, data, "Could not remove SMTP settings.");
  return data.settings as SmtpSettings;
}

/** Tests the SAVED configuration. A failed connection resolves with success:false. */
export async function testSmtpConnection(): Promise<{
  success: boolean;
  error?: string;
  settings: SmtpSettings;
}> {
  const { status, data } = await smtpRequest("/api/test-smtp", "POST");
  if ((status === 200 || status === 422) && data.settings) {
    return { success: Boolean(data.success), error: data.error, settings: data.settings as SmtpSettings };
  }
  throw smtpFailure(status, data, "SMTP test failed.");
}

export async function pauseWorkspace(): Promise<void> {
  const userId = await requireUserId();
  const { data: existing } = await supabase!.from("profiles").select("settings").eq("id", userId).single();
  const settings = (existing?.settings as Record<string, string>) || {};
  const merged = { ...settings, workspaceStatus: "disabled" };
  
  const { error } = await supabase!.from("profiles").update({ settings: merged }).eq("id", userId);
  if (error) throw new ApiError(500, error.message, error);
}

export async function enableWorkspace(): Promise<void> {
  const userId = await requireUserId();
  const { data: existing } = await supabase!.from("profiles").select("settings").eq("id", userId).single();
  const settings = (existing?.settings as Record<string, string>) || {};
  const merged = { ...settings, workspaceStatus: "active" };
  
  const { error } = await supabase!.from("profiles").update({ settings: merged }).eq("id", userId);
  if (error) throw new ApiError(500, error.message, error);
}

export async function deleteWorkspace(): Promise<void> {
  const userId = await requireUserId();

  // Delete dependencies first:
  // 1. lead_followups
  await supabase!.from("lead_followups").delete().eq("user_id", userId);
  
  // 2. lead_messages
  await supabase!.from("lead_messages").delete().eq("user_id", userId);

  // 3. lead_activities
  await supabase!.from("lead_activities").delete().eq("user_id", userId);

  // 4. goal_completions
  await supabase!.from("goal_completions").delete().eq("user_id", userId);
  await supabase!.from("daily_goals").delete().eq("user_id", userId);

  // 5. leads
  await supabase!.from("leads").delete().eq("user_id", userId);

  // 6. profiles
  await supabase!.from("profiles").delete().eq("id", userId);

  // 7. Sign out
  await supabase!.auth.signOut();
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function dbRowToFollowup(row: Record<string, unknown>): Followup {
  return {
    id: row.id as string,
    leadId: row.lead_id as number,
    channel: (row.channel as string) ?? "email",
    dueAt: row.due_at as string,
    completedAt: (row.completed_at as string | null) ?? null,
    notes: (row.notes as string | null) ?? null,
    status: (row.status as string) ?? "pending",
    sequenceName: (row.sequence_name as string | null) ?? null,
    stepNumber: (row.step_number as number | null) ?? null,
    currentStep: (row.current_step as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: (row.updated_at as string) ?? row.created_at as string,
  };
}

// ─── Phase 7 — Observability / Ops Dashboard ─────────────────────────────────

export type OpsStats = {
  overview: {
    jobs_today: number;
    avg_runtime_ms: number;
    avg_time_to_first_lead_ms: number;
    leads_per_minute: number;
  };
  worker_utilization: {
    active_workers: number;
    total_concurrency_cap: number;
    total_free_memory_mb: number;
    browser_pool: Array<{
      id: string;
      pool_type: string;
      effective_concurrency: number;
      configured_concurrency: number;
      free_memory_mb: number;
      cpu_count: number;
      active_tasks: number;
      browser_launches: number;
      active_browsers: number;
      active_contexts: number;
      active_pages: number;
      browser_crashes: number;
      python_subprocess_restarts: number;
      tasks_completed: number;
      tasks_failed: number;
      seconds_since_heartbeat: number;
    }>;
  };
  queues: Array<{ name: string; state: string; count: number }>;
  failures: {
    browser_crashes: number;
    navigation_timeouts: number;
    unreachable_websites: number;
    instagram_unavailables: number;
    validation_failures: number;
    user_cancellations: number;
    failed_jobs_count: number;
    cancelled_jobs_count: number;
  };
  performance: Array<{
    timestamp: string;
    active_workers: number;
    idle_workers: number;
    queue_depth_discovery: number;
    queue_depth_enrich: number;
    queue_depth_score: number;
    avg_wait_time_task_ms: number;
    avg_wait_time_enrich_ms: number;
    avg_wait_time_score_ms: number;
    browser_launches: number;
    active_browsers: number;
    browser_crashes: number;
    python_subprocess_restarts: number;
    avg_free_memory_mb: number;
  }>;
  live: {
    running_jobs: Array<{
      id: string;
      niche: string;
      region: string;
      requested_count: number;
      delivered_count: number;
      status: string;
      started_at: string;
      elapsed_seconds: number;
      user_email: string;
    }>;
    running_tasks: Array<{
      id: string;
      plan_id: string;
      niche: string;
      country_code: string;
      city: string;
      source: string;
      status: string;
      attempts: number;
      discovered_count: number;
      accepted_count: number;
      elapsed_seconds: number;
    }>;
    running_processing_tasks: Array<{
      id: string;
      business_id: string;
      kind: string;
      status: string;
      attempts: number;
      business_name: string;
      elapsed_seconds: number;
    }>;
  };
};

export type OpsHistoryEntry = {
  id: string;
  scrape_job_id: string;
  user_id: string;
  started_at: string;
  completed_at: string | null;
  runtime_ms: number | null;
  time_to_first_lead_ms: number | null;
  requested_count: number;
  delivered_count: number;
  completion_status: string;
  businesses_discovered: number;
  maps_scroll_rounds: number;
  duplicate_count: number;
  search_exhaustion_reason: string | null;
  website_success_count: number;
  website_failure_count: number;
  email_extraction_success_count: number;
  phone_extraction_success_count: number;
  instagram_success_count: number;
  instagram_failure_count: number;
  ai_insight_generation_count: number;
  browser_crashes: number;
  navigation_timeouts: number;
  unreachable_websites: number;
  instagram_unavailables: number;
  validation_failures: number;
  user_cancellations: number;
};

/** Fetches the live ops stats payload from the internal observability API. */
export async function getOpsStats(rangeHours = 24): Promise<OpsStats> {
  return backendFetch<OpsStats>(`/v1/observability/stats?range_hours=${rangeHours}`);
}

/** Fetches historical job metrics for graphs. */
export async function getOpsHistory(rangeHours = 24, limit = 100): Promise<OpsHistoryEntry[]> {
  return backendFetch<OpsHistoryEntry[]>(`/v1/observability/history?range_hours=${rangeHours}&limit=${limit}`);
}

// ─── Client Reply Observation (IMAP / Inbound Webhook / Notifications) ────────

export type InboxSettings = {
  configured: boolean;
  provider: "imap" | "inbound_only";
  imapHost: string;
  imapPort: string;
  imapUsername: string;
  imapTls: boolean;
  hasPassword: boolean;
  inboundToken: string | null;
  inboundWebhookPath: string | null;
  igEmailAlertsEnabled: boolean;
  enabled: boolean;
  lastSyncedAt: string | null;
  lastSyncStatus: "success" | "failed" | null;
  lastSyncError: string | null;
  encryptionConfigured: boolean;
};

export type InboxSyncResult = {
  success: boolean;
  fetched: number;
  matched: number;
  recorded: number;
  filtered: number;
  lastUid: number;
  uidValidity: number | null;
};

export type UserNotificationRow = {
  id: string;
  user_id: string;
  lead_id: number | null;
  type: string;
  channel: string | null;
  title: string;
  body: string;
  action_url: string | null;
  metadata: Record<string, unknown> | null;
  read_at: string | null;
  dismissed_at: string | null;
  created_at: string;
};

export function getBackendBaseUrl(): string | undefined {
  return getApiBaseUrl();
}

export async function getInboxSettings(): Promise<InboxSettings> {
  return backendFetch<InboxSettings>("/v1/inbox/settings");
}

export async function saveInboxSettings(input: {
  provider: "imap" | "inbound_only";
  imapHost?: string;
  imapPort?: string | number;
  imapUsername?: string;
  imapPassword?: string;
  useSmtpPassword?: boolean;
  imapTls?: boolean;
  igEmailAlertsEnabled?: boolean;
  enabled?: boolean;
}): Promise<InboxSettings> {
  return backendFetch<InboxSettings>("/v1/inbox/settings", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export async function testInboxConnection(input: {
  imapHost: string;
  imapPort: string | number;
  imapUsername: string;
  imapPassword?: string;
  useSmtpPassword?: boolean;
  imapTls?: boolean;
}): Promise<{ success: boolean; message?: string }> {
  return backendFetch<{ success: boolean; message?: string }>("/v1/inbox/test", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function syncInboxNow(): Promise<InboxSyncResult> {
  return backendFetch<InboxSyncResult>("/v1/inbox/sync-now", {
    method: "POST",
  });
}

export type InstagramWatcherEvent = {
  handle?: string | null;
  displayName?: string | null;
  previewText?: string | null;
  threadUrl?: string | null;
  observedAt?: string | null;
  unread?: boolean;
};

export async function syncInstagramWatcherEvents(
  events: InstagramWatcherEvent[],
): Promise<{ processed: number; recorded: number; duplicates: number; unmatched: number }> {
  return backendFetch<{ processed: number; recorded: number; duplicates: number; unmatched: number }>(
    "/v1/inbox/ig-sync",
    {
      method: "POST",
      body: JSON.stringify({ events }),
    },
  );
}

export async function deleteInboxSettings(): Promise<{ success: boolean }> {
  return backendFetch<{ success: boolean }>("/v1/inbox/settings", {
    method: "DELETE",
  });
}

export async function listServerNotifications(limit = 30): Promise<UserNotificationRow[]> {
  if (!supabase) return [];
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user?.id) return [];

  const { data, error } = await supabase
    .from("user_notifications")
    .select("id, user_id, lead_id, type, channel, title, body, action_url, metadata, read_at, dismissed_at, created_at")
    .eq("user_id", session.user.id)
    .is("dismissed_at", null)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    // Graceful fallback if migration 053 has not been applied yet
    return [];
  }
  return (data ?? []) as UserNotificationRow[];
}

export async function markServerNotificationRead(id: string): Promise<void> {
  if (!supabase) return;
  await supabase
    .from("user_notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("id", id);
}

export async function markAllServerNotificationsRead(): Promise<void> {
  if (!supabase) return;
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user?.id) return;
  await supabase
    .from("user_notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("user_id", session.user.id)
    .is("read_at", null);
}

export async function dismissServerNotification(id: string): Promise<void> {
  if (!supabase) return;
  await supabase
    .from("user_notifications")
    .update({ dismissed_at: new Date().toISOString() })
    .eq("id", id);
}

export async function clearAllServerNotifications(): Promise<void> {
  if (!supabase) return;
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user?.id) return;
  await supabase
    .from("user_notifications")
    .update({ dismissed_at: new Date().toISOString() })
    .eq("user_id", session.user.id)
    .is("dismissed_at", null);
}

// ─── Team Workspaces & Seats ─────────────────────────────────────────────────

export type TeamMember = {
  id: string;
  userId: string;
  role: "admin" | "member";
  fullName: string | null;
  email: string | null;
  joinedAt: string;
};

export type TeamPendingInvite = {
  id: string;
  email: string;
  role: "admin" | "member";
  token: string;
  expiresAt: string;
  createdAt: string;
};

export type IncomingTeamInvite = {
  id: string;
  token: string;
  role: "admin" | "member";
  expiresAt: string;
  ownerName: string | null;
  ownerEmail: string | null;
};

export type TeamSeatUsage = {
  plan: PlanId;
  seatLimit: number;
  isUnlimitedSeats: boolean;
  activeSeats: number;
  pendingInvites: number;
  seatsReserved: number;
  seatsRemaining: number;
  canInvite: boolean;
};

export type TeamWorkspaceResponse = {
  myRole: "owner" | "admin" | "member";
  isTeamMember: boolean;
  workspaceOwnerId: string;
  owner: {
    userId: string;
    fullName: string | null;
    email: string | null;
    plan: PlanId;
  };
  members: TeamMember[];
  pendingInvites: TeamPendingInvite[];
  seatUsage: TeamSeatUsage;
  incomingInvites: IncomingTeamInvite[];
};

export async function getTeamWorkspace(): Promise<TeamWorkspaceResponse> {
  return backendFetch<TeamWorkspaceResponse>("/v1/team");
}

export async function inviteTeamMember(body: {
  email: string;
  role?: "admin" | "member";
}): Promise<{ invite: TeamPendingInvite; seatUsage: TeamSeatUsage }> {
  return backendFetch("/v1/team/invites", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function revokeTeamInvite(inviteId: string): Promise<{ success: boolean }> {
  return backendFetch(`/v1/team/invites/${inviteId}`, { method: "DELETE" });
}

export async function acceptTeamInvite(token: string): Promise<{
  success: boolean;
  workspaceOwnerId: string;
  role: string;
}> {
  const res = await backendFetch<{ success: boolean; workspaceOwnerId: string; role: string }>(
    "/v1/team/invites/accept",
    {
      method: "POST",
      body: JSON.stringify({ token }),
    },
  );
  invalidateProfileCache();
  return res;
}

export async function updateTeamMemberRole(
  memberId: string,
  role: "admin" | "member",
): Promise<{ success: boolean }> {
  return backendFetch(`/v1/team/members/${memberId}`, {
    method: "PATCH",
    body: JSON.stringify({ role }),
  });
}

export async function removeTeamMember(memberId: string): Promise<{ success: boolean }> {
  const res = await backendFetch<{ success: boolean }>(`/v1/team/members/${memberId}`, {
    method: "DELETE",
  });
  invalidateProfileCache();
  return res;
}

// ─── Custom AI Outreach Playbooks / Skills ────────────────────────────────────

export type OutreachPlaybook = {
  id: string;
  name: string;
  description: string | null;
  promptInstructions: string;
  exampleMessages: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};

export async function listOutreachPlaybooks(): Promise<{ playbooks: OutreachPlaybook[] }> {
  return backendFetch<{ playbooks: OutreachPlaybook[] }>("/v1/outreach/playbooks");
}

export async function createOutreachPlaybook(body: {
  name: string;
  description?: string | null;
  promptInstructions: string;
  exampleMessages?: string | null;
  isDefault?: boolean;
}): Promise<{ playbook: OutreachPlaybook }> {
  return backendFetch<{ playbook: OutreachPlaybook }>("/v1/outreach/playbooks", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateOutreachPlaybook(
  id: string,
  body: Partial<{
    name: string;
    description: string | null;
    promptInstructions: string;
    exampleMessages: string | null;
    isDefault: boolean;
  }>,
): Promise<{ playbook: OutreachPlaybook }> {
  return backendFetch<{ playbook: OutreachPlaybook }>(`/v1/outreach/playbooks/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export async function deleteOutreachPlaybook(id: string): Promise<{ success: boolean }> {
  return backendFetch<{ success: boolean }>(`/v1/outreach/playbooks/${id}`, {
    method: "DELETE",
  });
}

// ─── Website Screenshot Preview & 1-Click Bullet Mini Audit ───────────────────

export type WebsiteAuditResult = {
  websiteUrl: string | null;
  screenshotDataUrl: string | null;
  screenshotAvailable: boolean;
  visualSummary: string;
  auditBullets: string[];
  uxFindings: string[];
  mode: "ai_vision" | "ai_text" | "verified_data";
  checkedAt: string;
  cached?: boolean;
};

export async function getLeadWebsiteAudit(leadId: number): Promise<{ audit: WebsiteAuditResult | null }> {
  return backendFetch<{ audit: WebsiteAuditResult | null }>(`/v1/intelligence/audit/${leadId}`);
}

export async function runLeadWebsiteAudit(
  leadId: number,
  options?: { skipScreenshot?: boolean },
): Promise<{ audit: WebsiteAuditResult }> {
  return backendFetch<{ audit: WebsiteAuditResult }>(`/v1/intelligence/audit/${leadId}`, {
    method: "POST",
    timeoutMs: 35_000,
    body: JSON.stringify(options ?? {}),
  });
}

// ─── Business Activity & Live Instagram Check ─────────────────────────────────

export type { BusinessActivityReport } from "./businessActivity";

export async function getLeadBusinessActivity(
  leadId: number,
): Promise<{ activity: import("./businessActivity").BusinessActivityReport }> {
  return backendFetch<{ activity: import("./businessActivity").BusinessActivityReport }>(
    `/v1/intelligence/activity/${leadId}`,
  );
}

export async function checkLeadInstagramActivity(
  leadId: number,
  liveIg?: Partial<import("./businessActivity").LiveInstagramCheckResult> | null,
): Promise<{ activity: import("./businessActivity").BusinessActivityReport }> {
  return backendFetch<{ activity: import("./businessActivity").BusinessActivityReport }>(
    `/v1/intelligence/activity/${leadId}/check-ig`,
    {
      method: "POST",
      timeoutMs: 15_000,
      body: JSON.stringify(liveIg ? { liveIg } : {}),
    },
  );
}

// ─── Booking Link Sync (Calendly / Cal.com) ───────────────────────────────────

export type BookingProvider = "calcom" | "calendly" | "custom";

export type BookingSettings = {
  provider: BookingProvider;
  bookingUrl: string;
  webhookToken: string;
  autoMoveStage: boolean;
  lastEventAt: string | null;
};

export async function getBookingSettings(): Promise<BookingSettings> {
  return backendFetch<BookingSettings>("/v1/booking/settings");
}

export async function saveBookingSettings(body: {
  provider: BookingProvider;
  bookingUrl: string;
  autoMoveStage: boolean;
}): Promise<BookingSettings> {
  return backendFetch<BookingSettings>("/v1/booking/settings", {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// ─── Outreach Safety, Do-Not-Contact & Domain Deliverability ──────────────────

export type SuppressionKind = "email" | "domain" | "instagram";
export type SuppressionSource = "manual" | "bounce" | "unsubscribe" | "reply_optout";

export type SuppressionItem = {
  id: string;
  kind: SuppressionKind;
  value: string;
  reason: string | null;
  source: SuppressionSource;
  created_at: string;
};

export type LeadSafetyCheck = {
  blocked: boolean;
  match: {
    id?: string;
    kind: SuppressionKind;
    value: string;
    reason?: string | null;
    source?: SuppressionSource;
  } | null;
  unsubscribeToken: string | null;
};

export type PacingLevel = "ok" | "warning" | "danger";

export type PacingAssessment = {
  email: {
    sentLast24h: number;
    softLimit: number;
    hardLimit: number;
    level: PacingLevel;
    message: string | null;
  };
  instagram: {
    last1h: number;
    last24h: number;
    hourlyLimit: number;
    dailyLimit: number;
    level: PacingLevel;
    message: string | null;
  };
};

export type DomainCheckStatus = "pass" | "warn" | "fail";

export type DomainDeliverabilityRecordCheck = {
  status: DomainCheckStatus;
  record: string | null;
  detail: string;
};

export type DomainDeliverabilityReport = {
  domain: string;
  overall: "good" | "needs_attention" | "at_risk";
  mx: DomainDeliverabilityRecordCheck;
  spf: DomainDeliverabilityRecordCheck;
  dmarc: DomainDeliverabilityRecordCheck;
  dkim: DomainDeliverabilityRecordCheck;
  checkedAt: string;
};

export async function listSuppressions(): Promise<{ suppressions: SuppressionItem[] }> {
  return backendFetch<{ suppressions: SuppressionItem[] }>("/v1/safety/suppressions");
}

export async function addSuppression(body: {
  kind: SuppressionKind;
  value: string;
  reason?: string | null;
}): Promise<{ suppression: SuppressionItem }> {
  return backendFetch<{ suppression: SuppressionItem }>("/v1/safety/suppressions", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function deleteSuppression(id: string): Promise<{ success: boolean }> {
  return backendFetch<{ success: boolean }>(`/v1/safety/suppressions/${id}`, {
    method: "DELETE",
  });
}

export async function checkLeadSafety(leadId: number): Promise<LeadSafetyCheck> {
  return backendFetch<LeadSafetyCheck>(`/v1/safety/check-lead/${leadId}`);
}

export async function getOutreachPacing(): Promise<PacingAssessment> {
  return backendFetch<PacingAssessment>("/v1/safety/pacing");
}

export async function checkDomainDeliverabilityApi(domainOrEmail: string): Promise<DomainDeliverabilityReport> {
  return backendFetch<DomainDeliverabilityReport>("/v1/safety/domain-check", {
    method: "POST",
    timeoutMs: 20_000,
    body: JSON.stringify({ domainOrEmail }),
  });
}

// ─── On-Demand Business Owner Enrichment ────────────────────────────────────

export type EnrichOwnerResponse = {
  status: "completed" | "queued";
  cached: boolean;
  jobId?: string | null;
  ownerProfile?: OwnerProfile | null;
  ownerEnrichedAt?: string | null;
};

export type EnrichOwnersBatchResponse = {
  cachedCount: number;
  queuedCount: number;
  desktopCompletedCount?: number;
  desktopFoundCount?: number;
  results: Array<{
    leadId: number;
    status: "completed" | "queued";
    cached: boolean;
    jobId?: string | null;
    ownerProfile?: OwnerProfile | null;
  }>;
};

type DesktopLookupCheckResponse = {
  status: "completed" | "needs_desktop";
  cached: boolean;
  ownerProfile?: OwnerProfile | null;
  ownerEnrichedAt?: string | null;
  input?: DesktopOwnerSearchInput;
};

type DesktopBatchCheckResponse = {
  cachedCount: number;
  queuedCount: number;
  results: Array<{
    leadId: number;
    status: "completed" | "needs_desktop";
    cached: boolean;
    ownerProfile?: OwnerProfile | null;
    ownerEnrichedAt?: string | null;
    input?: DesktopOwnerSearchInput;
  }>;
};

export async function enrichLeadOwner(
  leadId: number,
  options: { refresh?: boolean } = {},
): Promise<EnrichOwnerResponse> {
  const refresh = Boolean(options.refresh);
  if (isDesktopApp()) {
    try {
      const pre = await backendFetch<DesktopLookupCheckResponse>(
        `/v1/intelligence/owner/${leadId}`,
        {
          method: "POST",
          body: JSON.stringify({ refresh, cacheOnly: true }),
        },
      );
      if (pre.status === "completed") {
        return {
          status: "completed",
          cached: Boolean(pre.cached),
          ownerProfile: pre.ownerProfile ?? null,
          ownerEnrichedAt: pre.ownerEnrichedAt ?? null,
        };
      }
      if (pre.status === "needs_desktop" && pre.input) {
        const local = await findDesktopOwners([pre.input]);
        const first = local?.results?.[0];
        if (first?.ownerProfile) {
          let profile = first.ownerProfile as OwnerProfile;
          if (profile.status !== "found" && first.desktopContext?.snippets?.length) {
            try {
              const synth = await backendFetch<{
                results: Array<{ leadId: number; ownerProfile: OwnerProfile }>;
              }>("/v1/intelligence/owner/synthesize-batch", {
                method: "POST",
                body: JSON.stringify({
                  items: [{ leadId, ...first.desktopContext }],
                }),
              });
              const upgraded = synth?.results?.find((x) => x.leadId === leadId)?.ownerProfile;
              if (upgraded?.status === "found") {
                profile = upgraded;
              }
            } catch {
              // Keep local desktop result if AI snippet synthesis is unavailable
            }
          }
          await backendFetch<{ savedCount: number }>("/v1/intelligence/owner/save-batch", {
            method: "POST",
            body: JSON.stringify({
              results: [{ leadId, ownerProfile: profile }],
            }),
          });
          return {
            status: "completed",
            cached: false,
            ownerProfile: profile,
            ownerEnrichedAt: profile.enrichedAt ?? new Date().toISOString(),
          };
        }
      }
    } catch {
      // Fall back gracefully to Railway if local desktop command is unavailable
    }
  }

  return backendFetch<EnrichOwnerResponse>(`/v1/intelligence/owner/${leadId}`, {
    method: "POST",
    body: JSON.stringify({ refresh }),
  });
}

export async function enrichOwnersBatch(
  leadIds: number[],
  options: {
    refresh?: boolean;
    onDesktopChunkComplete?: (saved: Array<{ leadId: number; ownerProfile: OwnerProfile }>) => void;
  } = {},
): Promise<EnrichOwnersBatchResponse> {
  const refresh = Boolean(options.refresh);
  if (isDesktopApp()) {
    try {
      const pre = await backendFetch<DesktopBatchCheckResponse>("/v1/intelligence/owner/batch", {
        method: "POST",
        body: JSON.stringify({ leadIds, refresh, cacheOnly: true }),
      });

      const cachedResults: EnrichOwnersBatchResponse["results"] = [];
      const missingInputs: DesktopOwnerSearchInput[] = [];

      for (const r of pre.results ?? []) {
        if (r.status === "completed") {
          cachedResults.push({
            leadId: r.leadId,
            status: "completed",
            cached: true,
            ownerProfile: r.ownerProfile ?? null,
          });
        } else if (r.input) {
          missingInputs.push(r.input);
        }
      }

      if (missingInputs.length === 0) {
        return {
          cachedCount: pre.cachedCount,
          queuedCount: 0,
          desktopCompletedCount: 0,
          desktopFoundCount: 0,
          results: cachedResults,
        };
      }

      const desktopResults: EnrichOwnersBatchResponse["results"] = [...cachedResults];
      const fallbackLeadIds: number[] = [];
      let desktopCompletedCount = 0;
      let desktopFoundCount = 0;

      // Process locally on the user's PC in chunks of 10 for fast completion + live UI updates
      for (let i = 0; i < missingInputs.length; i += 10) {
        const chunk = missingInputs.slice(i, i + 10);
        const out = await findDesktopOwners(chunk);
        if (!out || !Array.isArray(out.results)) {
          fallbackLeadIds.push(...chunk.map((c) => c.leadId));
          continue;
        }

        const toSave: Array<{ leadId: number; ownerProfile: OwnerProfile }> = [];
        const synthInputs: Array<{
          leadId: number;
          businessName: string;
          location?: string;
          website?: string;
          knownEmails?: string[];
          snippets: string[];
        }> = [];
        const seenChunkIds = new Set<number>();
        for (const item of out.results) {
          if (typeof item?.leadId !== "number") continue;
          seenChunkIds.add(item.leadId);
          if (item.ownerProfile) {
            const profile = item.ownerProfile as OwnerProfile;
            toSave.push({ leadId: item.leadId, ownerProfile: profile });
            if (profile.status !== "found" && item.desktopContext?.snippets?.length) {
              synthInputs.push({ leadId: item.leadId, ...item.desktopContext });
            }
          } else {
            toSave.push({
              leadId: item.leadId,
              ownerProfile: {
                status: "not_found",
                name: null,
                firstName: null,
                lastName: null,
                role: null,
                email: null,
                emailStatus: "missing",
                phone: null,
                instagram: null,
                linkedin: null,
                source: null,
                sources: [],
                confidence: 0,
                evidence: [],
                candidates: [],
                enrichedAt: new Date().toISOString(),
              },
            });
          }
        }

        if (synthInputs.length > 0) {
          try {
            const synth = await backendFetch<{
              results: Array<{ leadId: number; ownerProfile: OwnerProfile }>;
            }>("/v1/intelligence/owner/synthesize-batch", {
              method: "POST",
              timeoutMs: 15_000,
              body: JSON.stringify({ items: synthInputs }),
            });
            const upgradedById = new Map<number, OwnerProfile>();
            for (const s of synth?.results ?? []) {
              if (s?.ownerProfile?.status === "found") {
                upgradedById.set(s.leadId, s.ownerProfile);
              }
            }
            for (const entry of toSave) {
              const up = upgradedById.get(entry.leadId);
              if (up) entry.ownerProfile = up;
            }
          } catch {
            // Keep local desktop results if AI snippet synthesis fails
          }
        }

        for (const entry of toSave) {
          desktopCompletedCount += 1;
          if (entry.ownerProfile.status === "found") desktopFoundCount += 1;
          desktopResults.push({
            leadId: entry.leadId,
            status: "completed",
            cached: false,
            ownerProfile: entry.ownerProfile,
          });
        }

        if (toSave.length > 0) {
          await backendFetch<{ savedCount: number }>("/v1/intelligence/owner/save-batch", {
            method: "POST",
            body: JSON.stringify({ results: toSave }),
          });
          options.onDesktopChunkComplete?.(toSave);
        }

        for (const c of chunk) {
          if (!seenChunkIds.has(c.leadId)) {
            fallbackLeadIds.push(c.leadId);
          }
        }
      }

      let fallbackQueuedCount = 0;
      if (fallbackLeadIds.length > 0) {
        const fb = await backendFetch<EnrichOwnersBatchResponse>("/v1/intelligence/owner/batch", {
          method: "POST",
          body: JSON.stringify({ leadIds: fallbackLeadIds, refresh }),
        });
        fallbackQueuedCount = fb.queuedCount;
        desktopResults.push(...(fb.results ?? []));
      }

      return {
        cachedCount: pre.cachedCount,
        queuedCount: fallbackQueuedCount,
        desktopCompletedCount,
        desktopFoundCount,
        results: desktopResults,
      };
    } catch {
      // Fall back seamlessly to Railway queue
    }
  }

  return backendFetch<EnrichOwnersBatchResponse>("/v1/intelligence/owner/batch", {
    method: "POST",
    body: JSON.stringify({ leadIds, refresh }),
  });
}

export async function getLeadOwner(
  leadId: number,
): Promise<{ ownerProfile: OwnerProfile | null; ownerEnrichedAt: string | null }> {
  return backendFetch<{ ownerProfile: OwnerProfile | null; ownerEnrichedAt: string | null }>(
    `/v1/intelligence/owner/${leadId}`,
  );
}

// ─── Opportunity Intelligence (Council of Critics) Client ────────────────────

export type OpportunityAuditFindingDTO = {
  id: string;
  criticDomain: string;
  opportunityType: "visible_deficiency" | "growth_opportunity" | "operational_opportunity";
  problemKey: string;
  claim: string;
  evidenceRefs: string[];
  status: "observed" | "inferred";
  severity: number;
  confidence: number;
  businessImpact: number;
  matchedServices: string[];
  recommendedSolution: string;
};

export type OpportunityAuditRecordDTO = {
  id: string;
  business_id: string;
  profession_slug: string;
  service_profile_hash: string;
  rubric_version: string;
  audit_version: string;
  evidence_hash: string | null;
  status: "pending" | "analyzing" | "scored" | "no_opportunity" | "insufficient_evidence" | "failed";
  opportunity_score: number | null;
  score_breakdown: {
    identifiedNeed: number;
    serviceFit: number;
    businessImpact: number;
    evidenceConfidence: number;
    actionability: number;
  } | null;
  opportunity_type_breakdown: {
    visible_deficiency?: number;
    growth_opportunity?: number;
    operational_opportunity?: number;
  } | null;
  opportunity_reason: string | null;
  recommended_services: string[] | null;
  confidence: number | null;
  findings: OpportunityAuditFindingDTO[] | null;
  contradictions: Array<{ problemKey: string; critics: string[]; description: string }> | null;
  critics_run: string[] | null;
  failure_reason: string | null;
  audited_at: string | null;
};

export type LeadOpportunityAuditResponse = {
  audit: OpportunityAuditRecordDTO | null;
  evidenceById: Record<string, { id: string; source: string; summary: string; reliability: string; collectedAt: string }>;
  profile: {
    professionSlug: string;
    services: string[];
    specializations: string[];
    customDescription: string | null;
    profileVersion: number;
    serviceProfileHash: string;
  } | null;
  staleForCurrentProfile: boolean;
  baseline: { score: number | null; reason: string | null };
};

export async function getLeadOpportunityAudit(leadId: number): Promise<LeadOpportunityAuditResponse> {
  return backendFetch<LeadOpportunityAuditResponse>(`/v1/intelligence/opportunity-audit/${leadId}`);
}

export async function triggerLeadOpportunityAudit(
  leadId: number,
  forceRefresh = false,
): Promise<{ outcome: "scheduled" | "reused" | "skipped"; serviceProfileHash: string }> {
  return backendFetch<{ outcome: "scheduled" | "reused" | "skipped"; serviceProfileHash: string }>(
    `/v1/intelligence/opportunity-audit/${leadId}/run`,
    {
      method: "POST",
      body: JSON.stringify({ forceRefresh }),
    },
  );
}

export async function saveFreelancerServiceProfileApi(payload: {
  professionSlug: string;
  services: string[];
  specializations?: string[];
  customDescription?: string | null;
}): Promise<{ profile: NonNullable<LeadOpportunityAuditResponse["profile"]> }> {
  return backendFetch<{ profile: NonNullable<LeadOpportunityAuditResponse["profile"]> }>(
    "/v1/intelligence/service-profile",
    {
      method: "PUT",
      body: JSON.stringify(payload),
    },
  );
}

// ─── Deep Opportunity Investigation Client ───────────────────────────────────

export type DeepAuditHistoryItemDTO = {
  investigationId: string;
  outcome: DeepInvestigationResult["outcome"];
  score: number | null;
  executionTarget: "desktop" | "cloud";
  investigatedAt: string;
  findingsCount: number;
  summary: string;
};

export type LeadDeepAuditResponse = {
  deepAudit: DeepInvestigationResult | null;
  history: DeepAuditHistoryItemDTO[];
  discoverySummary: {
    score: number | null;
    status: string | null;
    source: string | null;
    reason: string | null;
  };
  profile: LeadOpportunityAuditResponse["profile"];
  staleForCurrentProfile: boolean;
};

export async function getLeadDeepAudit(leadId: number): Promise<LeadDeepAuditResponse> {
  return backendFetch<LeadDeepAuditResponse>(`/v1/intelligence/deep-audit/${leadId}`);
}

function stageLabelFor(stageId: string): string {
  return DEEP_AUDIT_STAGES.find((s) => s.id === stageId)?.label ?? stageId;
}

function pendingEvidenceStorageKey(leadId: number): string {
  return `mast_desktop_pending_deep_evidence_v1:${leadId}`;
}

type PendingLocalDeepEvidenceRecord = {
  leadId: number;
  investigationId: string;
  website: string | null;
  savedAt: string;
  evidence: DeepRawEvidence;
};

async function savePendingLocalDeepEvidence(
  leadId: number,
  website: string | null,
  investigationId: string,
  evidence: DeepRawEvidence,
): Promise<void> {
  const key = pendingEvidenceStorageKey(leadId);
  const record: PendingLocalDeepEvidenceRecord = {
    leadId,
    investigationId,
    website: website ?? null,
    savedAt: new Date().toISOString(),
    evidence,
  };
  const serialized = JSON.stringify(record);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, serialized);
    }
  } catch {
    // ignore localStorage quota errors
  }
  await setDesktopDeepAuditQueueState(key, serialized);
}

async function loadPendingLocalDeepEvidence(
  leadId: number,
  expectedWebsite: string | null,
): Promise<PendingLocalDeepEvidenceRecord | null> {
  const key = pendingEvidenceStorageKey(leadId);
  let raw: string | null = null;
  try {
    raw = await getDesktopDeepAuditQueueState(key);
  } catch {
    raw = null;
  }
  if (!raw) {
    try {
      if (typeof localStorage !== "undefined") {
        raw = localStorage.getItem(key);
      }
    } catch {
      raw = null;
    }
  }
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as PendingLocalDeepEvidenceRecord;
    if (!parsed || !parsed.evidence || !Array.isArray(parsed.evidence.websitePages)) {
      return null;
    }
    // Discard stale cache older than 24h or for a different website URL
    const ageMs = Date.now() - Date.parse(parsed.savedAt || "");
    if (!Number.isFinite(ageMs) || ageMs > 24 * 60 * 60 * 1000) {
      return null;
    }
    const norm = (u: string | null | undefined) => (u || "").trim().toLowerCase();
    if (expectedWebsite && parsed.website && norm(expectedWebsite) !== norm(parsed.website)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function clearPendingLocalDeepEvidence(leadId: number): Promise<void> {
  const key = pendingEvidenceStorageKey(leadId);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore
  }
  await setDesktopDeepAuditQueueState(key, "");
}

/**
 * Runs a Deep Opportunity Investigation for a single lead.
 *
 * Execution target policy (strict):
 *   - On MAST Desktop (`isDesktopApp() === true`): executes 100% locally via
 *     Tauri + local Playwright (`runDesktopDeepAudit`), then persists/analyzes
 *     via `POST /v1/intelligence/deep-audit/:leadId/finalize` with
 *     `execution_target: "desktop"`. NEVER falls back to cloud execution!
 *     If `/finalize` fails (e.g. transient API outage), local evidence stays
 *     persisted on disk so retries reuse it without loss or duplicate audits.
 *   - On Web (`isDesktopApp() === false`): executes via individual cloud
 *     endpoint `POST /v1/intelligence/deep-audit/:leadId/run`.
 */
export async function runLeadDeepAudit(
  leadId: number,
  options: {
    lead?: Partial<Lead> | null;
    onStage?: (stage: DeepAuditStageId, label: string) => void;
    onLocalEvidenceCollected?: (meta: { investigationId: string; fromRecoveryCache: boolean }) => void;
    forceRecrawl?: boolean;
    signal?: AbortSignal;
    useAi?: boolean;
  } = {},
): Promise<{ deepAudit: DeepInvestigationResult }> {
  if (isDesktopApp()) {
    const emitStage = (stage: DeepAuditStageId) => {
      options.onStage?.(stage, stageLabelFor(stage));
    };

    emitStage("gathering_business_info");

    // Resolve lead details if caller did not pass them
    let leadInfo = options.lead ?? null;
    if (!leadInfo || !leadInfo.businessName) {
      leadInfo = await getLead(leadId);
    }

    if (options.signal?.aborted) {
      throw new Error("Deep audit cancelled");
    }

    const expectedWebsite = leadInfo?.website ?? null;
    const recoveredDraft = options.forceRecrawl
      ? null
      : await loadPendingLocalDeepEvidence(leadId, expectedWebsite);

    let rawEvidence: DeepRawEvidence;
    let investigationId: string;

    if (recoveredDraft) {
      rawEvidence = recoveredDraft.evidence;
      investigationId = recoveredDraft.investigationId;
      options.onLocalEvidenceCollected?.({
        investigationId,
        fromRecoveryCache: true,
      });
    } else {
      // Reuse desktop IG Watcher locally if connected & handle present (zero cloud scrape)
      let existingInstagram: {
        instagramAccessible?: boolean | null;
        instagramBio?: string | null;
        instagramFollowers?: number | null;
        instagramPostsCount?: number | null;
        instagramLastPostDays?: number | null;
        instagramExternalUrl?: string | null;
      } | null = null;

      const rawHandle = leadInfo?.instagramHandle?.replace(/^@/, "").trim();
      if (rawHandle) {
        try {
          const watcher = await getDesktopIgWatcherStatus();
          if (watcher?.connected) {
            const igRes = await checkDesktopIgProfile(rawHandle);
            if (igRes && igRes.ok) {
              existingInstagram = {
                instagramAccessible: true,
                instagramBio: igRes.bio,
                instagramFollowers: igRes.followersCount,
                instagramPostsCount: igRes.postsCount,
                instagramLastPostDays: igRes.lastPostDaysAgo,
              };
            }
          }
        } catch {
          // Non-fatal: deep_audit.py will inspect public IG metadata directly
        }
      }

      if (options.signal?.aborted) {
        throw new Error("Deep audit cancelled");
      }

      rawEvidence = await runDesktopDeepAudit(
        {
          leadId,
          businessId: leadInfo?.businessId ?? null,
          businessName: leadInfo?.businessName || "Business",
          category: leadInfo?.category ?? null,
          niche: leadInfo?.niche ?? null,
          address: leadInfo?.address ?? leadInfo?.location ?? null,
          location: leadInfo?.location ?? null,
          website: leadInfo?.website ?? null,
          email: leadInfo?.email ?? null,
          phone: leadInfo?.phone ?? null,
          instagram: leadInfo?.instagramHandle ?? null,
          reviewsRating: leadInfo?.rating ?? null,
          reviewsCount: leadInfo?.reviewsCount ?? null,
          isDisqualified: Boolean(leadInfo?.isDisqualified),
          existingInstagram,
        },
        (progress) => {
          if (progress?.stage) {
            emitStage(progress.stage as DeepAuditStageId);
          }
        },
      );

      if (options.signal?.aborted) {
        throw new Error("Deep audit cancelled");
      }

      investigationId = `deep_${leadId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await savePendingLocalDeepEvidence(leadId, expectedWebsite, investigationId, rawEvidence);
      options.onLocalEvidenceCollected?.({
        investigationId,
        fromRecoveryCache: false,
      });
    }

    emitStage("identifying_opportunities");
    emitStage("generating_conversation");
    emitStage("council_review");
    emitStage("finalizing_report");

    const finalized = await backendFetch<{ deepAudit: DeepInvestigationResult }>(
      `/v1/intelligence/deep-audit/${leadId}/finalize`,
      {
        method: "POST",
        timeoutMs: 35_000,
        body: JSON.stringify({
          execution_target: "desktop",
          investigationId,
          evidence: rawEvidence,
          useAi: options.useAi ?? true,
        }),
      },
    );

    await clearPendingLocalDeepEvidence(leadId);
    return finalized;
  }

  // Web application path: individual cloud deep audit
  options.onStage?.("inspecting_website", stageLabelFor("inspecting_website"));
  const res = await backendFetch<{ deepAudit: DeepInvestigationResult }>(
    `/v1/intelligence/deep-audit/${leadId}/run`,
    {
      method: "POST",
      timeoutMs: 45_000,
      body: JSON.stringify({
        execution_target: "cloud",
        useAi: options.useAi ?? true,
      }),
    },
  );
  options.onStage?.("finalizing_report", stageLabelFor("finalizing_report"));
  return res;
}
