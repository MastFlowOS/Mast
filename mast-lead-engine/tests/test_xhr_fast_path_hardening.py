"""
Deterministic regression test suite for MAST v1.0.70 — XHR Fast Path Reliability Hardening.

Covers all 16 required hardening scenarios without launching real browsers or making
network calls:
  1. Website index shifted (neighbor slot + distant slot) -> schema anomaly -> click fallback
  2. Phone index shifted -> schema anomaly -> click fallback
  3. Legitimate businesses without websites -> not misflagged, properly pruned/yielded
  4. Legitimate businesses without phones -> not misflagged, yielded cleanly for enrichment
  5. Mixed batches (complete, no-website, incomplete/missing reviews, 1 outlier in healthy batch)
  6. XHR arrives before DOM -> 0ms wait, 0 clicks
  7. DOM arrives before XHR -> event-driven readiness wait catches Card #1, never repeats on round 2
  8. XHR never arrives -> bounded readiness wait -> click fallback recovers all
  9. Cancellation (should_stop) during readiness wait -> immediate interrupt
 10. Retry after goto timeout / crash -> clean XHR state reset & recovery
 11. PANEL_NOT_FOUND with valid XHR payload -> rescues with canonical Maps links (refuses unhealthy XHR)
 12. PANEL_NOT_FOUND with CAPTCHA / interstitial -> refuses rescue, raises typed DiscoveryFailure
 13. Deduplication during XHR rescue (ChIJ, hex_id, duplicate payload entries)
 14. Google Sites URL classification (sites.google.com allowed; Maps/Google/social rejected)
 15. Explicit zero reviews pruned at 0ms vs missing/unknown reviews falling back to click
 16. Unified prune counters & progress events with zero double-counting
"""
from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path
from typing import Any

import pytest

ENGINE_DIR = Path(__file__).resolve().parents[1]
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import scraper.maps_scraper as ms
from scraper.maps_scraper import (
    DiscoveryFailure,
    DiscoveryFailureReason,
    MapsScraper,
    NullProfiler,
    RawPlace,
    ScraperConfig,
    _evaluate_xhr_batch_schema_health,
    _is_non_website_social_url,
    _parse_tbm_map_places,
)


# ──────────────────────────────────────────────────────────────────────────────
# Deterministic mock helpers
# ──────────────────────────────────────────────────────────────────────────────


class _CountingProfiler(NullProfiler):
    def __init__(self) -> None:
        self.counters: dict[str, int] = {}
        self.stage_durations: dict[str, list[float]] = {}

    def incr(self, key: str, by: int = 1, **kwargs: Any) -> None:
        self.counters[key] = self.counters.get(key, 0) + by

    def record_stage_duration(self, key: str, ms_val: float, **kwargs: Any) -> None:
        self.stage_durations.setdefault(key, []).append(ms_val)


def make_pl_node(
    name: str,
    hex_id: str,
    chij_id: str,
    *,
    category: str = "Coffee shop",
    address: str = "100 Main St, Austin, TX 78701, United States",
    rating: float | None = 4.7,
    reviews: int | None = 150,
    reviews_text: str | None = None,
    website: str | None = "https://examplecoffee.com/",
    phone: str | None = "+1 512-555-0199",
    closed_text: str | None = None,
    shift_website_to: int | None = None,
    shift_phone_to: int | None = None,
) -> list[Any]:
    node: list[Any] = [None] * 210
    node[4] = [None] * 15
    node[4][7] = rating
    node[4][8] = reviews
    if reviews_text is not None:
        node[4][3] = [None, reviews_text]
    if website is not None:
        if shift_website_to is not None:
            node[shift_website_to] = [website, "examplecoffee.com"]
        else:
            node[7] = [website, "examplecoffee.com"]
    node[10] = hex_id
    node[11] = name
    node[13] = [category]
    node[18] = f"{name}, {address}"
    node[37] = [None, 25]
    node[39] = address
    node[78] = chij_id
    if phone is not None:
        if shift_phone_to is not None:
            node[shift_phone_to] = [[phone]]
        else:
            node[178] = [[phone]]
    if closed_text is not None:
        node[203] = [[closed_text]]
    return node


def wrap_tbm_payload(nodes: list[list[Any]]) -> str:
    inner = [None, [[None, n] for n in nodes]]
    return ")]}'\n" + json.dumps({"d": ")]}'\n" + json.dumps(inner)})


def make_card(
    idx: int,
    name: str,
    *,
    website: str = "https://examplecoffee.com/",
    phone: str | None = None,
    category: str = "Coffee shop",
    rating: float | None = 4.7,
    reviews: int | None = 150,
    dom_rating_aria: str | None = None,
    dom_container_text: str | None = None,
    dom_metadata_lines: list[str] | None = None,
) -> dict[str, Any]:
    hex_id = f"0x8644b500000000{idx:02x}:0x10000000000000{idx:02x}"
    chij_id = f"ChIJHardening{idx:04d}AAAA"
    href = f"https://www.google.com/maps/place/{name.replace(' ', '+')}/data=!4m7!3m6!1s{hex_id}!19s{chij_id}?hl=en"
    resolved_phone = f"+1 512-555-01{idx:02d}" if phone is None else phone
    return {
        "name": name,
        "hex_id": hex_id,
        "chij_id": chij_id,
        "href": href,
        "website": website,
        "phone": resolved_phone,
        "address": f"{100 + idx} Main St, Austin, TX 78701, United States",
        "rating": rating,
        "reviews": reviews,
        "category": category,
        "ratingAria": dom_rating_aria if dom_rating_aria is not None else (
            f"{rating} stars {reviews} Reviews" if rating is not None and reviews is not None else ""
        ),
        "containerText": dom_container_text if dom_container_text is not None else (
            f"{name} {rating}({reviews}) {category}" if rating is not None and reviews is not None else f"{name} {category}"
        ),
        "metadataLines": dom_metadata_lines if dom_metadata_lines is not None else [category],
    }


