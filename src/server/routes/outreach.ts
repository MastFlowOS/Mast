import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { createRateLimiter } from "../../middleware/rateLimit.js";
import { supabaseAdmin } from "../../lib/supabaseAdmin.js";
import { getPlan, type PlanId } from "../../config/plans.js";
import { canUseAiFeature } from "../../lib/aiAccess.js";
import {
  aiEnabled,
  AI_MODEL,
  generateJSON,
  getAiModel,
  type ModelTier,
} from "../../lib/ai.js";
import {
  buildOutreachPrompt,
  sanitizeOutreachOutput,
  type OutreachChannel,
  type OutreachAction,
  type OutreachTone,
} from "../../lib/outreachPrompt.js";
import { resolveWorkspaceContext } from "../../lib/workspaceContext.js";
import { inspectWebsiteSnapshot } from "../../lib/leadInvestigate.js";
import { labelForProfessionSlug, professionSlugForLabel } from "../../lib/professions.js";
import {
  parseFreelancerServiceProfile,
  resolveEffectiveServiceProfile,
} from "../../opportunityIntelligence/serviceCatalog.js";

export const outreachRouter = Router();

// Per-user rate limiter for AI outreach drafting (10 calls/min per authenticated user)
export const outreachDraftLimiter = createRateLimiter({ windowMs: 60_000, max: 10 });

export function resetOutreachRateLimiter(): void {
  outreachDraftLimiter.reset();
}

const MAX_CUSTOM_INSTRUCTIONS_LENGTH = 2000;
const MAX_CONTEXT_NOTES_LENGTH = 2000;
const MAX_SENDER_NAME_LENGTH = 100;
const MAX_SUBJECT_LENGTH = 250;
const MAX_BODY_LENGTH = 10000;
const MAX_TEMPLATE_LENGTH = 100;

const ALLOWED_CHANNELS = ["email", "instagram", "phone", "contact_form"] as const;
const ALLOWED_ACTIONS = ["generate", "rewrite", "shorten", "expand", "objections"] as const;
const ALLOWED_TONES = ["friendly", "professional", "direct", "casual", "urgent"] as const;

const RECOGNIZED_PERSONALIZATION_KEYS = [
  "businessNameAndNiche",
  "recentInstagramActivity",
  "locationAndLocalMarket",
  "businessReviewsAndReputation",
  "similarBusinessSuccessStories",
] as const;

async function resolveUserProfile(userId: string): Promise<{
  plan: PlanId;
  focusArea?: string;
  fullName?: string;
  workspaceOwnerId: string;
}> {
  const ctx = await resolveWorkspaceContext(userId);
  const { data: profile, error } = await supabaseAdmin
    .from("profiles")
    .select("subscription_plan, settings, full_name")
    .eq("id", userId)
    .single();
  if (error) throw error;

  let ownerProfile: any = profile;
  if (ctx.workspaceOwnerId !== userId) {
    const { data: op } = await supabaseAdmin
      .from("profiles")
      .select("subscription_plan, settings, full_name")
      .eq("id", ctx.workspaceOwnerId)
      .single();
    if (op) ownerProfile = op;
  }

  const plan = getPlan(ownerProfile?.subscription_plan).id;
  // Canonical workspace-owner-first freelancer profile resolution (aligned with
  // discover.ts and intelligence.ts): workspace owner's focus/services govern
  // the workspace, falling back to acting member only if owner has none.
  const ownerServiceProfile = parseFreelancerServiceProfile(
    ownerProfile?.settings as Record<string, unknown> | null,
  );
  const actorServiceProfile = parseFreelancerServiceProfile(
    profile?.settings as Record<string, unknown> | null,
  );
  const effectiveServiceProfile = resolveEffectiveServiceProfile({
    workspaceOwnerProfile: ownerServiceProfile,
    actorProfile: actorServiceProfile,
  });
  const focusArea =
    (effectiveServiceProfile
      ? labelForProfessionSlug(effectiveServiceProfile.professionSlug) ?? undefined
      : undefined) ??
    ((ownerProfile?.settings as Record<string, unknown> | null)?.focusArea as string | undefined) ??
    ((profile?.settings as Record<string, unknown> | null)?.focusArea as string | undefined);
  const fullName = profile?.full_name as string | undefined;
  return { plan, focusArea, fullName, workspaceOwnerId: ctx.workspaceOwnerId };
}

