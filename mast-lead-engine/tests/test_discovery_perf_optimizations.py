"""
MAST Discovery Performance Optimization — Comprehensive Regression & Unit Tests.

Covers all 5 targeted optimizations:
  1. Pre-click Google Maps feed filtering (rating, reviews, category, closed; unknown stays unknown)
  2. Persistent warm browser per scout slot (reuse, isolation, recycle on areas/age/memory/crash, Phase 7.3)
  3. Bounded parallel non-blocking ingestion (concurrency=2, backpressure, zero lost batches, shutdown drain)
  4. Adaptive website enrichment early exit (unreachable short-circuit, homepage/primary early exit, crawl budget)
  5. Fast-fail Maps panels (single-place redirect, empty results, delayed render safety)
"""

from __future__ import annotations

import asyncio
import os
import sys
import time
from unittest.mock import AsyncMock, MagicMock

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

import scraper.maps_scraper as ms
from scraper.maps_scraper import (
    MapsScraper,
    PanelFastFailSkip,
    RawPlace,
    ScoutBrowserSession,
    _evaluate_card_pre_click_filter,
    _extract_card_signals,
    _resolve_results_panel,
)
from engine.contracts import WebsiteIntel
from workers.contact_worker import ContactWorker
from utils.perf import RunProfiler
from utils.runtime import ProxyManager, RunStats, ScraperConfig
from desktop_worker import DesktopWorker
from playwright.async_api import TimeoutError as PlaywrightTimeoutError


# ──────────────────────────────────────────────────────────────────────────────
# 1. Pre-click Google Maps feed filtering
# ──────────────────────────────────────────────────────────────────────────────


class _RichCardAnchor:
    def __init__(self, href: str, *, aria: str = "", dom_data: dict | None = None, inner_text: str = ""):
        self._href = href
        self._aria = aria
        self._dom_data = dom_data
        self._inner_text = inner_text

    async def get_attribute(self, name: str):
        if name == "href":
            return self._href
        if name == "aria-label":
            return self._aria
        return None

    async def evaluate(self, _script: str):
        if self._dom_data is not None:
            return self._dom_data
        return {
            "containerText": self._inner_text,
            "innerText": self._inner_text,
            "aria": self._aria,
            "href": self._href,
            "ratingAria": "",
            "metadataLines": [],
        }

    async def inner_text(self):
        return self._inner_text

    async def scroll_into_view_if_needed(self, timeout: int = 2000):
        pass


@pytest.mark.asyncio
async def test_opt1_extract_card_signals_compact_and_metadata_category():
    anchor = _RichCardAnchor(
        "https://maps.google.com/maps/place/SuperMart",
        aria="SuperMart",
        dom_data={
            "containerText": "SuperMart\n3.7(14)\nSupermarket · 123 Main St\nOpen 24 hours",
            "innerText": "SuperMart",
            "aria": "SuperMart",
            "href": "https://maps.google.com/maps/place/SuperMart",
            "ratingAria": "3.7 stars 14 Reviews",
            "metadataLines": ["Supermarket · 123 Main St", "Open 24 hours"],
        },
    )
    sig = await _extract_card_signals(anchor)
    assert sig["rating"] == 3.7
    assert sig["review_count"] == 14
    assert sig["review_count_observed"] == 14
    assert sig["category"] == "Supermarket"
    assert sig["closed"] is False


@pytest.mark.asyncio
async def test_opt1_unknown_and_zero_reviews_never_reject():
    # Missing rating, missing reviews, ambiguous category
    sig_missing = {
        "name": "Mystery Roasters",
        "rating": None,
        "review_count": 0,
        "review_count_observed": None,
        "category": "",
    }
    skip, reason, _ = _evaluate_card_pre_click_filter(sig_missing, niche="Coffee Shop")
    assert skip is False and reason is None

    # 0 reviews must be treated as unknown, never rejected
    anchor_zero = _RichCardAnchor(
        "https://maps.google.com/maps/place/BrandNewCafe",
        aria="Brand New Cafe · 4.6 stars · 0 reviews · Coffee shop",
    )
    sig_zero = await _extract_card_signals(anchor_zero)
    assert sig_zero["review_count"] == 0
    assert sig_zero["review_count_observed"] is None
    skip, reason, _ = _evaluate_card_pre_click_filter(sig_zero, niche="Coffee Shop")
    assert skip is False and reason is None

    # Ambiguous category must never reject
    sig_ambig = {
        "name": "Corner Spot",
        "rating": 4.5,
        "review_count": 85,
        "review_count_observed": 85,
        "category": "Local hangout",
    }
    skip, reason, _ = _evaluate_card_pre_click_filter(sig_ambig, niche="Coffee Shop")
    assert skip is False and reason is None