class _FakeResp:
    def __init__(self, url: str, text: str, delay_s: float = 0.0, raise_err: Exception | None = None) -> None:
        self.url = url
        self._text = text
        self._delay_s = delay_s
        self._raise_err = raise_err

    async def text(self) -> str:
        if self._delay_s > 0:
            await asyncio.sleep(self._delay_s)
        if self._raise_err:
            raise self._raise_err
        return self._text


class _FakeElement:
    def __init__(self, card: dict[str, Any], page: "_FakePage") -> None:
        self.card = card
        self.page = page

    async def get_attribute(self, attr: str) -> str | None:
        if attr == "href":
            return self.card["href"]
        if attr == "aria-label":
            return self.card.get("aria", self.card["name"])
        return None

    async def inner_text(self) -> str:
        return self.card.get("innerText", self.card["name"])

    async def bounding_box(self) -> dict[str, int]:
        return {"x": 100, "y": 100, "width": 200, "height": 80}

    async def click(self, **kwargs: Any) -> None:
        self.page.clicks.append(self.card["name"])
        self.page.active_card = self.card
        self.page.url = self.card["href"]

    async def evaluate(self, js: str, *args: Any) -> Any:
        if "click()" in js:
            await self.click()
            return True
        return None

    def as_element(self) -> "_FakeElement":
        return self


class _FakePanel:
    def __init__(self, page: "_FakePage") -> None:
        self.page = page

    async def evaluate(self, js: str, *args: Any) -> Any:
        if "querySelectorAll(\"a[href*='/maps/place/']\")" in js:
            out = []
            for idx, c in enumerate(self.page.current_cards()):
                out.append({
                    "idx": idx,
                    "href": c["href"],
                    "aria": c.get("aria", c["name"]),
                    "innerText": c.get("innerText", c["name"]),
                    "containerText": c.get("containerText", ""),
                    "ratingAria": c.get("ratingAria", ""),
                    "metadataLines": c.get("metadataLines", [c.get("category", "Coffee shop")]),
                })
            return out
        return ""

    async def evaluate_handle(self, js: str, idx: int) -> _FakeElement | None:
        cards = self.page.current_cards()
        if 0 <= idx < len(cards):
            return _FakeElement(cards[idx], self.page)
        return None

    async def query_selector_all(self, sel: str) -> list[_FakeElement]:
        return [_FakeElement(c, self.page) for c in self.page.current_cards()]

    async def bounding_box(self) -> dict[str, int]:
        return {"x": 0, "y": 0, "width": 400, "height": 800}


class _FakeMouse:
    async def move(self, x: float, y: float) -> None: pass
    async def wheel(self, dx: float, dy: float) -> None: pass
    async def click(self, x: float, y: float) -> None: pass


class _FakeKeyboard:
    async def press(self, key: str) -> None: pass


class _FakeTextEl:
    def __init__(self, text: str, href: str | None = None, aria: str | None = None) -> None:
        self._text = text
        self._href = href
        self._aria = aria

    async def inner_text(self) -> str:
        return self._text

    async def text_content(self) -> str:
        return self._text

    async def get_attribute(self, attr: str) -> str | None:
        if attr == "href":
            return self._href
        if attr == "aria-label":
            return self._aria or self._text
        return None