/**
 * GET /v1/outreach/status
 *
 * Lightweight, safe capability check exposing whether AI generation is configured
 * and the active model identifier without exposing secrets or keys.
 */
outreachRouter.get("/status", requireAuth, (_req, res) => {
  return res.json({
    aiConfigured: aiEnabled(),
    model: aiEnabled() ? AI_MODEL : null,
  });
});

/**
 * POST /v1/outreach/draft
 *
 * Authenticated AI Outreach Drafting endpoint powered by OpenRouter Free (openrouter/free).
 * Supports generating, rewriting, shortening, expanding, and handling objections.
 *
 * Gated by user plan (paid plan required).
 * Verifies lead ownership (both leadId and userId).
 */
outreachRouter.post("/draft", requireAuth, outreachDraftLimiter, async (req, res, next) => {
  try {
    const prepStart = Date.now();
    const userId = req.user!.id;

    if (!aiEnabled()) {
      return res.status(503).json({
        code: "ai_unavailable",
        message: "AI outreach drafting is not configured on this deployment.",
      });
    }

    const { plan, focusArea, fullName, workspaceOwnerId } = await resolveUserProfile(userId);
    if (!canUseAiFeature(plan, "outreachDraft")) {
      return res.status(403).json({
        code: "plan_restricted",
        message: "AI outreach drafting requires a paid plan (Starter, Pro, or Premium).",
      });
    }

    const {
      leadId: rawLeadId,
      channel,
      action = "generate",
      tone = "friendly",
      template,
      lengthPreference,
      customInstructions,
      subject: clientSubject,
      body: clientBody,
      senderName,
      personalization = {},
      contextNotes,
      tier: clientTier,
      playbookId,
      target: clientTarget,
    } = req.body ?? {};

    const leadId = Number(rawLeadId);
    if (!Number.isFinite(leadId) || leadId <= 0) {
      return res.status(400).json({
        code: "invalid_lead_id",
        message: "Valid numeric leadId is required.",
      });
    }

    if (!channel || !ALLOWED_CHANNELS.includes(channel as OutreachChannel)) {
      return res.status(400).json({
        code: "invalid_channel",
        message: `Channel must be one of: ${ALLOWED_CHANNELS.join(", ")}.`,
      });
    }

    if (!action || !ALLOWED_ACTIONS.includes(action as OutreachAction)) {
      return res.status(400).json({
        code: "invalid_action",
        message: `Action must be one of: ${ALLOWED_ACTIONS.join(", ")}.`,
      });
    }

    if (tone !== undefined && (!tone || !ALLOWED_TONES.includes(tone as OutreachTone))) {
      return res.status(400).json({
        code: "invalid_tone",
        message: `Tone must be one of: ${ALLOWED_TONES.join(", ")}.`,
      });
    }

    if (customInstructions !== undefined) {
      if (typeof customInstructions !== "string") {
        return res.status(400).json({
          code: "invalid_input",
          message: "customInstructions must be a string.",
        });
      }
      if (customInstructions.length > MAX_CUSTOM_INSTRUCTIONS_LENGTH) {
        return res.status(400).json({
          code: "excessive_input",
          message: `customInstructions exceeds maximum length of ${MAX_CUSTOM_INSTRUCTIONS_LENGTH} characters.`,
        });
      }
    }

    if (contextNotes !== undefined) {
      if (typeof contextNotes !== "string") {
        return res.status(400).json({
          code: "invalid_input",
          message: "contextNotes must be a string.",
        });
      }
      if (contextNotes.length > MAX_CONTEXT_NOTES_LENGTH) {
        return res.status(400).json({
          code: "excessive_input",
          message: `contextNotes exceeds maximum length of ${MAX_CONTEXT_NOTES_LENGTH} characters.`,
        });
      }
    }

    if (senderName !== undefined) {
      if (typeof senderName !== "string") {
        return res.status(400).json({
          code: "invalid_input",
          message: "senderName must be a string.",
        });
      }
      if (senderName.length > MAX_SENDER_NAME_LENGTH) {
        return res.status(400).json({
          code: "excessive_input",
          message: `senderName exceeds maximum length of ${MAX_SENDER_NAME_LENGTH} characters.`,
        });
      }
    }

    if (clientSubject !== undefined) {
      if (typeof clientSubject !== "string") {
        return res.status(400).json({
          code: "invalid_input",
          message: "subject must be a string.",
        });
      }
      if (clientSubject.length > MAX_SUBJECT_LENGTH) {
        return res.status(400).json({
          code: "excessive_input",
          message: `subject exceeds maximum length of ${MAX_SUBJECT_LENGTH} characters.`,
        });
      }
    }

    if (clientBody !== undefined) {
      if (typeof clientBody !== "string") {
        return res.status(400).json({
          code: "invalid_input",
          message: "body must be a string.",
        });
      }
      if (clientBody.length > MAX_BODY_LENGTH) {
        return res.status(400).json({
          code: "excessive_input",
          message: `body exceeds maximum length of ${MAX_BODY_LENGTH} characters.`,
        });
      }
    }

    if (template !== undefined) {
      if (typeof template !== "string") {
        return res.status(400).json({
          code: "invalid_input",
          message: "template must be a string.",
        });
      }
      if (template.length > MAX_TEMPLATE_LENGTH) {
        return res.status(400).json({
          code: "excessive_input",
          message: `template exceeds maximum length of ${MAX_TEMPLATE_LENGTH} characters.`,
        });
      }
    }

    if (personalization !== undefined) {
      if (
        typeof personalization !== "object" ||
        personalization === null ||
        Array.isArray(personalization)
      ) {
        return res.status(400).json({
          code: "invalid_personalization",
          message: "personalization must be an object with boolean flags.",
        });
      }
      for (const [key, val] of Object.entries(personalization)) {
        if (!RECOGNIZED_PERSONALIZATION_KEYS.includes(key as any)) {
          return res.status(400).json({
            code: "invalid_personalization",
            message: `Unrecognized personalization option: ${key}.`,
          });
        }
        if (typeof val !== "boolean") {
          return res.status(400).json({
            code: "invalid_personalization",
            message: `personalization field '${key}' must be a boolean.`,
          });
        }
      }
    }

    const existingBody = typeof clientBody === "string" ? clientBody.trim() : "";
    if (["rewrite", "shorten", "expand"].includes(action) && !existingBody) {
      return res.status(400).json({
        code: "missing_body",
        message: "Existing draft body is required to rewrite, shorten, or expand.",
      });
    }

    // Load lead from database by BOTH lead ID and authenticated user ID.
    // Never trust lead facts supplied by the client.
    const { data: lead, error: leadError } = await supabaseAdmin
      .from("leads")
      .select(
        `
        id,
        user_id,
        business_id,
        business_name,
        niche,
        email,
        phone,
        website,
        instagram_handle,
        location,
        status,
        priority,
        opportunity_score,
        profession_slug,
        ig_bio,
        ig_last_post,
        ig_followers,
        owner_profile
      `,
      )
      .eq("id", leadId)
      .eq("user_id", workspaceOwnerId)
      .maybeSingle();

    if (leadError) throw leadError;
    if (!lead) {
      return res.status(404).json({
        code: "not_found",
        message: "Lead not found or access denied.",
      });
    }

    // Load linked business details if available
    let business: Record<string, unknown> | null = null;
    if (lead.business_id) {
      const { data: biz } = await supabaseAdmin
        .from("businesses")
        .select(
          "name, category, niche, address, region, country_code, website, email, phone, instagram, reviews_count, reviews_rating, signals, website_is_weak, load_time_ms",
        )
        .eq("id", lead.business_id)
        .maybeSingle();
      business = biz;
    }

    // Load recent lead activities defensively for sequence continuity (e.g. follow-up context)
    let recentActivities: any[] = [];
    try {
      const { data: acts } = await supabaseAdmin
        .from("lead_activities")
        .select("type, channel, subject, body, content, metadata, timestamp")
        .eq("lead_id", leadId)
        .eq("user_id", workspaceOwnerId)
        .order("timestamp", { ascending: false })
        .limit(10);
      if (acts && Array.isArray(acts)) {
        recentActivities = acts;
      }
    } catch {
      // Graceful degradation when lead_activities is unmocked or unavailable
    }

    const previousSends = recentActivities.filter((a) =>
      ["email_sent", "instagram_sent", "call_completed", "contact_form_sent"].includes(a.type),
    );
    const sequenceHistory = {
      isFollowUp:
        previousSends.length > 0 ||
        (typeof template === "string" &&
          /^(follow_up|follow_up_2day|follow_up_5day|buried_bump|reengagement|pricing_transition)$/i.test(template)),
      touchCount: previousSends.length > 0 ? previousSends.length + 1 : 1,
      previousSends: previousSends.map((s) => {
        const rawText = typeof s.body === "string" && s.body.trim() ? s.body : typeof s.content === "string" ? s.content : "";
        return {
          channel: s.channel,
          subject: s.subject,
          timestamp: s.timestamp,
          bodySnippet: rawText ? rawText.replace(/\s+/g, " ").trim().slice(0, 320) : undefined,
        };
      }),
    };

    const latestReply = recentActivities.find((a) => a.type === "reply_received");
    const effectiveContextNotes = [
      contextNotes,
      latestReply
        ? `Client's latest reply (${latestReply.channel || "outreach"}): ${latestReply.content || ""}`
        : undefined,
    ]
      .filter(Boolean)
      .join("\n");

    // Optional enrichment from Custom Playbooks, Website Visual Audit, and Booking Link.
    // All three are wrapped in defensive try/catch so missing migrations or minimal test
    // mocks never break outreach drafting.
    let userPlaybook: { name: string; instructions: string; exampleMessages?: string | null } | undefined;
    try {
      if (playbookId !== "none") {
        let pbQuery = (supabaseAdmin as any)
          .from("outreach_playbooks")
          .select("id, name, prompt_instructions, example_messages")
          .eq("user_id", workspaceOwnerId);
        if (typeof playbookId === "string" && playbookId.trim()) {
          pbQuery = pbQuery.eq("id", playbookId.trim());
        } else {
          pbQuery = pbQuery.eq("is_default", true);
        }
        const { data: pb } = await pbQuery.limit(1).maybeSingle();
        if (pb?.prompt_instructions) {
          userPlaybook = {
            name: String(pb.name || "Custom Playbook"),
            instructions: String(pb.prompt_instructions),
            exampleMessages: pb.example_messages ? String(pb.example_messages) : null,
          };
        }
      }
    } catch {
      // Non-fatal
    }

    let websiteVisualCritique: { visualSummary?: string | null; auditBullets?: string[] } | undefined;
    try {
      const { data: audit } = await (supabaseAdmin as any)
        .from("lead_website_audits")
        .select("visual_summary, audit_bullets")
        .eq("lead_id", leadId)
        .eq("user_id", workspaceOwnerId)
        .maybeSingle();
      if (audit && (audit.visual_summary || (Array.isArray(audit.audit_bullets) && audit.audit_bullets.length > 0))) {
        websiteVisualCritique = {
          visualSummary: audit.visual_summary ?? null,
          auditBullets: Array.isArray(audit.audit_bullets) ? audit.audit_bullets.map(String) : [],
        };
      }
    } catch {
      // Non-fatal
    }

    let bookingUrl: string | undefined;
    try {
      const { data: bookingRow } = await (supabaseAdmin as any)
        .from("workspace_booking_settings")
        .select("booking_url")
        .eq("owner_id", workspaceOwnerId)
        .maybeSingle();
      if (bookingRow?.booking_url) {
        bookingUrl = String(bookingRow.booking_url);
      }
    } catch {
      // Non-fatal
    }

    // Fast live homepage observation fallback when generating a fresh draft without a cached visual audit
    const resolvedWebsite = (lead.website as string | null) || (business?.website as string | null) || null;
    const websiteObservations: string[] = [];
    if (action === "generate" && resolvedWebsite && !websiteVisualCritique) {
      try {
        const snap = await Promise.race([
          inspectWebsiteSnapshot(resolvedWebsite),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
        ]);
        if (snap && snap.checked) {
          if (snap.brokenLinks && snap.brokenLinks.length > 0) {
            websiteObservations.push(
              `Unlinked customer action button detected on homepage: ${snap.brokenLinks.slice(0, 2).join("; ")}.`,
            );
          }
          if (snap.cmsOrTech.length > 0) {
            websiteObservations.push(`Website platform: ${snap.cmsOrTech.join(", ")}.`);
          }
          if (!snap.https) {
            websiteObservations.push("Website is not using HTTPS/SSL.");
          }
          if (snap.bookingTools.length === 0) {
            websiteObservations.push("No embedded online booking tool (Calendly/Booksy/Square/etc.) detected on homepage.");
          } else {
            websiteObservations.push(`Uses online booking: ${snap.bookingTools.join(", ")}.`);
          }
          if (!snap.brokenLinks || snap.brokenLinks.length === 0) {
            websiteObservations.push(
              "No dead customer buttons detected—keep any website comment natural and big-picture (e.g., making the design/layout look cleaner and more modern, or helping turn visitors into customers).",
            );
          }
        }
      } catch {
        // Non-fatal: live website check never blocks drafting
      }
    }

    // Server-enforced model tier policy:
    // - Starter: always Fast tier. Never elevated by client request.
    // - Pro and Premium: Pro tier by default, or Fast tier if explicitly chosen.
    // Both tiers route through OpenRouter free model router (openrouter/free).
    const tier: ModelTier = plan === "starter" ? "fast" : clientTier === "fast" ? "fast" : "pro";

    const ownerProfileRaw =
      (lead as any).owner_profile && typeof (lead as any).owner_profile === "object"
        ? ((lead as any).owner_profile as Record<string, any>)
        : null;
    const hasFoundOwner = Boolean(ownerProfileRaw?.name && ownerProfileRaw?.status !== "not_found");
    const effectiveTarget: "owner" | "business" =
      clientTarget === "business" ? "business" : hasFoundOwner ? "owner" : "business";

    // Build research-grounded prompt (zero em dashes, 5th-grade readability, dynamic CTAs, native channel fit)
    const { system: systemPrompt, user: userPayloadString } = buildOutreachPrompt({
      channel: channel as OutreachChannel,
      action: action as OutreachAction,
      tone: tone as OutreachTone,
      template,
      lengthPreference:
        lengthPreference === "short" || lengthPreference === "standard" || lengthPreference === "detailed"
          ? lengthPreference
          : undefined,
      customInstructions,
      senderName: senderName || fullName,
      contextNotes: effectiveContextNotes || undefined,
      currentDraft: {
        subject: clientSubject || undefined,
        body: existingBody || undefined,
      },
      lead: {
        businessName: lead.business_name || (business?.name as string) || "the business",
        niche: lead.niche || (business?.niche as string) || undefined,
        website: lead.website || (business?.website as string) || undefined,
        instagram: lead.instagram_handle || (business?.instagram as string) || undefined,
        phone: lead.phone || (business?.phone as string) || undefined,
        email: lead.email || (business?.email as string) || undefined,
        opportunityScore: lead.opportunity_score ?? undefined,
        location: lead.location || (business?.address as string) || undefined,
        region: (business?.region as string) || undefined,
        reviewsCount: (business?.reviews_count as number) || undefined,
        reviewsRating: (business?.reviews_rating as number) || undefined,
        websiteIsWeak: (business?.website_is_weak as boolean) || undefined,
        loadTimeMs: (business?.load_time_ms as number) || undefined,
        igFollowers: (lead as any).ig_followers || undefined,
        igBio: (lead as any).ig_bio || undefined,
        igLastPost: (lead as any).ig_last_post || undefined,
        websiteObservations: websiteObservations.length > 0 ? websiteObservations : undefined,
        signals: (business?.signals as Record<string, unknown> | undefined) || undefined,
        target: effectiveTarget,
        ownerName: effectiveTarget === "owner" ? String(ownerProfileRaw?.name || "") || undefined : undefined,
        ownerFirstName:
          effectiveTarget === "owner"
            ? String(ownerProfileRaw?.firstName || String(ownerProfileRaw?.name || "").split(" ")[0] || "") || undefined
            : undefined,
        ownerRole: effectiveTarget === "owner" ? String(ownerProfileRaw?.role || "") || undefined : undefined,
      },
      freelancer: {
        profession: focusArea || (lead.profession_slug ? lead.profession_slug.replace(/_/g, " ") : undefined),
        professionSlug: professionSlugForLabel(focusArea) || lead.profession_slug || undefined,
        senderName: senderName || fullName || undefined,
        bookingUrl,
      },
      personalization,
      sequenceHistory,
      userPlaybook,
      websiteVisualCritique,
    });

    const aiResult = await generateJSON<{ subject?: string | null; body?: string }>({
      system: systemPrompt,
      user: userPayloadString,
      tier,
      feature: "outreach_draft",
      contextPrepMs: Date.now() - prepStart,
      maxTokens: 1200,
      timeoutMs: 28000,
    });

    const rawResult = aiResult as any;
    // Unwrap common nested response wrappers if present
    const payload =
      rawResult && typeof rawResult === "object" && rawResult.data && typeof rawResult.data === "object"
        ? rawResult.data
        : rawResult && typeof rawResult === "object" && rawResult.response && typeof rawResult.response === "object"
          ? rawResult.response
          : rawResult;

    const extractedBody =
      typeof payload?.body === "string" && payload.body.trim()
        ? payload.body.trim()
        : typeof payload?.message === "string" && payload.message.trim()
          ? payload.message.trim()
          : typeof payload?.content === "string" && payload.content.trim()
            ? payload.content.trim()
            : typeof payload?.text === "string" && payload.text.trim()
              ? payload.text.trim()
              : typeof payload?.draft === "string" && payload.draft.trim()
                ? payload.draft.trim()
                : typeof payload?.email === "string" && payload.email.trim()
                  ? payload.email.trim()
                  : typeof payload?.output === "string" && payload.output.trim()
                    ? payload.output.trim()
                    : typeof payload === "string" && payload.trim()
                      ? payload.trim()
                      : null;

    if (!extractedBody) {
      throw new Error("AI response did not contain a valid generated message body");
    }

    const extractedSubject =
      typeof payload?.subject === "string" && payload.subject.trim()
        ? payload.subject.trim()
        : typeof payload?.subjectLine === "string" && payload.subjectLine.trim()
          ? payload.subjectLine.trim()
          : typeof payload?.subject_line === "string" && payload.subject_line.trim()
            ? payload.subject_line.trim()
            : typeof payload?.title === "string" && payload.title.trim()
              ? payload.title.trim()
              : null;

    const { subject, body } = sanitizeOutreachOutput(
      { subject: extractedSubject, body: extractedBody },
      channel as OutreachChannel,
      clientSubject,
    );

    return res.json({
      subject,
      body,
      channel,
      action,
      model: getAiModel(tier),
      tier,
    });
  } catch (err) {
    next(err);
  }
});