def test_opt1_filter_decisions_match_pr1_rules():
    # Valid coffee shop / cafe / bakery / roaster -> pass
    for name, cat in [
        ("Blue Bottle", "Coffee shop"),
        ("Tartine", "Bakery"),
        ("Stumptown", "Coffee roasters"),
        ("Cafe Luna", "Cafe"),
        ("Morning Brew", "Espresso bar"),
    ]:
        skip, _, _ = _evaluate_card_pre_click_filter(
            {"name": name, "rating": 4.4, "review_count_observed": 60, "category": cat},
            niche="Coffee Shop",
        )
        assert skip is False, f"{name} ({cat}) should pass"

    # Rating below 4.0 -> reject
    skip, reason, bucket = _evaluate_card_pre_click_filter(
        {"name": "Low Rated Cafe", "rating": 3.8, "review_count_observed": 120, "category": "Coffee shop"},
        niche="Coffee Shop",
    )
    assert skip is True and bucket == "rating" and "3.8" in (reason or "")

    # Reviews below 20 (positively observed) -> reject
    skip, reason, bucket = _evaluate_card_pre_click_filter(
        {"name": "Tiny Cafe", "rating": 4.7, "review_count_observed": 12, "category": "Coffee shop"},
        niche="Coffee Shop",
    )
    assert skip is True and bucket == "reviews" and "12" in (reason or "")

    # Clearly irrelevant categories -> reject
    for name, cat in [
        ("Mega Mart", "Supermarket"),
        ("Grand Plaza", "Shopping mall"),
        ("Old Oak", "Antique furniture store"),
        ("Night Owl", "Cocktail bar"),
        ("Prime Cuts", "Steakhouse"),
    ]:
        skip, _, bucket = _evaluate_card_pre_click_filter(
            {"name": name, "rating": 4.6, "review_count_observed": 200, "category": cat},
            niche="Coffee Shop",
        )
        assert skip is True and bucket == "category", f"{name} ({cat}) should be rejected"


# ──────────────────────────────────────────────────────────────────────────────
# 2. Persistent warm browser per scout slot
# ──────────────────────────────────────────────────────────────────────────────


class _FakePlaywrightBrowser:
    def __init__(self, idx: int) -> None:
        self.idx = idx
        self.connected = True
        self.closed = False

    def is_connected(self) -> bool:
        return self.connected and not self.closed

    async def close(self) -> None:
        self.closed = True
        self.connected = False


class _FakePlaywrightDriver:
    def __init__(self, created_browsers: list[_FakePlaywrightBrowser]) -> None:
        self._created = created_browsers
        self.stopped = False
        self.chromium = self

    async def start(self):
        return self

    async def launch(self, **_kwargs):
        b = _FakePlaywrightBrowser(len(self._created) + 1)
        self._created.append(b)
        return b

    async def stop(self) -> None:
        self.stopped = True


