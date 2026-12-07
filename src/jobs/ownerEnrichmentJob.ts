/**
 * On-demand Business Owner Enrichment Job (pg-boss queue: `owner.enrich`).
 *
 * Checks the shared `public.businesses` 30-day cache first (unless
 * `forceRefresh` is requested), invokes Python `service.py enrich_owner` via
 * `pythonBridge.ts` on cache miss, and persists the nested `owner_profile`
 * directly onto both `public.leads` and `public.businesses`.
 */

import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { runEngineEnrichOwner, type OwnerProfile } from "../scraperBridge/pythonBridge.js";
import type { Json } from "../types/database.types.js";

export const OWNER_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const OWNER_NOT_FOUND_TTL_MS = 24 * 60 * 60 * 1000;

export type OwnerEnrichmentPayload = {
  userId: string;
  leadId: number;
  businessId?: string | null;
  forceRefresh?: boolean;
};

export type OwnerEnrichmentOutcome = {
  status: "cache_hit" | "enriched" | "not_found";
  ownerProfile: OwnerProfile | null;
};

export function isOwnerCacheFresh(
  enrichedAt: string | null | undefined,
  nowMs: number = Date.now(),
  profile?: { status?: string | null } | null,
): boolean {
  if (!enrichedAt) return false;
  const ts = Date.parse(enrichedAt);
  if (!Number.isFinite(ts)) return false;
  const ttl = profile?.status === "not_found" ? OWNER_NOT_FOUND_TTL_MS : OWNER_CACHE_TTL_MS;
  return nowMs - ts < ttl;
}

export function extractOwnerReplyNames(signals: unknown): string[] {
  if (!signals || typeof signals !== "object") return [];
  const s = signals as Record<string, unknown>;
  const raw = s.owner_reply_names ?? s.ownerReplyNames;
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

export async function syncOwnerToLead(
  userId: string,
  leadId: number,
  ownerProfile: OwnerProfile,
  enrichedAt: string,
): Promise<void> {
  const { error } = await supabaseAdmin
    .from("leads")
    .update({
      owner_profile: ownerProfile as unknown as Json,
      owner_enriched_at: enrichedAt,
    })
    .eq("id", leadId)
    .eq("user_id", userId);

  if (error) {
    throw new Error(`Failed to persist owner_profile on lead ${leadId}: ${error.message}`);
  }
}

export async function handleOwnerEnrichmentJob(
  payload: OwnerEnrichmentPayload,
): Promise<OwnerEnrichmentOutcome> {
  const { userId, leadId, forceRefresh = false } = payload;

  const { data: lead, error: leadErr } = await supabaseAdmin
    .from("leads")
    .select("id, business_id, business_name, website, location, instagram_handle, ig_bio, phone, email")
    .eq("id", leadId)
    .eq("user_id", userId)
    .maybeSingle();

  if (leadErr) {
    throw new Error(`Failed to load lead ${leadId}: ${leadErr.message}`);
  }
  if (!lead) {
    console.warn(`[owner-enrich] lead ${leadId} not found for user ${userId}; skipping`);
    return { status: "not_found", ownerProfile: null };
  }

  const businessId = payload.businessId ?? (lead.business_id as string | null) ?? null;
  let business: Record<string, any> | null = null;

  if (businessId) {
    const { data: biz } = await supabaseAdmin
      .from("businesses")
      .select("id, name, website, address, region, instagram, phone, email, signals, owner_profile, owner_enriched_at")
      .eq("id", businessId)
      .maybeSingle();
    business = biz ?? null;
  }

  // Fast shared-pool cache hit if fresh (< 30 days) and not explicitly refreshed
  if (
    !forceRefresh &&
    business?.owner_profile &&
    isOwnerCacheFresh(
      business.owner_enriched_at as string | null | undefined,
      Date.now(),
      business.owner_profile as { status?: string | null } | null,
    )
  ) {
    const cachedProfile = business.owner_profile as unknown as OwnerProfile;
    const cachedAt = (business.owner_enriched_at as string) || cachedProfile.enrichedAt || new Date().toISOString();
    await syncOwnerToLead(userId, leadId, cachedProfile, cachedAt);
    return { status: "cache_hit", ownerProfile: cachedProfile };
  }

  const location =
    (lead.location as string | null) ??
    (business?.address as string | null) ??
    (business?.region as string | null) ??
    null;

  const ownerProfile = await runEngineEnrichOwner({
    business_name: (lead.business_name as string) || (business?.name as string) || "",
    website: (lead.website as string | null) ?? (business?.website as string | null) ?? null,
    location,
    instagram: (lead.instagram_handle as string | null) ?? (business?.instagram as string | null) ?? null,
    ig_bio: (lead.ig_bio as string | null) ?? null,
    phone: (lead.phone as string | null) ?? (business?.phone as string | null) ?? null,
    email: (lead.email as string | null) ?? (business?.email as string | null) ?? null,
    owner_reply_names: extractOwnerReplyNames(business?.signals),
  });

  const enrichedAt = ownerProfile.enrichedAt || new Date().toISOString();

  await syncOwnerToLead(userId, leadId, ownerProfile, enrichedAt);

  if (businessId) {
    const { error: bizErr } = await supabaseAdmin
      .from("businesses")
      .update({
        owner_profile: ownerProfile as unknown as Json,
        owner_enriched_at: enrichedAt,
      })
      .eq("id", businessId);
    if (bizErr) {
      console.warn(`[owner-enrich] failed to update businesses cache ${businessId}:`, bizErr.message);
    }
  }

  return { status: "enriched", ownerProfile };
}
