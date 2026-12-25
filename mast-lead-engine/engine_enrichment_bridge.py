"""
Engine 2.0 Enrichment Bridge — Runtime Compatibility Layer
=============================================================

Why this file exists
---------------------
Production's per-business enrichment (Node: businessProcessingJob.ts,
functions enrichBusiness()/scoreBusiness(), triggered by pg-boss jobs
"business.enrich" / "business.score") currently runs through
verify_business() in service.py, which explicitly reuses the V1
SiteCrawler / IGIntelligence Playwright-based extractors ("exactly as
EnrichmentPipeline does internally" — see that function's own
docstring). Engine 2.0's WebsiteWorker / InstagramWorker / ContactWorker
/ MergeWorker are the canonical replacements for that extraction logic
(per the Milestone 2 integration decision: preserve the existing
pg-boss job architecture, replace only the business logic those jobs
execute).

This module is that replacement's composition point: it wires the
Engine 2.0 workers together for ONE already-known business (no
discovery, no queue, no session — those don't apply here, matching
verify_business()'s own scope) and hands back a flat dict shaped to
match the columns businessProcessingJob.ts already writes into the
`businesses` table, per the Milestone 2 storage decision ("adapt
Engine 2.0 persistence to current production database rather than
introducing parallel storage model" — there is no new table here,
just a translation of already-existing Engine 2.0 contract objects
into the field names the current `businesses` UPDATE already uses).

Explicitly NOT in scope for this bridge
-----------------------------------------
QualificationWorker and ScoringWorker are not wired in here.
engine/contracts.py's QualificationResult/OpportunityScore are a
single profession-agnostic result per business; production's actual
scoring model (business_opportunity_scores, one row per
business x profession, see migrations/003_pool_lookup.sql and
src/scoring/storeOpportunityScores.ts's own docstring on the Global
Lead Pool design) has no equivalent in either engine/contracts.py or
the standalone opportunity_scoring/ package. Wiring qualification/
scoring in before that mismatch is resolved would either invent a
profession dimension Engine 2.0 doesn't have, or silently change the
per-profession scoring formula the product already charges against.
That decision is tracked separately, not made implicitly by this file.

Known, flagged capability gaps versus the V1 SiteCrawler this replaces
--------------------------------------------------------------------------
WebsiteWorker/ContactWorker are deliberately lightweight urllib
inspectors (single HTTP fetch, no rendering — see their own module
docstrings for why that is the intended architecture), not the
Playwright-driven crawler V1 used. The following `businesses` columns
have NO Engine 2.0 source yet. This bridge leaves them out of its
result entirely (not zeroed, not guessed at) so the caller's existing
"only update a column when a new value exists" pattern
(`field: value || undefined`) leaves whatever was last stored
untouched, exactly as it already does for any field verify_business()
itself didn't return:
  - seo (has_title / has_meta_description structured probe)
  - blog (has_blog / last_post_days)
  - signals.tech_stack (WebsiteIntel.detected_platform is a single
    signature match, narrower than V1's tech-stack fingerprinting)
  - a business's own instagram/facebook link discovered ON its
    website — no contract field exists for this; ContactIntel only
    carries a linkedin_url among social links, and InstagramIntel
    describes a profile you already know the URL of, not one
    discovered from a page
  - Instagram Reels/engagement-style figures V1 may have approximated
    (InstagramIntel deliberately excludes any derived/estimated
    metric — see InstagramIntel's own Phase 5.5 docstring)
This mirrors this repository's own established convention for
declaring such gaps (see storage_backends/supabase_backend.py, "A
flagged gap this backend does not work around") rather than silently
degrading or fabricating data.
"""

from __future__ import annotations

import dataclasses
import uuid

from utils.runtime import get_logger

log = get_logger("engine_enrichment_bridge")
from typing import Any, Optional

from engine.contracts import BusinessCandidate
from utils.parsing import (
    clean_ig_url,
    is_real_ig_handle,
    is_valid_email,
    is_valid_phone,
    is_weak_site,
    resolve_region,
    score_ig_handle_affinity,
)
from workers.contact_worker import ContactWorker
from workers.instagram_worker import InstagramWorker
from workers.merge_worker import MergeInput, MergeWorker
from workers.scoring_worker import ScoringWorker, _is_cannabis, _is_chain
from workers.website_worker import WebsiteWorker