@pytest.mark.asyncio
async def test_opt2_warm_browser_reuses_and_recycles_cleanly():
    created: list[_FakePlaywrightBrowser] = []
    mem_val = {"mb": 220.0}

    session = ScoutBrowserSession(
        slot_id="test-slot-1",
        max_areas=3,
        max_age_s=600.0,
        max_memory_mb=500.0,
        playwright_factory=lambda: _FakePlaywrightDriver(created),
        memory_probe=lambda: mem_val["mb"],
    )

    try:
        # Area 1 -> cold launch
        b1 = await session.acquire_browser()
        assert session.launches == 1 and session.reuses == 0
        # Area 2 & 3 -> reused without launching new browser
        b2 = await session.acquire_browser()
        b3 = await session.acquire_browser()
        assert b1 is b2 is b3
        assert session.launches == 1 and session.reuses == 2

        # Area 4 -> hits max_areas=3 -> recycles cleanly
        b4 = await session.acquire_browser()
        assert b4 is not b1
        assert b1.closed is True
        assert session.launches == 2 and session.recycles == 1

        # Crash / disconnect -> immediate recycle
        b4.connected = False
        b5 = await session.acquire_browser()
        assert b5 is not b4
        assert session.launches == 3 and session.recycles == 2 and session.crashes >= 1

        # Memory threshold exceeded -> recycle
        mem_val["mb"] = 580.0
        b6 = await session.acquire_browser()
        assert b6 is not b5
        assert b5.closed is True
        assert session.launches == 4 and session.recycles == 3
    finally:
        await session._teardown_browser()
        session._closed = True


@pytest.mark.asyncio
async def test_opt2_maps_scraper_external_browser_preserves_phase73_and_does_not_close_shared():
    shared = _FakePlaywrightBrowser(1)
    scraper = MapsScraper(ScraperConfig(headless=True), external_browser=shared)

    async with scraper as active:
        assert active.browser is shared
        assert active.is_launched is True
        assert active.is_owned is True

    # Exiting MapsScraper MUST detach without closing the externally owned warm browser
    assert shared.closed is False
    assert scraper.is_closed is True
    assert scraper.is_owned is False

    # Phase 7.3 single-use invariant still enforced on the same MapsScraper instance
    with pytest.raises(RuntimeError, match="reuse is strictly prohibited"):
        await scraper.__aenter__()


# ──────────────────────────────────────────────────────────────────────────────
# 3. Bounded parallel non-blocking ingestion
# ──────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_opt3_parallel_ingest_respects_concurrency_and_loses_zero_batches():
    active = 0
    max_active = 0
    seen_batch_ids: list[str] = []
    seen_names: list[str] = []

    async def fake_ingest_batch(task_id, lease_token, batch_id, candidates):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        seen_batch_ids.append(batch_id)
        seen_names.extend(c["name"] for c in candidates)
        await asyncio.sleep(0.08)
        active -= 1
        return {"accepted": len(candidates), "rejected": 0, "duplicates": 0}

    client = MagicMock()
    client.worker_id = "test-worker"
    client.max_scouts = 1
    client.heartbeat = AsyncMock(return_value=True)
    client.ingest_batch = AsyncMock(side_effect=fake_ingest_batch)
    client.complete_task = AsyncMock(return_value=True)

    async def fast_runner(**_kwargs):
        for i in range(16):
            yield {
                "name": f"Cafe {i + 1}",
                "address": f"{i + 1} Main St",
                "phone": f"+1212555{1000 + i}",
                "website": f"https://cafe{i + 1}.example.com",
                "maps_link": f"https://maps.google.com/maps/place/Cafe+{i + 1}",
            }

    worker = DesktopWorker(
        client=client,
        batch_size=5,
        heartbeat_interval_s=60.0,
        concurrency=1,
        engine_runner=fast_runner,
        ingest_concurrency=2,
        warm_browser=False,
    )

    ok = await worker.execute_task(
        {
            "id": "task-par-1",
            "planId": "plan-par-1",
            "leaseToken": "lease-par-1",
            "niche": "Coffee Shop",
            "city": "New York",
            "countryCode": "US",
            "candidateBudget": 16,
            "channels": ["email", "phone", "website", "instagram"],
        }
    )

    assert ok is True
    assert max_active == 2, f"expected bounded concurrency of 2, observed max_active={max_active}"
    assert len(seen_names) == 16, "all 16 candidates must be ingested without loss"
    assert len(set(seen_batch_ids)) == len(seen_batch_ids), "batch IDs must be unique"
    assert worker.last_task_ingest_stats["max_in_flight"] == 2
    assert worker.last_task_ingest_stats["batches_sent"] == 4  # 1 (TTFL) + 5 + 5 + 5
    client.complete_task.assert_awaited_once()
    call_kwargs = client.complete_task.call_args.kwargs
    assert call_kwargs["accepted"] == 16
    assert call_kwargs["discovered"] == 16