class _FakePage:
    def __init__(
        self,
        rounds_cards: list[list[dict[str, Any]]],
        xhr_per_round: list[list[_FakeResp]],
        *,
        late_xhr_after_goto: list[tuple[float, _FakeResp]] | None = None,
        goto_error: Exception | None = None,
        page_url: str = "https://www.google.com/maps/search/Coffee+Shop+in+Austin",
    ) -> None:
        self.rounds_cards = rounds_cards
        self.xhr_per_round = xhr_per_round
        self.late_xhr_after_goto = late_xhr_after_goto or []
        self.goto_error = goto_error
        self.round_idx = 0
        self.url = page_url
        self.listeners: dict[str, list] = {}
        self.clicks: list[str] = []
        self.active_card: dict[str, Any] | None = None
        self.context = object()
        self.mouse = _FakeMouse()
        self.keyboard = _FakeKeyboard()
        self._closed = False
        self._panel = _FakePanel(self)
        self._bg_tasks: list[asyncio.Task] = []

    def is_closed(self) -> bool:
        return self._closed

    def on(self, event: str, fn: Any) -> None:
        self.listeners.setdefault(event, []).append(fn)

    def _fire_resp(self, resp: _FakeResp) -> None:
        for fn in self.listeners.get("response", []):
            fn(resp)

    def _fire_xhr(self, r_idx: int) -> None:
        if 0 <= r_idx < len(self.xhr_per_round):
            for resp in self.xhr_per_round[r_idx]:
                self._fire_resp(resp)

    def current_cards(self) -> list[dict[str, Any]]:
        if not self.rounds_cards:
            return []
        idx = min(self.round_idx, len(self.rounds_cards) - 1)
        return self.rounds_cards[idx]

    async def goto(self, url: str, **kwargs: Any) -> None:
        self.url = url
        self.active_card = None
        if self.goto_error is not None:
            raise self.goto_error
        self._fire_xhr(0)
        for delay_s, resp in self.late_xhr_after_goto:
            async def _delayed_emit(d: float = delay_s, r: _FakeResp = resp) -> None:
                await asyncio.sleep(d)
                self._fire_resp(r)
            self._bg_tasks.append(asyncio.create_task(_delayed_emit()))

    async def wait_for_selector(self, sel: str, **kwargs: Any) -> _FakePanel:
        return self._panel

    async def query_selector(self, sel: str) -> Any:
        if "feed" in sel or "m6QErb" in sel:
            return self._panel
        if self.active_card is None:
            return None
        c = self.active_card
        if "DUwDvf" in sel or "h1" in sel:
            return _FakeTextEl(c["name"])
        if "authority" in sel or "website" in sel.lower():
            return _FakeTextEl(c.get("website", ""), href=c.get("website", "")) if c.get("website") else None
        if "phone" in sel or "tel:" in sel:
            return _FakeTextEl(c.get("phone", ""), aria=f"Phone: {c.get('phone', '')}") if c.get("phone") else None
        if "address" in sel:
            return _FakeTextEl(c.get("address", ""), aria=f"Address: {c.get('address', '')}")
        if "F7nice" in sel:
            return _FakeTextEl(str(c.get("rating", 4.7)))
        return None

    async def query_selector_all(self, sel: str) -> list[_FakeElement]:
        if "place" in sel:
            return [_FakeElement(c, self) for c in self.current_cards()]
        return []

    async def evaluate(self, js: str, *args: Any) -> Any:
        if "APP_INITIALIZATION_STATE" in js:
            return None
        if "innerText" in js and "end of the list" not in js:
            if self.round_idx >= len(self.rounds_cards) - 1:
                return "You've reached the end of the list."
            return "Results"
        if "scrollTop" in js or "scrollHeight" in js:
            return 1000
        if "h1.DUwDvf" in js or "DUwDvf" in js:
            if self.active_card:
                c = self.active_card
                return {
                    "detail_open": True,
                    "open": True,
                    "url": self.url,
                    "page_title": f"{c['name']} - Google Maps",
                    "place_id": c["hex_id"],
                    "raw_h1_name": c["name"],
                    "h1_name": c["name"],
                    "raw_h1": c["name"],
                    "matched_selector": "h1.DUwDvf",
                    "title_name": c["name"],
                    "raw_aria_name": c["name"],
                    "aria_name": c["name"],
                    "name": c["name"],
                    "raw_name": c["name"],
                    "raw_address": c.get("address", ""),
                    "address": c.get("address", ""),
                    "rating": str(c.get("rating", 4.7)),
                    "reviews": str(c.get("reviews", 150)),
                    "category": c.get("category", "Coffee shop"),
                    "website": c.get("website", ""),
                    "phone": c.get("phone", ""),
                }
            return {"detail_open": False, "open": False, "url": self.url, "raw_h1_name": "", "h1_name": ""}
        return ""

    async def eval_on_selector_all(self, sel: str, js: str) -> int:
        return len(self.current_cards())

    async def title(self) -> str:
        if self.active_card:
            return f"{self.active_card['name']} - Google Maps"
        return "Coffee Shop in Austin - Google Maps"

    async def content(self) -> str:
        return "<html><body>Maps</body></html>"

    async def close(self) -> None:
        self._closed = True
        for t in self._bg_tasks:
            if not t.done():
                t.cancel()


class _FakeContext:
    def __init__(self, page: _FakePage) -> None:
        self._page = page

    async def new_page(self) -> _FakePage:
        return self._page

    async def close(self) -> None:
        pass


class _FakeBrowser:
    def is_connected(self) -> bool:
        return True

    async def close(self) -> None:
        pass