// ─── Custom AI Outreach Playbooks / Voice Skills ─────────────────────────────

const playbookReadLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });
const playbookWriteLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });

const PlaybookBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(300).optional().nullable(),
  promptInstructions: z.string().trim().min(10).max(4000),
  exampleMessages: z.string().trim().max(4000).optional().nullable(),
  isDefault: z.boolean().optional().default(false),
});

const PlaybookPatchSchema = PlaybookBodySchema.partial();

function formatPlaybookRow(row: any) {
  return {
    id: String(row.id),
    name: String(row.name ?? ""),
    description: row.description ?? null,
    promptInstructions: String(row.prompt_instructions ?? ""),
    exampleMessages: row.example_messages ?? null,
    isDefault: Boolean(row.is_default),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

outreachRouter.get("/playbooks", requireAuth, playbookReadLimiter, async (req, res, next) => {
  try {
    const ctx = await resolveWorkspaceContext(req.user!.id);
    const { data, error } = await (supabaseAdmin as any)
      .from("outreach_playbooks")
      .select("*")
      .eq("user_id", ctx.workspaceOwnerId)
      .order("is_default", { ascending: false })
      .order("updated_at", { ascending: false })
      .limit(50);

    if (error) throw error;
    return res.json({ playbooks: (data ?? []).map(formatPlaybookRow) });
  } catch (err) {
    next(err);
  }
});

outreachRouter.post("/playbooks", requireAuth, playbookWriteLimiter, async (req, res, next) => {
  try {
    const ctx = await resolveWorkspaceContext(req.user!.id);
    const parsed = PlaybookBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        code: "invalid_playbook",
        message: parsed.error.issues[0]?.message || "Valid playbook name and prompt instructions (min 10 chars) required.",
      });
    }

    const db = supabaseAdmin as any;
    if (parsed.data.isDefault) {
      await db
        .from("outreach_playbooks")
        .update({ is_default: false })
        .eq("user_id", ctx.workspaceOwnerId)
        .eq("is_default", true);
    }

    const { data, error } = await db
      .from("outreach_playbooks")
      .insert({
        user_id: ctx.workspaceOwnerId,
        name: parsed.data.name,
        description: parsed.data.description || null,
        prompt_instructions: parsed.data.promptInstructions,
        example_messages: parsed.data.exampleMessages || null,
        is_default: parsed.data.isDefault,
      })
      .select("*")
      .single();

    if (error) throw error;
    return res.status(201).json({ playbook: formatPlaybookRow(data) });
  } catch (err) {
    next(err);
  }
});