# ──────────────────────────────────────────────────────────────────────────────
# 4. Adaptive website enrichment early exit
# ──────────────────────────────────────────────────────────────────────────────


def test_opt4_unreachable_host_short_circuits_without_extra_fetches():
    worker = ContactWorker(required_channels=("email", "phone", "instagram", "website"))
    fetch_calls = []
    worker._fetch = lambda url, **_k: (fetch_calls.append(url) or ("", url, 0.0))  # type: ignore[method-assign]

    intel = WebsiteIntel(
        pipeline_id="p-unreach",
        final_url="https://dead-coffee-shop.example.com/",
        website_reachable=False,
        http_status=None,
        homepage_html=None,
    )
    res = worker.process(intel)
    assert fetch_calls == [], "unreachable host (no HTTP status, no HTML) must not re-fetch"
    assert res.pages_fetched == 0
    assert res.homepage_fetch_failed is True
    assert res.early_exit_reason == "unreachable_host_short_circuit"


def test_opt4_http_403_not_short_circuited():
    worker = ContactWorker(required_channels=("email",))
    fetch_calls = []

    def _fake_fetch(url, **_k):
        fetch_calls.append(url)
        return ("<html><body><a href='mailto:hello@okcafe.com'>Email</a></body></html>", url, 0.05)

    worker._fetch = _fake_fetch  # type: ignore[method-assign]

    intel = WebsiteIntel(
        pipeline_id="p-403",
        final_url="https://okcafe.com/blocked-subpath",
        website_reachable=False,
        http_status=403,
        homepage_html=None,
    )
    res = worker.process(intel)
    assert len(fetch_calls) >= 1, "HTTP 403 must preserve fallback recovery"
    assert res.emails == ("hello@okcafe.com",)


def test_opt4_satisfied_from_homepage_exits_with_zero_network_fetches():
    worker = ContactWorker(required_channels=("email", "phone", "instagram", "website"))
    fetch_calls = []
    worker._fetch = lambda url, **_k: (fetch_calls.append(url) or ("", url, 0.0))  # type: ignore[method-assign]

    html = (
        "<html><body>"
        "<a href='mailto:hi@roast.com'>Email</a>"
        "<a href='https://instagram.com/roastcoffee'>IG</a>"
        "<a href='/contact'>Contact</a>"
        "</body></html>"
    )
    intel = WebsiteIntel(
        pipeline_id="p-home",
        final_url="https://roast.com/",
        contact_page="https://roast.com/contact",
        website_reachable=True,
        http_status=200,
        homepage_html=html,
        known_channels=("phone",),
    )
    res = worker.process(intel)
    assert fetch_calls == [], "homepage already satisfied all required channels -> 0 extra fetches"
    assert res.pages_fetched == 0
    assert res.early_exit_reason == "satisfied_from_homepage"
    assert res.emails == ("hi@roast.com",)
    assert res.instagram_url == "https://www.instagram.com/roastcoffee/"


def test_opt4_crawl_budget_bounds_slow_fallbacks_preserving_homepage_data():
    worker = ContactWorker(required_channels=("email", "instagram"), crawl_budget_s=2.0)
    fetch_calls = []

    def _slow_fetch(url, **_k):
        fetch_calls.append(url)
        time.sleep(1.9)
        return ("<html><body>No contacts here</body></html>", url, 1.9)

    worker._fetch = _slow_fetch  # type: ignore[method-assign]

    intel = WebsiteIntel(
        pipeline_id="p-budget",
        final_url="https://slowcafe.com/",
        contact_page="https://slowcafe.com/contact",
        website_reachable=True,
        http_status=200,
        homepage_html="<html><body><a href='mailto:owner@slowcafe.com'>Mail</a><a href='/about'>About</a></body></html>",
    )
    res = worker.process(intel)
    # Budget exhausted after 1 slow page; secondary /about & standard paths skipped,
    # while homepage email is preserved!
    assert len(fetch_calls) == 1
    assert res.emails == ("owner@slowcafe.com",)
    assert res.early_exit_reason == "crawl_budget_exhausted"