def _candidate_from_payload(payload: dict) -> BusinessCandidate:
    coords = None
    if payload.get("latitude") is not None and payload.get("longitude") is not None:
        try:
            coords = (float(payload["latitude"]), float(payload["longitude"]))
        except (ValueError, TypeError):
            coords = None

    raw_reviews = payload.get("review_count")
    if raw_reviews is None:
        raw_reviews = payload.get("reviews")
    if raw_reviews is None:
        raw_reviews = payload.get("reviews_count")

    raw_rating = payload.get("rating")
    if raw_rating is None:
        raw_rating = payload.get("reviews_rating")

    return BusinessCandidate(
        pipeline_id=str(
            payload.get("pipeline_id")
            or payload.get("id")
            or payload.get("business_id")
            or uuid.uuid4()
        ),
        session_id=str(payload.get("session_id") or uuid.uuid4()),
        provider="business_processing_bridge",
        name=payload.get("name") or "",
        category=payload.get("category"),
        address=payload.get("address"),
        city=payload.get("city"),
        country=payload.get("country") or payload.get("country_code") or payload.get("region"),
        phone=payload.get("phone"),
        website=payload.get("website"),
        rating=raw_rating,
        review_count=raw_reviews,
        coordinates=coords,
        maps_url=payload.get("maps_url") or payload.get("maps_link"),
        instagram_url=(
            payload.get("instagram")
            or payload.get("instagram_url")
            or payload.get("existing_instagram")
        ),
        provider_email=payload.get("email") or payload.get("provider_email"),
        has_photos=payload.get("has_photos"),
        is_google_verified=payload.get("is_google_verified"),
        facebook_url=payload.get("facebook") or payload.get("facebook_url"),
        linkedin_url=payload.get("linkedin") or payload.get("linkedin_url"),
        is_disqualified=payload.get("is_disqualified"),
        seo=payload.get("seo") if isinstance(payload.get("seo"), dict) else None,
        blog=payload.get("blog") if isinstance(payload.get("blog"), dict) else None,
        signals=payload.get("signals") if isinstance(payload.get("signals"), dict) else None,
    )


def enrich_business_with_engine_v2(payload: dict) -> dict[str, Any]:
    """
    Runs WebsiteWorker, ContactWorker, InstagramWorker, MergeWorker,
    and ScoringWorker sequentially for one business payload and returns
    a flat dict shaped for `businesses` table UPDATE and
    `business_opportunity_scores` upserts.
    """
    candidate = _candidate_from_payload(payload)

    website_intel = None
    contact_intel = None
    if candidate.website:
        website_intel = WebsiteWorker().process(candidate)
        website_intel_for_contact = website_intel
        if website_intel is not None:
            known: list[str] = []
            raw_known = payload.get("known_channels")
            if isinstance(raw_known, dict):
                for ch, present in raw_known.items():
                    if present and isinstance(ch, str) and ch and ch not in known:
                        known.append(ch)
            elif isinstance(raw_known, (list, tuple, set, frozenset)):
                for ch in raw_known:
                    if isinstance(ch, str) and ch and ch not in known:
                        known.append(ch)
            if candidate.phone and is_valid_phone(candidate.phone) and "phone" not in known:
                known.append("phone")
            if (
                candidate.instagram_url
                and "instagram" not in known
                and (
                    (not candidate.name and not candidate.website)
                    or score_ig_handle_affinity(candidate.instagram_url, candidate.name, candidate.website) > 0
                )
            ):
                known.append("instagram")
            if (
                candidate.provider_email
                and is_valid_email(candidate.provider_email)
                and "email" not in known
            ):
                known.append("email")
            region = resolve_region(candidate.country)
            if known or region is not None or candidate.name:
                try:
                    website_intel_for_contact = dataclasses.replace(
                        website_intel,
                        known_channels=tuple(known) or None,
                        region_hint=region,
                        business_name=candidate.name or None,
                    )
                except Exception:
                    website_intel_for_contact = website_intel

        req_channels = payload.get("required_channels")
        contact_worker = (
            ContactWorker(required_channels=req_channels)
            if req_channels is not None
            else ContactWorker()
        )
        contact_intel = contact_worker.process(website_intel_for_contact)

    instagram_intel = None
    has_explicit_ig_request = bool(payload.get("instagram") or payload.get("instagram_url"))
    if candidate.instagram_url and has_explicit_ig_request and not payload.get("skip_instagram_worker"):
        instagram_intel = InstagramWorker().process(candidate)

    enriched = MergeWorker().process(
        MergeInput(
            business=candidate,
            website_intel=website_intel,
            instagram_intel=instagram_intel,
            contact_intel=contact_intel,
        )
    )

    defer_scoring = bool(payload.get("defer_scoring"))
    score_obj = None if defer_scoring else ScoringWorker().process(enriched)
    res = _enriched_to_dict(enriched, score_obj)

    pid = payload.get("pipeline_id") or payload.get("id") or "unknown"
    w = enriched.website_intel
    c = enriched.contact_intel
    log.info(
        f"[candidate-audit][{pid}] stage=python_enrich_complete "
        f"website_reachable={w.website_reachable if w else None} "
        f"http_status={w.http_status if w else None} "
        f"email_count={len(c.emails) if (c and c.emails) else 0} "
        f"phone_count={len(c.phones) if (c and c.phones) else 0} "
        f"instagram_found={bool(_website_instagram_url(c))} "
        f"pages_fetched={getattr(c, 'pages_fetched', 0) if c else 0} "
        f"early_exit_reason={getattr(c, 'early_exit_reason', None) if c else None} "
        f"rendering_fallback_triggered={bool(getattr(c, 'rendering_fallback_triggered', False)) if c else False} "
        f"rendering_fallback_yield={bool(getattr(c, 'rendering_fallback_yield', False)) if c else False} "
        f"homepage_fetch_failed={bool(c.homepage_fetch_failed if c else False)} "
        f"contact_page_fetch_failed={bool(c.contact_page_fetch_failed if c else False)}"
    )

    return res