async def _run_scraper_test(
    monkeypatch: pytest.MonkeyPatch,
    pages: list[_FakePage],
    *,
    niche: str = "Coffee Shop",
    max_results: int = 10,
    require_website: bool = True,
    known_place_ids: set[str] | None = None,
    panel_exc: Exception | None = None,
    interstitial_sequence: list[DiscoveryFailureReason | None] | None = None,
    should_stop: Any = None,
    min_rating: float = 4.0,
    min_reviews: int = 20,
    max_crash_retries: int = 1,
    scroll_max_rounds: int = 4,
) -> dict[str, Any]:
    ctx_idx = {"i": 0}
    interstitial_idx = {"i": 0}
    progress_events: list[tuple[str, Any]] = []

    async def fake_new_ctx(browser: Any, proxy: Any = None) -> _FakeContext:
        p = pages[min(ctx_idx["i"], len(pages) - 1)]
        ctx_idx["i"] += 1
        return _FakeContext(p)

    async def fake_scroll(page: _FakePage, panel_sel: str, *, config: Any, profiler: Any = None) -> None:
        page.round_idx += 1
        page._fire_xhr(page.round_idx)

    async def fake_diag(page: Any, search_url: str, timeout_s: float = 2.0) -> None:
        return None

    async def fake_interstitial(page: Any) -> DiscoveryFailureReason | None:
        if not interstitial_sequence:
            return None
        val = interstitial_sequence[min(interstitial_idx["i"], len(interstitial_sequence) - 1)]
        interstitial_idx["i"] += 1
        return val

    async def fake_resolve_panel(page: _FakePage, **kwargs: Any) -> tuple[str, _FakePanel]:
        if panel_exc is not None:
            raise panel_exc
        return "div[role='feed']", page._panel

    async def fake_probe(page: _FakePage, timeout_s: float = 0.5) -> str:
        return (page.active_card or {}).get("website", "")

    async def fake_extract(page: _FakePage, *, query: str = "", niche: str = "", region: str = "", city: str = "", country: str = "", **kwargs: Any) -> RawPlace:
        c = page.active_card or {}
        return RawPlace(
            name=c.get("name", "Unknown"),
            address=c.get("address", "100 Main St"),
            phone=c.get("phone", "+1 512-555-0199"),
            website=c.get("website", "https://examplecoffee.com/"),
            rating=c.get("rating", 4.7),
            reviews=c.get("reviews", 150),
            category=c.get("category", "Coffee shop"),
            maps_link=c.get("href", ""),
            city=city,
            country=country,
            niche=niche,
            region=region,
            query=query,
        )

    async def fake_ret(page: _FakePage, panel_sel: str, **kwargs: Any) -> bool:
        page.active_card = None
        return True

    async def fake_settle(page: Any, **kwargs: Any) -> None:
        return None

    monkeypatch.setattr(ms, "_new_stealth_context", fake_new_ctx)
    monkeypatch.setattr(ms, "_human_scroll", fake_scroll)
    monkeypatch.setattr(ms, "_run_page_load_diagnostics", fake_diag)
    monkeypatch.setattr(ms, "_detect_interstitial", fake_interstitial)
    monkeypatch.setattr(ms, "_resolve_results_panel", fake_resolve_panel)
    monkeypatch.setattr(ms, "_extract_place_data", fake_extract)
    monkeypatch.setattr(ms, "_probe_detail_panel_website", fake_probe)
    monkeypatch.setattr(ms, "_return_to_results", fake_ret)
    monkeypatch.setattr(ms, "_wait_for_place_settle", fake_settle)

    def _on_progress(event: str, detail: Any = None, **extra: Any) -> None:
        progress_events.append((event, detail))

    cfg = ScraperConfig(
        min_rating=min_rating,
        min_reviews=min_reviews,
        place_timeout_ms=150,
        maps_timeout_ms=2000,
        max_crash_retries=max_crash_retries,
        scroll_max_rounds=scroll_max_rounds,
    )
    prof = _CountingProfiler()
    yielded: list[RawPlace] = []
    raised: Exception | None = None
    t0 = time.monotonic()

    try:
        async with MapsScraper(config=cfg, external_browser=_FakeBrowser(), profiler=prof) as sc:
            async for p in sc.search(
                query=f"{niche} in Austin",
                city="Austin",
                country="US",
                niche=niche,
                max_results=max_results,
                require_website=require_website,
                known_place_ids=known_place_ids,
                should_stop=should_stop,
                on_progress=_on_progress,
            ):
                yielded.append(p)
    except Exception as exc:
        raised = exc

    return {
        "yielded": yielded,
        "clicks": sum(len(p.clicks) for p in pages),
        "counters": prof.counters,
        "progress": progress_events,
        "raised": raised,
        "elapsed_s": time.monotonic() - t0,
    }


TBM_URL = "https://www.google.com/search?tbm=map&q=Coffee+Shop+in+Austin"


# ──────────────────────────────────────────────────────────────────────────────
# 1 & 2. Schema shift detection (website shifted, phone shifted)
# ──────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_1_website_index_shifted_triggers_anomaly_and_click_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    cards = [make_card(1, "Alpha Coffee"), make_card(2, "Beta Coffee"), make_card(3, "Gamma Coffee")]
    shifted_nodes = [
        make_pl_node(c["name"], c["hex_id"], c["chij_id"], shift_website_to=8)
        for c in cards
    ]
    page = _FakePage([cards], [[_FakeResp(TBM_URL, wrap_tbm_payload(shifted_nodes))]])
    res = await _run_scraper_test(monkeypatch, [page], require_website=True)

    assert res["raised"] is None
    assert len(res["yielded"]) == 3
    assert res["clicks"] == 3
    assert res["counters"].get("maps_xhr_schema_anomaly_fallback") == 1
    assert res["counters"].get("maps_xhr_fast_yielded", 0) == 0
    assert res["counters"].get("maps_xhr_fast_pruned", 0) == 0

    # Also test Signal B: distant shift (pl[99]) across 8 established businesses (avg >= 50 reviews)
    far_cards = [make_card(i, f"Cafe {i}", reviews=120) for i in range(1, 9)]
    far_nodes = [
        make_pl_node(c["name"], c["hex_id"], c["chij_id"], reviews=120, shift_website_to=99)
        for c in far_cards
    ]
    parsed_far = _parse_tbm_map_places(wrap_tbm_payload(far_nodes))
    healthy, reason = _evaluate_xhr_batch_schema_health(parsed_far)
    assert healthy is False
    assert "website_absent_in_established_batch" in reason


@pytest.mark.asyncio
async def test_2_phone_index_shifted_triggers_anomaly_and_click_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    cards = [make_card(1, "Alpha Coffee"), make_card(2, "Beta Coffee"), make_card(3, "Gamma Coffee")]
    shifted_nodes = [
        make_pl_node(c["name"], c["hex_id"], c["chij_id"], shift_phone_to=180)
        for c in cards
    ]
    page = _FakePage([cards], [[_FakeResp(TBM_URL, wrap_tbm_payload(shifted_nodes))]])
    res = await _run_scraper_test(monkeypatch, [page], require_website=True)

    assert res["raised"] is None
    assert len(res["yielded"]) == 3
    assert res["clicks"] == 3
    assert res["counters"].get("maps_xhr_schema_anomaly_fallback") == 1
    assert res["counters"].get("maps_xhr_fast_yielded", 0) == 0
    assert all(p.phone for p in res["yielded"])