# ──────────────────────────────────────────────────────────────────────────────
# 5. Fast-fail Maps panels
# ──────────────────────────────────────────────────────────────────────────────


class _FastFailFakePage:
    def __init__(self, *, url: str, probe_sequence: list[dict], feed_on_poll: int | None = None):
        self.url = url
        self._probes = probe_sequence
        self._probe_idx = 0
        self._wait_calls = 0
        self._feed_on_poll = feed_on_poll

    async def wait_for_selector(self, selector: str, timeout: int = 350):
        self._wait_calls += 1
        if self._feed_on_poll is not None and self._wait_calls >= self._feed_on_poll and "feed" in selector:
            return object()
        await asyncio.sleep(min(0.18, timeout / 1000.0))
        raise PlaywrightTimeoutError("timeout")

    async def query_selector(self, selector: str):
        if self._feed_on_poll is not None and self._wait_calls >= self._feed_on_poll and selector == "div[role='feed']":
            panel = MagicMock()
            panel.query_selector_all = AsyncMock(return_value=[object(), object()])
            return panel
        return None

    async def evaluate(self, _script: str):
        idx = min(self._probe_idx, len(self._probes) - 1)
        self._probe_idx += 1
        return self._probes[idx]


@pytest.mark.asyncio
async def test_opt5_single_place_redirect_fast_fails_quickly():
    page = _FastFailFakePage(
        url="https://www.google.com/maps/place/Solo+Cafe/@40.7,-73.9,17z/data=!4m6!3m5!1s0x1:0x2",
        probe_sequence=[
            {"hasFeed": False, "placeAnchors": 0, "h1Text": "Solo Cafe", "mainText": "Solo Cafe", "hasProgress": False, "href": ""},
            {"hasFeed": False, "placeAnchors": 0, "h1Text": "Solo Cafe", "mainText": "Solo Cafe", "hasProgress": False, "href": ""},
        ],
    )
    t0 = time.monotonic()
    with pytest.raises(PanelFastFailSkip) as exc_info:
        await _resolve_results_panel(page, config=ScraperConfig(headless=True))
    elapsed = time.monotonic() - t0
    assert exc_info.value.kind == "single_place_redirect"
    assert elapsed < 2.0, f"expected fast-fail well under 8s, took {elapsed:.2f}s"


@pytest.mark.asyncio
async def test_opt5_empty_results_fast_fails_after_confirmation():
    page = _FastFailFakePage(
        url="https://www.google.com/maps/search/Coffee+Shop+in+Nowhere",
        probe_sequence=[
            {"hasFeed": False, "placeAnchors": 0, "h1Text": "", "mainText": "Google Maps can't find Coffee Shop in Nowhere", "hasProgress": False, "href": ""},
        ],
    )
    t0 = time.monotonic()
    with pytest.raises(PanelFastFailSkip) as exc_info:
        await _resolve_results_panel(page, config=ScraperConfig(headless=True))
    elapsed = time.monotonic() - t0
    assert exc_info.value.kind == "empty_results"
    assert elapsed < 2.5, f"expected empty-results fast-fail well under 8s, took {elapsed:.2f}s"


@pytest.mark.asyncio
async def test_opt5_delayed_rendering_is_not_misclassified_as_fast_fail():
    # First 2 polls show loading progressbar; poll 3 renders the real feed!
    page = _FastFailFakePage(
        url="https://www.google.com/maps/search/Coffee+Shop+in+SoHo",
        probe_sequence=[
            {"hasFeed": False, "placeAnchors": 0, "h1Text": "", "mainText": "Google Maps can't find", "hasProgress": True, "href": ""},
            {"hasFeed": False, "placeAnchors": 0, "h1Text": "", "mainText": "", "hasProgress": True, "href": ""},
            {"hasFeed": True, "placeAnchors": 2, "h1Text": "", "mainText": "", "hasProgress": False, "href": ""},
        ],
        feed_on_poll=3,
    )
    sel, panel = await _resolve_results_panel(page, config=ScraperConfig(headless=True))
    assert sel == "div[role='feed']"
    assert panel is not None
