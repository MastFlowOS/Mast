"""
Tests for MAST Desktop Deep Opportunity Investigation & Shared Local Resource Coordinator.
Includes both deterministic unit tests and a real local Playwright browser test
against a local loopback HTTP server.
"""

import asyncio
import http.server
import socketserver
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

from deep_audit import (
    DeepAuditBrowserSession,
    _extract_deep_signals_from_dom,
    inspect_business_deep,
    select_internal_candidate_urls,
)
from local_resource_lock import LocalResourceCoordinator


class TestLocalResourceCoordinator(unittest.TestCase):
    def test_exclusive_deep_audit_lock_max_one_active(self):
        with tempfile.TemporaryDirectory() as tmp:
            coord = LocalResourceCoordinator(locks_dir=Path(tmp))
            tok1 = coord.try_acquire_deep_audit(lead_id=101)
            self.assertIsNotNone(tok1)
            self.assertTrue(coord.is_deep_audit_active())

            # Second concurrent acquisition MUST fail while first is held
            tok2 = coord.try_acquire_deep_audit(lead_id=102)
            self.assertIsNone(tok2)

            coord.release_deep_audit(tok1)
            self.assertFalse(coord.is_deep_audit_active())

            tok3 = coord.try_acquire_deep_audit(lead_id=102)
            self.assertIsNotNone(tok3)
            coord.release_deep_audit(tok3)

    def test_deep_audit_yields_when_discovery_is_active(self):
        with tempfile.TemporaryDirectory() as tmp:
            coord = LocalResourceCoordinator(locks_dir=Path(tmp))
            coord.register_discovery_task("disc-task-1")
            self.assertEqual(coord.active_discovery_count(), 1)

            # Deep audit should not start while discovery is holding local browser slots
            self.assertIsNone(coord.try_acquire_deep_audit(lead_id=101))

            coord.unregister_discovery_task("disc-task-1")
            self.assertEqual(coord.active_discovery_count(), 0)

            tok = coord.try_acquire_deep_audit(lead_id=101)
            self.assertIsNotNone(tok)
            coord.release_deep_audit(tok)


class TestDeepAuditExtraction(unittest.TestCase):
    def test_select_internal_candidate_urls_prioritizes_offering_and_contact(self):
        base = "https://examplecafe.com/"
        anchors = [
            {"href": "/privacy-policy", "text": "Privacy"},
            {"href": "/menu", "text": "Our Menu"},
            {"href": "/contact", "text": "Contact Us"},
            {"href": "/book", "text": "Book a Table"},
            {"href": "https://otherdomain.com/order", "text": "External Order"},
            {"href": "/flyer.pdf", "text": "Download PDF"},
            {"href": "/about", "text": "About"},
        ]
        chosen = select_internal_candidate_urls(base, anchors, max_internal=4)
        self.assertEqual(len(chosen), 4)
        self.assertTrue(any("/menu" in u for u in chosen))
        self.assertTrue(any("/contact" in u for u in chosen))
        self.assertTrue(any("/book" in u for u in chosen))
        self.assertFalse(any("otherdomain.com" in u for u in chosen))
        self.assertFalse(any("flyer.pdf" in u for u in chosen))

    def test_waf_blocked_page_marked_blocked_never_fabricated(self):
        rec = _extract_deep_signals_from_dom(
            url="https://blocked.example.com",
            final_url="https://blocked.example.com",
            status_code=403,
            load_time_ms=250,
            html="<html><title>Just a moment...</title><body>Checking your browser before accessing... cf-browser-verification</body></html>",
            dom_info={"title": "Just a moment...", "bodyText": "Checking your browser", "ctaLabels": []},
        )
        self.assertEqual(rec["status"], "blocked")
        self.assertTrue(rec["wafBlocked"])


class TestDeepAuditBrowserSession(unittest.IsolatedAsyncioTestCase):
    async def test_session_reuses_and_recycles_browser(self):
        browsers_created = []

        class FakeBrowser:
            def __init__(self, idx):
                self.idx = idx
                self.closed = False

            def is_connected(self):
                return not self.closed

            async def close(self):
                self.closed = True

        class FakePw:
            async def start(self):
                return self

            @property
            def chromium(self):
                return self

            async def launch(self, **kwargs):
                b = FakeBrowser(len(browsers_created) + 1)
                browsers_created.append(b)
                return b

            async def stop(self):
                return None

        session = DeepAuditBrowserSession(max_audits=2, playwright_factory=lambda: FakePw())
        b1 = await session.acquire_browser()
        b2 = await session.acquire_browser()
        self.assertIs(b1, b2)
        self.assertEqual(session.launches, 1)
        self.assertEqual(session.reuses, 1)

        # 3rd acquisition exceeds max_audits=2 -> recycles cleanly
        b3 = await session.acquire_browser()
        self.assertIsNot(b1, b3)
        self.assertTrue(b1.closed)
        self.assertEqual(session.recycles, 1)
        await session.close()
        self.assertTrue(b3.closed)