# ──────────────────────────────────────────────────────────────────────────────
# 3, 4 & 5. Legitimate missing websites/phones & mixed batches
# ──────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_3_legitimate_businesses_without_websites_not_misflagged(monkeypatch: pytest.MonkeyPatch) -> None:
    cards = [
        make_card(1, "Small Cart Coffee", website="", reviews=35),
        make_card(2, "Corner Kiosk Coffee", website="", reviews=28),
        make_card(3, "Park Stand Coffee", website="", reviews=40),
    ]
    nodes = [
        make_pl_node(c["name"], c["hex_id"], c["chij_id"], website=None, reviews=c["reviews"])
        for c in cards
    ]
    # Strict require_website=True -> legitimately pruned at 0ms without disabling XHR
    page_strict = _FakePage([cards], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res_strict = await _run_scraper_test(monkeypatch, [page_strict], require_website=True)
    assert res_strict["raised"] is None
    assert len(res_strict["yielded"]) == 0
    assert res_strict["clicks"] == 0
    assert res_strict["counters"].get("maps_xhr_schema_anomaly_fallback", 0) == 0
    assert res_strict["counters"].get("maps_detail_fast_abort_no_website") == 3
    assert res_strict["counters"].get("maps_xhr_fast_pruned") == 3

    # require_website=False -> yielded cleanly via XHR
    page_open = _FakePage([cards], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res_open = await _run_scraper_test(monkeypatch, [page_open], require_website=False)
    assert len(res_open["yielded"]) == 3
    assert res_open["clicks"] == 0
    assert res_open["counters"].get("maps_xhr_fast_yielded") == 3


@pytest.mark.asyncio
async def test_4_legitimate_businesses_without_phones_not_misflagged(monkeypatch: pytest.MonkeyPatch) -> None:
    cards = [
        make_card(1, "Modern Roasters", phone="", reviews=45),
        make_card(2, "Minimalist Espresso", phone="", reviews=60),
        make_card(3, "Quiet Drip Coffee", phone="", reviews=30),
    ]
    nodes = [
        make_pl_node(c["name"], c["hex_id"], c["chij_id"], phone=None, reviews=c["reviews"])
        for c in cards
    ]
    page = _FakePage([cards], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res = await _run_scraper_test(monkeypatch, [page], require_website=True)

    assert res["raised"] is None
    assert len(res["yielded"]) == 3
    assert res["clicks"] == 0
    assert res["counters"].get("maps_xhr_schema_anomaly_fallback", 0) == 0
    assert res["counters"].get("maps_xhr_fast_yielded") == 3


@pytest.mark.asyncio
async def test_5_mixed_batch_complete_incomplete_and_single_outlier(monkeypatch: pytest.MonkeyPatch) -> None:
    c_ok1 = make_card(1, "Complete Coffee One")
    c_ok2 = make_card(2, "Complete Coffee Two")
    c_noweb = make_card(3, "No Website Coffee", website="")
    c_incomp = make_card(4, "Missing Reviews Coffee", dom_rating_aria="", dom_container_text="Missing Reviews Coffee Coffee shop")
    c_outlier = make_card(5, "Single Outlier Coffee", website="")

    nodes = [
        make_pl_node(c_ok1["name"], c_ok1["hex_id"], c_ok1["chij_id"]),
        make_pl_node(c_ok2["name"], c_ok2["hex_id"], c_ok2["chij_id"]),
        make_pl_node(c_noweb["name"], c_noweb["hex_id"], c_noweb["chij_id"], website=None),
        make_pl_node(c_incomp["name"], c_incomp["hex_id"], c_incomp["chij_id"], reviews=None),
        # Only 1 out of 5 has a neighbor URL -> healthy batch (40% missing < 80%) must NOT disable XHR!
        make_pl_node(c_outlier["name"], c_outlier["hex_id"], c_outlier["chij_id"], website="https://order.toasttab.com/outlier", shift_website_to=8),
    ]
    page = _FakePage([[c_ok1, c_ok2, c_noweb, c_incomp, c_outlier]], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res = await _run_scraper_test(monkeypatch, [page], require_website=True)

    assert res["raised"] is None
    assert res["counters"].get("maps_xhr_schema_anomaly_fallback", 0) == 0
    assert [p.name for p in res["yielded"]] == ["Complete Coffee One", "Complete Coffee Two", "Missing Reviews Coffee"]
    assert res["counters"].get("maps_xhr_fast_yielded") == 2
    assert res["clicks"] == 1  # only the incomplete record fell back to click!
    assert res["counters"].get("maps_detail_fast_abort_no_website") == 2


# ──────────────────────────────────────────────────────────────────────────────
# 6, 7, 8, 9 & 10. XHR readiness race, timeout, cancellation & retry
# ──────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_6_xhr_arrives_before_dom_zero_wait_zero_clicks(monkeypatch: pytest.MonkeyPatch) -> None:
    cards = [make_card(1, "Fast Coffee A"), make_card(2, "Fast Coffee B"), make_card(3, "Fast Coffee C")]
    nodes = [make_pl_node(c["name"], c["hex_id"], c["chij_id"]) for c in cards]
    page = _FakePage([cards], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res = await _run_scraper_test(monkeypatch, [page])

    assert res["raised"] is None
    assert len(res["yielded"]) == 3
    assert res["clicks"] == 0
    assert res["counters"].get("maps_xhr_fast_yielded") == 3
    assert res["elapsed_s"] < 0.8


@pytest.mark.asyncio
async def test_7_dom_arrives_before_xhr_readiness_wait_catches_card_1_and_does_not_repeat(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MAST_XHR_FIRST_READY_WAIT_MS", "1500")
    c1, c2 = make_card(1, "Late XHR Coffee One"), make_card(2, "Late XHR Coffee Two")
    c3 = make_card(3, "Round 2 Click Coffee")
    nodes_r1 = [make_pl_node(c["name"], c["hex_id"], c["chij_id"]) for c in (c1, c2)]

    # Round 1: DOM mounts immediately, tbm=map arrives 250ms LATER (Card #1 race!).
    # Round 2: c3 appears in DOM with NO new XHR -> must NOT wait another 1.5s!
    page = _FakePage(
        rounds_cards=[[c1, c2], [c1, c2, c3]],
        xhr_per_round=[[], []],
        late_xhr_after_goto=[(0.25, _FakeResp(TBM_URL, wrap_tbm_payload(nodes_r1)))],
    )
    res = await _run_scraper_test(monkeypatch, [page])

    assert res["raised"] is None
    assert [p.name for p in res["yielded"]] == ["Late XHR Coffee One", "Late XHR Coffee Two", "Round 2 Click Coffee"]
    assert res["counters"].get("maps_xhr_fast_yielded") == 2
    assert res["clicks"] == 1  # c1 and c2 had 0 clicks; only c3 (no XHR on round 2) clicked
    assert res["elapsed_s"] < 1.2  # proves readiness wait did NOT repeat on round 2


@pytest.mark.asyncio
async def test_8_xhr_never_arrives_bounds_wait_and_falls_back(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MAST_XHR_FIRST_READY_WAIT_MS", "180")
    cards = [make_card(1, "Fallback Coffee A"), make_card(2, "Fallback Coffee B")]
    page = _FakePage([cards], [[]])
    res = await _run_scraper_test(monkeypatch, [page])

    assert res["raised"] is None
    assert len(res["yielded"]) == 2
    assert res["clicks"] == 2
    assert res["counters"].get("maps_xhr_fast_yielded", 0) == 0
    assert res["elapsed_s"] < 1.2


@pytest.mark.asyncio
async def test_9_cancellation_during_readiness_wait_interrupts_immediately(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MAST_XHR_FIRST_READY_WAIT_MS", "3000")
    cards = [make_card(1, "Cancel Coffee")]
    page = _FakePage([cards], [[]])
    stop_flag = {"stop": False}

    async def _trigger_stop() -> None:
        await asyncio.sleep(0.10)
        stop_flag["stop"] = True

    stopper = asyncio.create_task(_trigger_stop())
    try:
        res = await _run_scraper_test(monkeypatch, [page], should_stop=lambda: stop_flag["stop"])
    finally:
        await stopper

    assert res["raised"] is None
    assert len(res["yielded"]) == 0
    assert res["clicks"] == 0
    assert res["elapsed_s"] < 0.7  # interrupted well before 3.0s budget


@pytest.mark.asyncio
async def test_10_retry_after_goto_timeout_resets_xhr_and_succeeds(monkeypatch: pytest.MonkeyPatch) -> None:
    cards = [make_card(1, "Retry Coffee A"), make_card(2, "Retry Coffee B")]
    nodes = [make_pl_node(c["name"], c["hex_id"], c["chij_id"]) for c in cards]

    p_timeout = _FakePage([cards], [[]], goto_error=RuntimeError("Target crashed"))
    p_ok = _FakePage([cards], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res = await _run_scraper_test(monkeypatch, [p_timeout, p_ok], max_crash_retries=1)

    assert res["raised"] is None
    assert len(res["yielded"]) == 2
    assert res["clicks"] == 0
    assert res["counters"].get("maps_xhr_fast_yielded") == 2


# ──────────────────────────────────────────────────────────────────────────────
# 11, 12 & 13. PANEL_NOT_FOUND rescue, interstitial refusal, and deduplication
# ──────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_11_panel_not_found_rescues_valid_xhr_and_refuses_suspicious_xhr(monkeypatch: pytest.MonkeyPatch) -> None:
    c1 = make_card(1, "Rescue Espresso")
    c2 = make_card(2, "Rescue Roasters")
    c_wine = make_card(3, "Downtown Wine Bar", category="Wine store")
    nodes = [
        make_pl_node(c1["name"], c1["hex_id"], c1["chij_id"], category="Coffee shop"),
        make_pl_node(c2["name"], c2["hex_id"], c2["chij_id"], category="Cafe"),
        make_pl_node(c_wine["name"], c_wine["hex_id"], c_wine["chij_id"], category="Wine store"),
    ]
    panel_err = DiscoveryFailure(DiscoveryFailureReason.PANEL_NOT_FOUND, "div[role='feed'] not mounted")
    page = _FakePage([[]], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res = await _run_scraper_test(monkeypatch, [page], panel_exc=panel_err)

    assert res["raised"] is None
    assert [p.name for p in res["yielded"]] == ["Rescue Espresso", "Rescue Roasters"]
    assert res["clicks"] == 0
    assert res["counters"].get("maps_xhr_panel_rescue_yielded") == 2
    assert res["counters"].get("maps_xhr_fast_yielded") == 2
    assert res["counters"].get("maps_candidates_pre_click_category_skipped") == 1
    # Verify canonical Maps links built from hex_id + chij_id
    for p, c in zip(res["yielded"], (c1, c2)):
        assert f"!1s{c['hex_id']}!19s{c['chij_id']}" in p.maps_link

    # Suspicious (shifted website) XHR batch on PANEL_NOT_FOUND -> MUST refuse rescue & re-raise!
    shifted = [make_pl_node(c["name"], c["hex_id"], c["chij_id"], shift_website_to=8) for c in (c1, c2)]
    page_bad = _FakePage([[]], [[_FakeResp(TBM_URL, wrap_tbm_payload(shifted))]])
    res_bad = await _run_scraper_test(monkeypatch, [page_bad], panel_exc=panel_err)
    assert isinstance(res_bad["raised"], DiscoveryFailure)
    assert res_bad["raised"].reason == DiscoveryFailureReason.PANEL_NOT_FOUND
    assert len(res_bad["yielded"]) == 0


@pytest.mark.asyncio
async def test_12_panel_not_found_refuses_rescue_on_captcha_or_interstitial(monkeypatch: pytest.MonkeyPatch) -> None:
    c1 = make_card(1, "Blocked Coffee")
    nodes = [make_pl_node(c1["name"], c1["hex_id"], c1["chij_id"])]
    panel_err = DiscoveryFailure(DiscoveryFailureReason.PANEL_NOT_FOUND, "panel missing on captcha")
    page = _FakePage(
        [[]],
        [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]],
        page_url="https://www.google.com/sorry/index",
    )
    # 1st _detect_interstitial (after goto) -> None; 2nd (inside PANEL_NOT_FOUND check) -> BLOCKED!
    res = await _run_scraper_test(
        monkeypatch,
        [page],
        panel_exc=panel_err,
        interstitial_sequence=[None, DiscoveryFailureReason.BLOCKED],
    )

    assert isinstance(res["raised"], DiscoveryFailure)
    assert res["raised"].reason == DiscoveryFailureReason.BLOCKED
    assert len(res["yielded"]) == 0
    assert res["counters"].get("maps_xhr_panel_rescue_yielded", 0) == 0


@pytest.mark.asyncio
async def test_13_deduplication_during_xhr_rescue(monkeypatch: pytest.MonkeyPatch) -> None:
    c_known_chij = make_card(1, "Already Known ChIJ Cafe")
    c_known_hex = make_card(2, "Already Known Hex Cafe")
    c_new = make_card(3, "Brand New Cafe")
    c_dup_name_addr = make_card(4, "Brand New Cafe")  # same name+address, different ID
    c_dup_name_addr["address"] = c_new["address"]

    nodes = [
        make_pl_node(c_known_chij["name"], c_known_chij["hex_id"], c_known_chij["chij_id"], address=c_known_chij["address"]),
        make_pl_node(c_known_hex["name"], c_known_hex["hex_id"], c_known_hex["chij_id"], address=c_known_hex["address"]),
        make_pl_node(c_new["name"], c_new["hex_id"], c_new["chij_id"], address=c_new["address"]),
        make_pl_node(c_new["name"], c_new["hex_id"], c_new["chij_id"], address=c_new["address"]),  # exact duplicate
        make_pl_node(c_dup_name_addr["name"], c_dup_name_addr["hex_id"], c_dup_name_addr["chij_id"], address=c_dup_name_addr["address"]),
    ]
    panel_err = DiscoveryFailure(DiscoveryFailureReason.PANEL_NOT_FOUND, "panel missing")
    page = _FakePage([[]], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res = await _run_scraper_test(
        monkeypatch,
        [page],
        panel_exc=panel_err,
        known_place_ids={c_known_chij["chij_id"], c_known_hex["hex_id"]},
    )

    assert res["raised"] is None
    assert [p.name for p in res["yielded"]] == ["Brand New Cafe"]
    assert res["counters"].get("maps_xhr_panel_rescue_yielded") == 1
    assert res["counters"].get("known_place_skipped") == 2
    assert res["counters"].get("candidate_duplicate_skipped") == 2


# ──────────────────────────────────────────────────────────────────────────────
# 14. Google Sites URL classification
# ──────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_14_google_sites_url_classification(monkeypatch: pytest.MonkeyPatch) -> None:
    # Allowed business websites
    assert _is_non_website_social_url("https://sites.google.com/view/kaidacoffee") is False
    assert _is_non_website_social_url("http://sites.google.com/site/mycafe") is False
    assert _is_non_website_social_url("https://www.kaidacoffee.com/") is False

    # Rejected Google / Maps / social / directory URLs
    for rejected in (
        "",
        "https://www.google.com/",
        "https://google.com/search?q=coffee",
        "https://maps.google.com/?cid=12345",
        "https://g.page/mycafe",
        "https://goo.gl/maps/abc123",
        "https://search.google.com/local/writereview",
        "https://docs.google.com/forms/d/e/123",
        "https://drive.google.com/file/d/123",
        "https://play.google.com/store/apps/details?id=com.foo",
        "https://www.instagram.com/mycafe/",
        "https://facebook.com/mycafe",
        "https://linktr.ee/mycafe",
        "https://www.yelp.com/biz/mycafe",
    ):
        assert _is_non_website_social_url(rejected) is True, f"Expected rejected: {rejected}"

    # End-to-end XHR search allows sites.google.com & rejects g.page / instagram.com
    c_gsites = make_card(1, "Kaida Coffee and Bakery", website="https://sites.google.com/view/kaidacoffee")
    c_gpage = make_card(2, "GPage Only Coffee", website="https://g.page/gpageonly")
    c_ig = make_card(3, "Insta Only Coffee", website="https://www.instagram.com/instaonly/")
    nodes = [
        make_pl_node(c["name"], c["hex_id"], c["chij_id"], website=c["website"])
        for c in (c_gsites, c_gpage, c_ig)
    ]
    page = _FakePage([[c_gsites, c_gpage, c_ig]], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res = await _run_scraper_test(monkeypatch, [page], require_website=True)

    assert res["raised"] is None
    assert [p.name for p in res["yielded"]] == ["Kaida Coffee and Bakery"]
    assert res["yielded"][0].website == "https://sites.google.com/view/kaidacoffee"
    assert res["clicks"] == 0
    assert res["counters"].get("maps_detail_fast_abort_no_website") == 2


# ──────────────────────────────────────────────────────────────────────────────
# 15. Explicit zero reviews vs missing/unknown reviews
# ──────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_15_explicit_zero_reviews_pruned_vs_missing_reviews_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    # Cards intentionally omit DOM ratingAria so Tier 3 DOM filter does not short-circuit
    # before XHR fast path handles them.
    c_zero_int = make_card(1, "Zero Int Espresso", rating=None, reviews=0, dom_rating_aria="", dom_container_text="Zero Int Espresso Coffee shop")
    c_zero_txt = make_card(2, "Quiet New Espresso", rating=None, reviews=0, dom_rating_aria="", dom_container_text="Quiet New Espresso Coffee shop")
    c_missing = make_card(3, "Unknown Count Espresso", rating=4.7, reviews=150, dom_rating_aria="", dom_container_text="Unknown Count Espresso Coffee shop")

    nodes = [
        make_pl_node(c_zero_int["name"], c_zero_int["hex_id"], c_zero_int["chij_id"], rating=None, reviews=0),
        make_pl_node(c_zero_txt["name"], c_zero_txt["hex_id"], c_zero_txt["chij_id"], rating=None, reviews=None, reviews_text="No reviews"),
        make_pl_node(c_missing["name"], c_missing["hex_id"], c_missing["chij_id"], rating=4.7, reviews=None),
    ]
    parsed = _parse_tbm_map_places(wrap_tbm_payload(nodes))
    assert parsed[0]["reviews"] == 0 and parsed[0]["explicit_zero_reviews"] is True
    assert parsed[1]["reviews"] == 0 and parsed[1]["explicit_zero_reviews"] is True
    assert parsed[2]["reviews"] is None and parsed[2]["explicit_zero_reviews"] is False

    page = _FakePage([[c_zero_int, c_zero_txt, c_missing]], [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]])
    res = await _run_scraper_test(monkeypatch, [page], min_reviews=20)

    assert res["raised"] is None
    # Both explicit zero-review entries pruned at 0ms; unknown reviews fell back to click and recovered!
    assert [p.name for p in res["yielded"]] == ["Unknown Count Espresso"]
    assert res["clicks"] == 1
    assert res["counters"].get("maps_candidates_pre_click_reviews_skipped") == 2
    assert res["counters"].get("maps_candidates_pre_click_filtered") == 2
    assert res["counters"].get("maps_xhr_fast_pruned") == 2


# ──────────────────────────────────────────────────────────────────────────────
# 16. Consistent prune telemetry & no double-counting
# ──────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_16_consistent_xhr_prune_telemetry_and_no_double_counting(monkeypatch: pytest.MonkeyPatch) -> None:
    # Keep DOM card signals minimal (no DOM ratingAria/category mismatch) so all 5
    # candidates are evaluated by XHR and we verify exact per-bucket telemetry & single-counting.
    c_low_rating = make_card(1, "Low Rating Coffee", dom_rating_aria="", dom_container_text="Low Rating Coffee", dom_metadata_lines=[])
    c_low_rev = make_card(2, "Low Reviews Coffee", dom_rating_aria="", dom_container_text="Low Reviews Coffee", dom_metadata_lines=[])
    c_zero_rev = make_card(3, "Zero Reviews Coffee", dom_rating_aria="", dom_container_text="Zero Reviews Coffee", dom_metadata_lines=[])
    c_off_niche = make_card(4, "Highland Wine Shop", dom_rating_aria="", dom_container_text="Highland Wine Shop", dom_metadata_lines=[])
    c_multi_fail = make_card(5, "Bad Rating Low Rev Wine", dom_rating_aria="", dom_container_text="Bad Rating Low Rev Wine", dom_metadata_lines=[])

    nodes = [
        make_pl_node(c_low_rating["name"], c_low_rating["hex_id"], c_low_rating["chij_id"], rating=3.2, reviews=150, category="Coffee shop"),
        make_pl_node(c_low_rev["name"], c_low_rev["hex_id"], c_low_rev["chij_id"], rating=4.8, reviews=5, category="Coffee shop"),
        make_pl_node(c_zero_rev["name"], c_zero_rev["hex_id"], c_zero_rev["chij_id"], rating=None, reviews=0, category="Coffee shop"),
        make_pl_node(c_off_niche["name"], c_off_niche["hex_id"], c_off_niche["chij_id"], rating=4.9, reviews=200, category="Wine store"),
        make_pl_node(c_multi_fail["name"], c_multi_fail["hex_id"], c_multi_fail["chij_id"], rating=3.1, reviews=4, category="Wine store"),
    ]
    page = _FakePage(
        [[c_low_rating, c_low_rev, c_zero_rev, c_off_niche, c_multi_fail]],
        [[_FakeResp(TBM_URL, wrap_tbm_payload(nodes))]],
    )
    res = await _run_scraper_test(monkeypatch, [page], min_rating=4.0, min_reviews=20)

    assert res["raised"] is None
    assert len(res["yielded"]) == 0
    assert res["clicks"] == 0

    c = res["counters"]
    # Exactly 5 distinct rejected businesses -> never double-counted!
    assert c.get("maps_candidates_pre_click_filtered") == 5
    assert c.get("maps_xhr_fast_pruned") == 5
    # Sum of per-bucket skips MUST equal total pre-click filtered (no double-counting per business!)
    bucket_sum = (
        c.get("maps_candidates_pre_click_rating_skipped", 0)
        + c.get("maps_candidates_pre_click_reviews_skipped", 0)
        + c.get("maps_candidates_pre_click_category_skipped", 0)
    )
    assert bucket_sum == 5
    assert c.get("maps_candidates_pre_click_rating_skipped", 0) >= 1
    assert c.get("maps_candidates_pre_click_reviews_skipped", 0) >= 2
    assert c.get("maps_candidates_pre_click_category_skipped", 0) >= 1

    # Progress events emitted once per pruned candidate
    pre_click_events = [d for ev, d in res["progress"] if ev == "candidate_pre_click_filtered"]
    assert len(pre_click_events) == 5
    assert all(isinstance(d, dict) and d.get("bucket") in ("rating", "reviews", "category") for d in pre_click_events)