outreachRouter.patch("/playbooks/:id", requireAuth, playbookWriteLimiter, async (req, res, next) => {
  try {
    const ctx = await resolveWorkspaceContext(req.user!.id);
    const parsed = PlaybookPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        code: "invalid_playbook",
        message: parsed.error.issues[0]?.message || "Invalid playbook update.",
      });
    }

    const db = supabaseAdmin as any;
    if (parsed.data.isDefault === true) {
      await db
        .from("outreach_playbooks")
        .update({ is_default: false })
        .eq("user_id", ctx.workspaceOwnerId)
        .eq("is_default", true);
    }

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (parsed.data.name !== undefined) patch.name = parsed.data.name;
    if (parsed.data.description !== undefined) patch.description = parsed.data.description || null;
    if (parsed.data.promptInstructions !== undefined) patch.prompt_instructions = parsed.data.promptInstructions;
    if (parsed.data.exampleMessages !== undefined) patch.example_messages = parsed.data.exampleMessages || null;
    if (parsed.data.isDefault !== undefined) patch.is_default = parsed.data.isDefault;

    const { data, error } = await db
      .from("outreach_playbooks")
      .update(patch)
      .eq("id", req.params.id)
      .eq("user_id", ctx.workspaceOwnerId)
      .select("*")
      .single();

    if (error) throw error;
    return res.json({ playbook: formatPlaybookRow(data) });
  } catch (err) {
    next(err);
  }
});

outreachRouter.delete("/playbooks/:id", requireAuth, playbookWriteLimiter, async (req, res, next) => {
  try {
    const ctx = await resolveWorkspaceContext(req.user!.id);
    const { error } = await (supabaseAdmin as any)
      .from("outreach_playbooks")
      .delete()
      .eq("id", req.params.id)
      .eq("user_id", ctx.workspaceOwnerId);

    if (error) throw error;
    return res.json({ success: true });
  } catch (err) {
    next(err);
  }
});