class _TestSiteHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def do_GET(self):
        if self.path == "/menu":
            body = """
            <html>
              <head><title>Menu | Sunrise Bistro</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
              <body>
                <h1>Our Seasonal Menu</h1>
                <h2>Artisan Sandwiches</h2>
                <p>Lunch specials starting at $14.00</p>
                <a href="/contact">Contact Us</a>
              </body>
            </html>
            """
        elif self.path == "/contact":
            body = """
            <html>
              <head><title>Contact | Sunrise Bistro</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
              <body>
                <h1>Visit Sunrise Bistro</h1>
                <a href="mailto:hello@sunrisebistro.local">Email Us</a>
                <form action="/submit"><input name="email" /><button type="submit">Send</button></form>
              </body>
            </html>
            """
        else:
            body = """
            <html>
              <head>
                <title>Sunrise Bistro</title>
                <meta name="description" content="Fresh local cafe">
                <meta name="viewport" content="width=device-width, initial-scale=1">
              </head>
              <body>
                <nav><a href="/menu">Menu</a><a href="/contact">Contact</a></nav>
                <h1>Fresh Coffee &amp; Pastries Daily</h1>
                <div style="width:900px">Wide desktop container testing mobile overflow</div>
                <footer>Copyright 2026 Sunrise Bistro</footer>
              </body>
            </html>
            """
        raw = body.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class TestRealLocalPlaywrightDeepAudit(unittest.IsolatedAsyncioTestCase):
    async def test_real_playwright_local_execution_multi_page_and_cleanup(self):
        try:
            from playwright.async_api import async_playwright  # noqa: F401
        except Exception:
            self.skipTest("Playwright not installed in environment")

        from desktop_worker import setup_playwright_browsers_path
        import deep_audit as deep_audit_mod

        try:
            setup_playwright_browsers_path(provision_if_missing=False)
        except Exception:
            pass

        server = socketserver.TCPServer(("127.0.0.1", 0), _TestSiteHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        stages_seen = []
        session = DeepAuditBrowserSession(max_audits=5)
        orig_egress_check = deep_audit_mod.is_safe_egress_url
        deep_audit_mod.is_safe_egress_url = lambda url, resolve_dns=True: (
            (True, "test_loopback")
            if str(url).startswith(f"http://127.0.0.1:{port}")
            else orig_egress_check(url, resolve_dns=resolve_dns)
        )
        with tempfile.TemporaryDirectory() as tmp:
            coord = LocalResourceCoordinator(locks_dir=Path(tmp))
            try:
                async def on_stage(stage, detail):
                    stages_seen.append(stage)

                try:
                    evidence = await inspect_business_deep(
                        {
                            "leadId": 77,
                            "businessId": "biz-local-77",
                            "businessName": "Sunrise Bistro",
                            "niche": "Coffee Shop",
                            "website": f"http://127.0.0.1:{port}/",
                            "maxPages": 3,
                            "pageTimeoutMs": 8000,
                            "totalTimeoutS": 25.0,
                        },
                        browser_session=session,
                        coordinator=coord,
                        on_stage=on_stage,
                    )
                except Exception as exc:
                    if "Executable doesn't exist" in str(exc) or "browserType.launch" in str(exc):
                        self.skipTest(f"Playwright Chromium binary not provisioned locally: {exc}")
                    raise

                self.assertEqual(evidence["executionTarget"], "desktop")
                self.assertIn("gathering_business_info", stages_seen)
                self.assertIn("inspecting_website", stages_seen)
                self.assertIn("reviewing_online_presence", stages_seen)

                pages = evidence["websitePages"]
                self.assertGreaterEqual(len(pages), 2)
                self.assertEqual(pages[0]["status"], "inspected")
                self.assertTrue(pages[0]["mobileOverflowX"])
                self.assertTrue(any("/menu" in p["url"] for p in pages))
                self.assertTrue(any(p.get("hasContactForm") for p in pages))
                # Resource lock released cleanly after audit
                self.assertFalse(coord.is_deep_audit_active())
            finally:
                deep_audit_mod.is_safe_egress_url = orig_egress_check
                await session.close()
                server.shutdown()
                server.server_close()