enrich_business = enrich_business_with_engine_v2


def _website_instagram_url(contact_intel) -> Optional[str]:
    """
    Canonical Instagram profile URL ContactWorker found on the business's own
    website/contact pages, or None.

    ContactWorker already canonicalizes and rejects reserved paths via
    utils.parsing; this re-applies the same helpers (never a new regex) so
    only a real profile URL ever crosses the Python -> Node boundary.
    """
    raw = getattr(contact_intel, "instagram_url", None) if contact_intel else None
    if not raw:
        return None
    url = clean_ig_url(raw)
    return url if is_real_ig_handle(url) else None


def _enriched_to_dict(enriched, score_obj=None) -> dict[str, Any]:
    w = enriched.website_intel
    c = enriched.contact_intel
    i = enriched.instagram_intel
    b = enriched.business

    website_url = b.website if b else None
    website_is_weak = (
        w.website_is_weak
        if (w and getattr(w, "website_is_weak", None) is not None)
        else (is_weak_site(website_url) if website_url else None)
    )
    seo = w.seo if (w and getattr(w, "seo", None) is not None) else None
    blog = w.blog if (w and getattr(w, "blog", None) is not None) else None
    if w and isinstance(getattr(w, "tech_stack", None), dict):
        tech_stack = dict(w.tech_stack)
        if w.detected_platform and not tech_stack.get("cms"):
            tech_stack["cms"] = w.detected_platform
        if w.detected_platform:
            tech_stack["detected_platform"] = w.detected_platform
    elif w and w.detected_platform:
        tech_stack = {"cms": w.detected_platform, "detected_platform": w.detected_platform}
    else:
        tech_stack = None
    growth_signals = (
        dict(w.growth_signals)
        if (w and isinstance(getattr(w, "growth_signals", None), dict))
        else None
    )

    result: dict[str, Any] = {
        "website_reachable": w.website_reachable if w else None,
        "website_is_weak": website_is_weak,
        "ssl_valid": (w.https if w else None),
        "load_time_ms": (
            round(w.response_time * 1000)
            if w and w.response_time is not None
            else None
        ),
        "final_url": (w.final_url if w else None),
        "http_status": (w.http_status if w else None),
        "title": (w.title if w else None),
        "meta_description": (w.description if w else None),
        "detected_platform": (w.detected_platform if w else None),
        "contact_page": (w.contact_page if w else None),
        "homepage_html": (
            w.homepage_html[:200_000]
            if (w and isinstance(getattr(w, "homepage_html", None), str) and w.homepage_html and w.website_reachable)
            else None
        ),
        "seo": seo,
        "blog": blog,
        "tech_stack": tech_stack,
        "growth_signals": growth_signals,
        "email": (c.emails[0] if c and c.emails else None),
        "emails": (list(c.emails) if c and c.emails else []),
        "phone": (c.phones[0] if c and c.phones else None),
        "phones": (list(c.phones) if c and c.phones else []),
        "email_source": (getattr(c, "email_source", None) if c else None),
        "phone_source": (getattr(c, "phone_source", None) if c else None),
        "email_provenance": (dict(c.email_provenance) if c and getattr(c, "email_provenance", None) else None),
        "phone_provenance": (dict(c.phone_provenance) if c and getattr(c, "phone_provenance", None) else None),
        "website_addresses": (list(c.website_addresses) if c and getattr(c, "website_addresses", None) else []),
        "email_context_roles": (dict(c.email_context_roles) if c and getattr(c, "email_context_roles", None) else {}),
        "instagram_candidates": (list(c.instagram_candidates) if c and getattr(c, "instagram_candidates", None) else []),
        "contact_form_url": (c.contact_form_url if c else None),
        "whatsapp_link": (c.whatsapp_link if c else None),
        "messenger_link": (c.messenger_link if c else None),
        "telegram_link": (c.telegram_link if c else None),
        "linkedin": (c.linkedin_url if c else None),
        # Instagram link found ON the business's own website (ContactWorker).
        # Distinct from the instagram_* profile facts below, which describe a
        # profile whose URL was already known. Node persists this to
        # businesses.instagram (businessProcessingJob.ts::enrichBusiness).
        "instagram": _website_instagram_url(c),
        "instagram_reachable": (i.profile_reachable if i else None),
        "instagram_username": (i.username if i else None),
        "instagram_followers": (i.followers if i else None),
        "instagram_following": (i.following if i else None),
        "instagram_posts": (i.posts if i else None),
        "instagram_verified": (i.verified if i else None),
        "instagram_account_type": (i.account_type if i else None),
        "instagram_bio": (i.bio if i else None),
        "instagram_external_website": (i.external_website if i else None),
        "instagram_last_post_date": (i.last_post_date if i else None),
        # Phase 4 Candidate Observability & Diagnostics
        "homepage_fetch_failed": bool(c.homepage_fetch_failed if c else False),
        "contact_page_fetch_failed": bool(c.contact_page_fetch_failed if c else False),
        "early_exit_reason": getattr(c, "early_exit_reason", None) if c else None,
        "secondary_page_fetch_failed": bool(c.secondary_page_fetch_failed if c else False),
        "secondary_fallback_fetch_failed": bool(c.secondary_fallback_fetch_failed if c else False),
        "mailto_extracted": bool(c.mailto_extracted if c else False),
        "tel_extracted": bool(c.tel_extracted if c else False),
        "instagram_source": (c.instagram_source if c else None),
        "instagram_invalid_candidate_seen": bool(c.instagram_invalid_candidate_seen if c else False),
        "contact_page_hint": (w.contact_page_hint if w else None),
        "fetch_duration": (c.fetch_duration if c else None),
        "email_count": len(c.emails) if (c and c.emails) else 0,
        "phone_count": len(c.phones) if (c and c.phones) else 0,
        "instagram_found": bool(_website_instagram_url(c)),
        # Phase 6 Candidate Observability
        "pages_discovered": getattr(c, "pages_discovered", 0) if c else 0,
        "pages_fetched": getattr(c, "pages_fetched", 0) if c else 0,
        "static_extraction_attempted": bool(getattr(c, "static_extraction_attempted", False)) if c else False,
        "static_extraction_yield": bool(getattr(c, "static_extraction_yield", False)) if c else False,
        "rendering_fallback_triggered": bool(getattr(c, "rendering_fallback_triggered", False)) if c else False,
        "rendering_fallback_yield": bool(getattr(c, "rendering_fallback_yield", False)) if c else False,
        "rendering_fallback_error": getattr(c, "rendering_fallback_error", None) if c else None,
    }

    if score_obj is not None:
        b_name = b.name if b else None
        b_cat = b.category if b else None
        result["business_id"] = score_obj.pipeline_id
        result["is_disqualified"] = bool(
            _is_cannabis(b_name, b_cat)
            or _is_chain(b_name)
            or (b and getattr(b, "is_disqualified", False))
        )
        result["opportunity_score"] = score_obj.opportunity_score
        result["health_score"] = score_obj.business_health_score
        result["score_tier"] = score_obj.tier
        result["score_breakdown"] = score_obj.score_breakdown
        result["universal_breakdown"] = score_obj.score_breakdown
        result["profession_scores"] = {
            s.profession_slug: {
                "score": s.score,
                "breakdown": s.breakdown.to_dict(),
                "summary": s.summary,
                "reasons": list(s.reasons),
            }
            for s in score_obj.profession_scores
        }

    return result
