"""
Mast Lead Engine — Desktop Worker Prototype (Phase 3 / 3.5).

Self-contained local desktop worker for Windows.
Connects to MAST Cloud coordination endpoints (/v1/desktop/tasks/{claim,heartbeat,ingest,complete})
and executes the existing Python discovery engine (service.run_query) locally on the user's machine.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import platform
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Dict, List, Optional

# Ensure mast-lead-engine root is in sys.path
_ENGINE_DIR = Path(__file__).resolve().parent
if str(_ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(_ENGINE_DIR))

from exceptions import DiscoveryFailure
from local_resource_lock import LocalResourceCoordinator

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [desktop-worker] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("desktop_worker")


def get_desktop_data_dir() -> Path:
    """Safe writable local directory for logs, cache, dedup, and provisioned browsers."""
    if platform.system() == "Windows":
        base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
        if base:
            data_dir = Path(base) / "MAST"
        else:
            data_dir = Path.home() / ".mast"
    else:
        data_dir = Path.home() / ".mast"
    data_dir.mkdir(parents=True, exist_ok=True)
    return data_dir


DEFAULT_PER_SCOUT_MB = 260.0
DEFAULT_DESKTOP_RESERVE_MB = 512.0
DEFAULT_MAX_DESKTOP_SCOUTS = 15


def get_available_memory_mb() -> Optional[float]:
    """
    Returns currently available/free physical RAM in MB using psutil if installed,
    falling back to native OS APIs (Windows GlobalMemoryStatusEx, Linux /proc/meminfo).
    """
    try:
        import psutil  # type: ignore

        return float(psutil.virtual_memory().available) / (1024.0 * 1024.0)
    except Exception:
        pass

    if platform.system() == "Windows" or sys.platform == "win32":
        try:
            import ctypes

            class _MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = _MemoryStatusEx()
            stat.dwLength = ctypes.sizeof(_MemoryStatusEx)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                return float(stat.ullAvailPhys) / (1024.0 * 1024.0)
        except Exception:
            pass

    meminfo = Path("/proc/meminfo")
    if meminfo.is_file():
        try:
            content = meminfo.read_text(encoding="utf-8")
            avail_match = re.search(r"^MemAvailable:\s*(\d+)\s+kB", content, re.MULTILINE)
            if avail_match:
                return float(avail_match.group(1)) / 1024.0
            free_match = re.search(r"^MemFree:\s*(\d+)\s+kB", content, re.MULTILINE)
            if free_match:
                return float(free_match.group(1)) / 1024.0
        except Exception:
            pass

    return None


def compute_desktop_max_scouts(
    available_memory_mb: Optional[float],
    per_scout_mb: Optional[float] = None,
    reserve_mb: Optional[float] = None,
    max_scouts: Optional[int] = None,
) -> int:
    """
    Computes exact concurrent desktop scout capacity strictly from free/available RAM,
    clamped to the hard ceiling (`DEFAULT_MAX_DESKTOP_SCOUTS`, 15).
    """
    if per_scout_mb is None:
        raw_per = os.environ.get("MAST_BROWSER_MEMORY_ESTIMATE_MB") or os.environ.get("BROWSER_MEMORY_ESTIMATE_MB")
        try:
            per_scout_mb = float(raw_per) if raw_per else DEFAULT_PER_SCOUT_MB
        except ValueError:
            per_scout_mb = DEFAULT_PER_SCOUT_MB
    per_scout_mb = max(50.0, float(per_scout_mb))

    if reserve_mb is None:
        raw_res = os.environ.get("MAST_MEMORY_RESERVE_MB") or os.environ.get("WORKER_MEMORY_RESERVE_MB")
        try:
            reserve_mb = float(raw_res) if raw_res else DEFAULT_DESKTOP_RESERVE_MB
        except ValueError:
            reserve_mb = DEFAULT_DESKTOP_RESERVE_MB
    reserve_mb = max(0.0, float(reserve_mb))

    ceiling = DEFAULT_MAX_DESKTOP_SCOUTS if max_scouts is None else max(1, min(DEFAULT_MAX_DESKTOP_SCOUTS, int(max_scouts)))

    if available_memory_mb is None:
        return 1

    headroom_mb = max(0.0, float(available_memory_mb) - reserve_mb)
    return min(ceiling, max(1, int(headroom_mb // per_scout_mb)))


def resolve_desktop_concurrency(raw_value: Optional[str] = None) -> tuple[int, Optional[float]]:
    """
    Resolves scout concurrency from an explicit integer override or 'auto' (measured from free RAM),
    clamped to `DEFAULT_MAX_DESKTOP_SCOUTS` (15).
    Returns (concurrency, available_memory_mb).
    """
    avail_mb = get_available_memory_mb()
    candidate = (raw_value if raw_value is not None else os.environ.get("MAST_DESKTOP_CONCURRENCY", "auto")).strip()
    if not candidate or candidate.lower() == "auto":
        return compute_desktop_max_scouts(avail_mb), avail_mb
    try:
        parsed = int(candidate)
    except ValueError:
        log.warning("Invalid concurrency %r; falling back to hardware auto-detection", candidate)
        return compute_desktop_max_scouts(avail_mb), avail_mb
    if parsed <= 0:
        return compute_desktop_max_scouts(avail_mb), avail_mb
    return min(DEFAULT_MAX_DESKTOP_SCOUTS, parsed), avail_mb


def get_expected_chromium_revisions() -> tuple[Optional[str], Optional[str]]:
    """
    Returns (chromium_revision, headless_shell_revision) expected by the bundled
    Playwright driver's browsers.json, or (None, None) if unavailable.
    """
    try:
        from playwright._impl._driver import compute_driver_executable

        _node_exe, cli_js = compute_driver_executable()
        browsers_json = Path(cli_js).parent / "browsers.json"
        if not browsers_json.is_file():
            return None, None
        manifest = json.loads(browsers_json.read_text(encoding="utf-8"))
        browsers = manifest.get("browsers", [])
        chromium_rev = None
        headless_rev = None
        for entry in browsers:
            if not isinstance(entry, dict):
                continue
            name = entry.get("name")
            rev = entry.get("revision")
            if name == "chromium" and rev:
                chromium_rev = str(rev)
            elif name == "chromium-headless-shell" and rev:
                headless_rev = str(rev)
        return chromium_rev, headless_rev
    except Exception:
        return None, None


def is_chromium_installed(
    browsers_path: Path | str,
    expected_revisions: Optional[tuple[Optional[str], Optional[str]]] = None,
) -> bool:
    """
    Checks whether a compatible Chromium binary exists in browsers_path.
    When Playwright's expected revision can be read from browsers.json, only an
    exact matching revision satisfies the check so an unrelated system Playwright
    install (e.g. chromium-1228 when driver expects chromium-1117) never masks
    a missing browser.
    """
    bp = Path(browsers_path)
    if not bp.exists():
        return False

    chromium_rev, headless_rev = (
        expected_revisions
        if expected_revisions is not None
        else get_expected_chromium_revisions()
    )
    dir_pattern = f"chromium-{chromium_rev}" if chromium_rev else "chromium-*"
    headless_dir_pattern = (
        f"chromium_headless_shell-{headless_rev or chromium_rev}"
        if (headless_rev or chromium_rev)
        else "chromium_headless_shell-*"
    )

    chrome_exes = (
        list(bp.glob(f"{dir_pattern}/chrome-win/chrome.exe"))
        + list(bp.glob(f"{dir_pattern}/chrome-win64/chrome.exe"))
        + list(bp.glob(f"{dir_pattern}/chrome.exe"))
        + list(bp.glob(f"{dir_pattern}/chrome-linux/chrome"))
        + list(bp.glob(f"{dir_pattern}/chrome-linux64/chrome"))
        + list(bp.glob(f"{dir_pattern}/chrome-mac*/Chromium.app/Contents/MacOS/Chromium"))
        + list(bp.glob(f"{headless_dir_pattern}/chrome-headless-shell-win64/chrome-headless-shell.exe"))
        + list(bp.glob(f"{headless_dir_pattern}/chrome-headless-shell-win32/chrome-headless-shell.exe"))
    )
    return any(p.is_file() for p in chrome_exes)


def ensure_playwright_browser_provisioned(browsers_path: Path | str, timeout_s: float = 300.0) -> Path:
    """
    Ensures that a compatible Chromium browser binary exists in browsers_path.
    If missing, provisions it using Playwright's bundled driver without requiring developer tools.
    Handles partial/interrupted downloads and validates successful installation.
    """
    bp = Path(browsers_path).resolve()
    bp.mkdir(parents=True, exist_ok=True)

    if is_chromium_installed(bp):
        log.info("Playwright Chromium browser verified at %s", bp)
        return bp

    log.info("Playwright Chromium browser not found at %s. Provisioning compatible browser...", bp)

    from playwright._impl._driver import compute_driver_executable
    node_exe, cli_js = compute_driver_executable()

    if not Path(node_exe).exists():
        raise RuntimeError(f"Playwright driver node executable not found at: {node_exe}")
    if not Path(cli_js).exists():
        raise RuntimeError(f"Playwright driver CLI not found at: {cli_js}")

    env = os.environ.copy()
    env["PLAYWRIGHT_BROWSERS_PATH"] = str(bp)

    log.info("Downloading Chromium via Playwright driver: %s %s install chromium", node_exe, cli_js)
    cmd = [node_exe, cli_js, "install", "chromium"]

    try:
        proc = subprocess.run(
            cmd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout_s,
            check=False,
        )
        if proc.returncode != 0:
            log.error("Playwright browser installation failed (exit code %d):\n%s", proc.returncode, proc.stdout)
            raise RuntimeError(
                f"Failed to provision Playwright Chromium browser (exit code {proc.returncode}).\n"
                f"Recovery: Please check your internet connection or firewall. You can also manually configure a browser by setting the PLAYWRIGHT_BROWSERS_PATH environment variable to an existing Chromium installation directory.\n"
                f"Details:\n{proc.stdout}"
            )
        log.info("Playwright driver provisioning completed successfully.")
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(
            f"Timed out after {timeout_s}s while provisioning Playwright Chromium browser.\n"
            f"Recovery: Please check your network connection speed, or pre-install Chromium into %LOCALAPPDATA%\\MAST\\browsers or %LOCALAPPDATA%\\ms-playwright."
        ) from exc

    if not is_chromium_installed(bp):
        raise RuntimeError(
            f"Playwright reported success, but no compatible Chromium binary was found in {bp} after installation.\n"
            f"Recovery: Please verify write permissions for {bp} or restart the application to complete first-run setup."
        )

    log.info("Playwright Chromium browser provisioned successfully at %s", bp)
    return bp


def setup_playwright_browsers_path(provision_if_missing: bool = True) -> str:
    """
    Ensures PLAYWRIGHT_BROWSERS_PATH points to a valid location.
    Checks:
    1. PLAYWRIGHT_BROWSERS_PATH env var if set and already populated with a browser.
    2. Bundled executable browsers/ folder (for standalone installer releases).
    3. %LOCALAPPDATA%\\MAST\\browsers if already populated with the expected revision.
    4. %LOCALAPPDATA%\\ms-playwright if already populated with the expected revision.
    5. %LOCALAPPDATA%\\MAST\\browsers (provisioned automatically if missing).
    """
    expected_revs = get_expected_chromium_revisions()

    # 1. Explicit environment variable override
    env_path = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    if env_path and is_chromium_installed(env_path, expected_revs):
        return env_path

    # 2. Bundled alongside frozen executable (PyInstaller onedir mode)
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).parent
        bundled_browsers = exe_dir / "browsers"
        if is_chromium_installed(bundled_browsers, expected_revs):
            os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(bundled_browsers)
            return str(bundled_browsers)

    # 3. Local MAST application data directory (check existing before provisioning)
    target_dir = get_desktop_data_dir() / "browsers"
    if is_chromium_installed(target_dir, expected_revs):
        os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(target_dir)
        return str(target_dir)

    # 4. Standard Windows LocalAppData ms-playwright if matching revision exists
    if platform.system() == "Windows":
        local_app_data = os.environ.get("LOCALAPPDATA")
        if local_app_data:
            standard_ms = Path(local_app_data) / "ms-playwright"
            if is_chromium_installed(standard_ms, expected_revs):
                os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(standard_ms)
                return str(standard_ms)

    # 5. Provision compatible browser into MAST app data directory
    os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(target_dir)
    if provision_if_missing and not is_chromium_installed(target_dir, expected_revs):
        ensure_playwright_browser_provisioned(target_dir)

    return str(target_dir)


def normalize_candidate_for_ingest(lead: dict, task: dict) -> dict:
    """Normalizes an engine lead dictionary to match server-side CandidateSchema."""
    return {
        "pipeline_id": str(lead.get("_pipeline_id") or lead.get("pipeline_id") or "").strip() or None,
        "name": str(lead.get("name") or "Unknown Business").strip(),
        "query": str(lead.get("query") or task.get("niche") or "").strip(),
        "city": str(lead.get("city") or task.get("city") or "").strip(),
        "country": str(lead.get("country") or task.get("countryName") or task.get("country_name") or "United States").strip(),
        "country_code": str(lead.get("country_code") or task.get("countryCode") or task.get("country_code") or "US").strip(),
        "niche": str(lead.get("niche") or task.get("niche") or "").strip(),
        "region": str(lead.get("region") or task.get("region") or "").strip(),
        "address": str(lead.get("address") or "").strip(),
        "phone": str(lead.get("phone") or "").strip(),
        "email": str(lead.get("email") or "").strip(),
        "website": str(lead.get("website") or "").strip(),
        "instagram": str(lead.get("instagram") or "").strip(),
        "facebook": str(lead.get("facebook") or "").strip(),
        "linkedin": str(lead.get("linkedin") or "").strip(),
        "contact_form": str(lead.get("contact_form") or "").strip(),
        "maps_link": str(lead.get("maps_link") or lead.get("maps_url") or "").strip(),
        "rating": float(lead["rating"]) if lead.get("rating") is not None else None,
        "reviews": int(lead.get("reviews") or 0),
        "category": str(lead.get("category") or "").strip(),
        "categories": [
            str(c).strip()
            for c in (lead.get("categories") or [])
            if isinstance(c, str) and c.strip()
        ],
        "price_range": str(lead.get("price_range") or "").strip(),
        "has_photos": bool(lead.get("has_photos", False)),
        "has_popular_times": bool(lead.get("has_popular_times", False)),
        "owner_responds_to_reviews": bool(lead.get("owner_responds_to_reviews", False)),
        "is_google_verified": bool(lead.get("is_google_verified", False)),
        "multi_location": bool(lead.get("multi_location", False)),
        "closed": bool(lead.get("closed", False)),
        "ig_followers": int(lead["ig_followers"]) if lead.get("ig_followers") is not None else None,
        "ig_bio": str(lead.get("ig_bio") or "").strip(),
        "ig_activity": str(lead.get("ig_activity") or "").strip(),
        "ig_last_post_days": int(lead["ig_last_post_days"]) if lead.get("ig_last_post_days") is not None else None,
        "ig_legitimacy": float(lead.get("ig_legitimacy") or 0.0),
        "tech_stack": lead.get("tech_stack") if isinstance(lead.get("tech_stack"), dict) else {},
        "score": float(lead.get("score") or 0.0),
        "quality": str(lead.get("quality") or "").strip(),
        "tier": str(lead.get("tier") or "").strip(),
        "action": str(lead.get("action") or "").strip(),
        "fingerprints": list(lead.get("fingerprints") or []),
        "is_disqualified": bool(lead.get("is_disqualified", False)),
    }


class DesktopCoordinatorClient:
    """HTTP client communicating with the MAST Cloud coordination endpoints."""

    worker_id: str = ""
    auth_token: str = ""

    last_auth_error: bool = False
    last_heartbeat_fatal: bool = False
    last_ingest_error: Optional[str] = None
    last_complete_error: Optional[str] = None
    _last_token_mtime: float = 0.0
    max_scouts: Optional[int] = None

    def __init__(
        self,
        api_base_url: str,
        auth_token: str,
        worker_id: str,
        session: Any,
        max_scouts: Optional[int] = None,
    ):
        self.api_base_url = api_base_url.rstrip("/")
        self.auth_token = auth_token
        self.worker_id = worker_id
        self.session = session
        self.max_scouts = max_scouts
        self.last_auth_error = False
        self.last_heartbeat_fatal = False
        self.last_ingest_error = None
        self.last_complete_error = None
        self._last_token_mtime = 0.0

    def _get_token(self) -> str:
        """Dynamically retrieves the latest authentication token from disk or initial config."""
        try:
            token_path = get_desktop_data_dir() / "auth.token"
            if token_path.is_file():
                mtime = token_path.stat().st_mtime
                if mtime > self._last_token_mtime or not self.auth_token:
                    self._last_token_mtime = mtime
                    tok = token_path.read_text(encoding="utf-8").strip()
                    if tok and tok != self.auth_token:
                        self.auth_token = tok
                        self.last_auth_error = False
        except Exception as exc:
            log.debug("Could not read auth.token from disk: %s", exc)
        return self.auth_token

    def _get_active_plan(self) -> Optional[str]:
        """Dynamically retrieves preferred active discovery plan ID set by desktop host."""
        try:
            plan_path = get_desktop_data_dir() / "active_plan.txt"
            if plan_path.is_file():
                tok = plan_path.read_text(encoding="utf-8").strip()
                if tok:
                    return tok
        except Exception as exc:
            log.debug("Could not read active_plan.txt from disk: %s", exc)
        return None

    def _headers(self) -> Dict[str, str]:
        token = self._get_token()
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    async def claim_task(self, preferred_task_id: Optional[str] = None) -> Optional[dict]:
        token = self._get_token()
        if not token:
            log.error("claim_task aborted: No authentication token provided. A valid user JWT token is required.")
            return None

        url = f"{self.api_base_url}/v1/desktop/tasks/claim"
        payload: Dict[str, Any] = {"workerId": self.worker_id}
        if preferred_task_id:
            payload["preferredTaskId"] = preferred_task_id
        active_plan = self._get_active_plan()
        if active_plan:
            payload["preferredPlanId"] = active_plan
        if self.max_scouts is not None and self.max_scouts >= 1:
            payload["maxScouts"] = int(self.max_scouts)

        async with self.session.post(url, json=payload, headers=self._headers()) as resp:
            if resp.status == 200:
                self.last_auth_error = False
                self.last_rate_limit = False
                data = await resp.json()
                return data.get("task")
            if resp.status == 401:
                log.error("claim_task failed: Authentication rejected (401 Unauthorized). Provided token is invalid or expired.")
                self.last_auth_error = True
                return None
            if resp.status == 429:
                self.last_rate_limit = True
            error_text = await resp.text()
            log.warning("claim_task returned status %d: %s", resp.status, error_text)
            return None

    async def heartbeat(self, task_id: str, lease_token: str, metrics: Optional[dict] = None) -> bool:
        """Sends a heartbeat to renew the task lease. Returns True if renewed, False if failed."""
        url = f"{self.api_base_url}/v1/desktop/tasks/{task_id}/heartbeat"
        payload = {"leaseToken": lease_token}
        if metrics:
            payload["metrics"] = metrics

        try:
            async with self.session.post(url, json=payload, headers=self._headers()) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    if data.get("renewed") is False:
                        self.last_heartbeat_fatal = True
                        log.info("Heartbeat stopped by server for task %s (stopReason=%s)", task_id, data.get("stopReason"))
                        return False
                    self.last_heartbeat_fatal = False
                    return True
                if resp.status in (404, 409):
                    self.last_heartbeat_fatal = True
                    log.warning("Heartbeat rejected (status %d): lease expired or reassigned", resp.status)
                    return False
                if resp.status == 401:
                    self.last_heartbeat_fatal = True
                    log.warning("Heartbeat rejected (status 401): unauthorized")
                    return False
                self.last_heartbeat_fatal = False
                error_text = await resp.text()
                log.warning("Heartbeat unexpected status %d: %s", resp.status, error_text)
                return False
        except Exception as exc:
            self.last_heartbeat_fatal = False
            log.warning("Heartbeat request failed: %s", exc)
            return False

    async def ingest_batch(
        self,
        task_id: str,
        lease_token: str,
        batch_id: str,
        candidates: List[dict],
        max_retries: int = 3,
    ) -> Optional[dict]:
        url = f"{self.api_base_url}/v1/desktop/tasks/{task_id}/ingest"
        payload = {
            "leaseToken": lease_token,
            "batchId": batch_id,
            "candidates": candidates,
        }

        self.last_ingest_error = None
        for attempt in range(1, max_retries + 1):
            try:
                async with self.session.post(url, json=payload, headers=self._headers()) as resp:
                    if resp.status == 200:
                        self.last_ingest_error = None
                        return await resp.json()
                    error_text = await resp.text()
                    self.last_ingest_error = f"HTTP {resp.status}: {error_text.strip()}"
                    if resp.status in (404, 409):
                        log.error("Ingest rejected by server (status %d): %s", resp.status, error_text)
                        return None
                    if resp.status == 401:
                        log.error("Ingest authentication rejected (401 Unauthorized). Checking for refreshed token...")
                        old_tok = self.auth_token
                        new_tok = self._get_token()
                        if new_tok and new_tok != old_tok:
                            log.info("Refreshed token available. Retrying batch %s...", batch_id)
                            continue
                        self.last_auth_error = True
                        return None
                    log.warning("Ingest attempt %d returned %d: %s", attempt, resp.status, error_text)
            except Exception as exc:
                self.last_ingest_error = f"Network error: {type(exc).__name__}: {exc}"
                log.warning("Ingest attempt %d network error: %s", attempt, exc)

            if attempt < max_retries:
                await asyncio.sleep(attempt * 1.5)

        return None

    async def complete_task(
        self,
        task_id: str,
        lease_token: str,
        status: str,
        discovered: int = 0,
        accepted: int = 0,
        rejected: int = 0,
        duplicates: int = 0,
        exhausted: bool = False,
        completion_reason: str = "exhausted",
        termination_reason: Optional[str] = None,
        error: Optional[str] = None,
    ) -> bool:
        url = f"{self.api_base_url}/v1/desktop/tasks/{task_id}/complete"
        payload: Dict[str, Any] = {
            "leaseToken": lease_token,
            "status": status,
            "discovered": discovered,
            "accepted": accepted,
            "rejected": rejected,
            "duplicates": duplicates,
            "exhausted": exhausted,
            "completionReason": completion_reason,
        }
        if termination_reason:
            payload["terminationReason"] = termination_reason
        if error:
            payload["error"] = error

        self.last_complete_error = None
        try:
            async with self.session.post(url, json=payload, headers=self._headers()) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    log.info("Task %s completed: planDrained=%s", task_id, data.get("planDrained"))
                    return True
                error_text = await resp.text()
                self.last_complete_error = f"HTTP {resp.status}: {error_text.strip()}"
                log.error("complete_task failed (status %d): %s", resp.status, error_text)
                return False
        except Exception as exc:
            self.last_complete_error = f"Network error: {type(exc).__name__}: {exc}"
            log.error("complete_task request failed: %s", exc)
            return False


class DesktopWorker:
    """Orchestrates local discovery execution and cloud coordination."""

    def __init__(
        self,
        client: DesktopCoordinatorClient,
        batch_size: int = 5,
        heartbeat_interval_s: float = 15.0,
        concurrency: int = 1,
        engine_runner: Optional[Callable[..., AsyncIterator[dict]]] = None,
        ingest_concurrency: Optional[int] = None,
        warm_browser: Optional[bool] = None,
    ):
        self.client = client
        self.batch_size = max(1, batch_size)
        self.heartbeat_interval_s = heartbeat_interval_s
        self.concurrency = max(1, concurrency)
        raw_ingest_conc = (
            ingest_concurrency
            if ingest_concurrency is not None
            else int(os.environ.get("MAST_DESKTOP_INGEST_WORKERS", "4"))
        )
        self.ingest_concurrency = max(1, min(6, int(raw_ingest_conc)))
        if warm_browser is not None:
            self.warm_browser = bool(warm_browser)
        else:
            self.warm_browser = (
                os.environ.get("MAST_DESKTOP_WARM_BROWSER", "true").strip().lower()
                not in ("0", "false", "no")
            )
        try:
            if getattr(self.client, "max_scouts", None) is None:
                self.client.max_scouts = self.concurrency
        except Exception:
            pass
        self._engine_runner = engine_runner
        self._shutdown_event = asyncio.Event()
        self._active_tasks: Dict[str, asyncio.Event] = {}
        self._plan_tasks: Dict[str, set[str]] = {}
        self._slot_sessions: Dict[int, Any] = {}
        self._known_place_ids: set[str] = set()
        self._plan_seen_place_ids: Dict[str, set[str]] = {}
        self._idle_backoff_until: float = 0.0
        self.last_task_ingest_stats: Dict[str, Any] = {}
        self._resource_coordinator = LocalResourceCoordinator()

    async def execute_task(
        self,
        task: dict,
        task_abort: Optional[asyncio.Event] = None,
        browser_session: Any = None,
    ) -> bool:
        task_id = task["id"]
        lease_token = task["leaseToken"]
        plan_id = task.get("planId")
        niche = task.get("niche") or "general"
        city = task.get("city") or ""
        country_code = task.get("countryCode") or "US"
        candidate_budget = int(task.get("candidateBudget") or 20)
        channels = task.get("channels") or []

        # Localized search query matching cloud GoogleMapsSearchGenerator:
        # e.g. "Coffee Shop in Lincoln Square, Chicago"
        search_query = task.get("queryString") or task.get("query")
        if not search_query:
            area = task.get("area") or task.get("areaLabel")
            if area:
                search_query = f"{niche} in {area}, {city}"
            else:
                search_query = f"{niche} in {city}" if city else niche

        # Forward ONLY lead-only channels (website, phone) to discovery_only engine,
        # exactly matching cloud's engineRequiredChannels(channels).
        # email/instagram are never pruned at discovery time because enrichment satisfies them.
        engine_required_channels = [c for c in channels if c in ("website", "phone")]

        log.info(
            "Executing task %s: query=%r niche=%r city=%r budget=%d channels=%s",
            task_id, search_query, niche, city, candidate_budget, channels,
        )

        metrics = {"discovered": 0, "accepted": 0, "rejected": 0, "duplicates": 0}
        stop_heartbeat = asyncio.Event()
        if task_abort is None:
            task_abort = asyncio.Event()

        task_shutdown_event = threading.Event()
        if self._engine_runner is None:
            try:
                self._resource_coordinator.register_discovery_task(task_id)
            except Exception:
                pass

        # Background heartbeat loop
        consecutive_net_failures = 0

        async def _heartbeat_worker():
            nonlocal consecutive_net_failures
            while not stop_heartbeat.is_set() and not task_abort.is_set():
                try:
                    await asyncio.sleep(self.heartbeat_interval_s)
                except asyncio.CancelledError:
                    break
                if stop_heartbeat.is_set() or task_abort.is_set():
                    break
                if self._engine_runner is None:
                    try:
                        self._resource_coordinator.heartbeat_discovery_task(task_id)
                    except Exception:
                        pass
                ok = await self.client.heartbeat(task_id, lease_token, metrics=metrics)
                if not ok:
                    is_fatal = getattr(self.client, "last_heartbeat_fatal", True)
                    # If explicitly non-fatal (transient network glitch), allow up to 3 retries
                    if is_fatal is False:
                        consecutive_net_failures += 1
                        log.warning(
                            "Heartbeat network attempt (%d/3) failed for task %s; retaining lease",
                            consecutive_net_failures,
                            task_id,
                        )
                        if consecutive_net_failures < 3:
                            continue
                    log.warning("Heartbeat failed or lease expired/cancelled for task %s; aborting task", task_id)
                    task_abort.set()
                    task_shutdown_event.set()
                    break
                else:
                    consecutive_net_failures = 0

        hb_task = asyncio.create_task(_heartbeat_worker())

        task_start_time = time.monotonic()
        max_task_duration_s = float(os.environ.get("MAST_MAX_TASK_DURATION_S", "300.0"))
        zero_yield_max_duration_s = float(os.environ.get("MAST_ZERO_YIELD_TASK_DURATION_S", "45.0"))
        stale_yield_max_duration_s = float(os.environ.get("MAST_STALE_YIELD_TASK_DURATION_S", "45.0"))
        batch_index = 0
        exhausted = False
        termination_reason = "SUCCESS_TARGET_REACHED"
        task_status = "completed"
        task_error: Optional[str] = None

        # Cooperative cancellation watcher: immediately signals task_shutdown_event
        # so service.run_query and GoogleMapsProvider abort active Playwright scraper
        async def _abort_watcher():
            nonlocal exhausted, termination_reason
            last_accepted_count = 0
            last_accepted_time = task_start_time
            last_discovered_count = 0
            last_discovered_time = task_start_time
            zero_accepted_active_limit_s = max(180.0, zero_yield_max_duration_s * 2.5)
            while not stop_heartbeat.is_set():
                if task_abort.is_set() or self._shutdown_event.is_set():
                    task_shutdown_event.set()
                    break
                now_mono = time.monotonic()
                if metrics["accepted"] > last_accepted_count:
                    last_accepted_count = metrics["accepted"]
                    last_accepted_time = now_mono
                if metrics["discovered"] > last_discovered_count:
                    last_discovered_count = metrics["discovered"]
                    last_discovered_time = now_mono
                elapsed_task_s = now_mono - task_start_time
                stale_elapsed_s = now_mono - last_accepted_time
                stale_discovered_s = now_mono - last_discovered_time
                # Only apply the short zero_yield_max_duration_s cutoff when the area
                # has discovered 0 candidates (genuinely empty/stuck) or stopped
                # discovering new candidates for that duration. Do NOT kill an area
                # mid-streak while cards are actively streaming and batches are enriching.
                zero_yield_timed_out = (
                    metrics["accepted"] == 0
                    and (
                        (metrics["discovered"] == 0 and elapsed_task_s > zero_yield_max_duration_s)
                        or (metrics["discovered"] > 0 and stale_discovered_s > zero_yield_max_duration_s)
                        or elapsed_task_s > zero_accepted_active_limit_s
                    )
                )
                if (
                    elapsed_task_s > max_task_duration_s
                    or zero_yield_timed_out
                    or (metrics["accepted"] > 0 and stale_elapsed_s > stale_yield_max_duration_s)
                ):
                    log.warning(
                        "Task %s reached duration/stale limit (elapsed=%.1fs, stale=%.1fs, stale_disc=%.1fs, discovered=%d, accepted=%d); aborting area to advance scout",
                        task_id,
                        elapsed_task_s,
                        stale_elapsed_s,
                        stale_discovered_s,
                        metrics["discovered"],
                        metrics["accepted"],
                    )
                    exhausted = True
                    termination_reason = "SUCCESS_EXHAUSTED"
                    task_abort.set()
                    task_shutdown_event.set()
                    break
                try:
                    await asyncio.sleep(0.2)
                except asyncio.CancelledError:
                    break

        abort_task = asyncio.create_task(_abort_watcher())

        # Resolve engine runner
        runner = self._engine_runner
        if runner is None:
            if os.environ.get("MAST_MOCK_DISCOVERY") == "1":
                async def _mock_query(**kwargs):
                    target = min(kwargs.get("deliver_target", 2), 2)
                    s_event = kwargs.get("shutdown_event")
                    log.info("Running controlled mock discovery (target=%d)", target)
                    for i in range(target):
                        if s_event and s_event.is_set():
                            break
                        await asyncio.sleep(0.3)
                        yield {
                            "name": f"Controlled Desktop Lead {i + 1}",
                            "city": kwargs.get("city", "TestCity"),
                            "country": "United States",
                            "country_code": kwargs.get("country", "US"),
                            "query": kwargs.get("query", "test"),
                            "niche": kwargs.get("query", "test"),
                            "address": f"{100 + i} Test St, TestCity, US",
                            "phone": f"+1555555010{i}",
                            "website": f"https://test-controlled-discovery-{i}.example.com",
                            "maps_link": f"https://www.google.com/maps/place/controlled-lead-{i + 1}",
                            "rating": 4.5,
                            "reviews": 10,
                            "_pipeline_id": f"mock-pipe-{i + 1}",
                        }
                runner = _mock_query
            else:
                from service import run_query
                runner = run_query

        attempt_nonce = uuid.uuid4().hex[:8]

        data_dir = get_desktop_data_dir()
        db_path = str(data_dir / "cache" / f"discovery-task-{task_id}.db")
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)

        # Task-scoped Place ID sets: strictly isolated per execute_task invocation
        # to prevent state leaking across tasks, tenants, or concurrent executions.
        task_known_place_ids: set[str] = set()
        task_seen_place_ids: set[str] = set()

        incoming_pids = task.get("knownPlaceIds") or []
        if incoming_pids:
            for raw_pid in incoming_pids:
                if raw_pid and isinstance(raw_pid, str):
                    task_known_place_ids.add(raw_pid.strip())

        plan_seen_set: Optional[set[str]] = None
        if plan_id:
            if len(self._plan_seen_place_ids) > 16 and plan_id not in self._plan_seen_place_ids:
                self._plan_seen_place_ids.clear()
            plan_seen_set = self._plan_seen_place_ids.setdefault(str(plan_id), set())
            task_known_place_ids.update(plan_seen_set)

        task_active_filter_pids: set[str] = set(task_known_place_ids)

        try:
            query_params: Dict[str, Any] = {
                "query": search_query,
                "city": city,
                "country": country_code,
                "niche": niche,
                "region": task.get("region") or "",
                "required_channels": engine_required_channels if engine_required_channels else None,
                "deliver_target": candidate_budget,
                "max_results": candidate_budget,
                "db_path": db_path,
                "discovery_only": True,
                "require_viability": False,
                "area": task.get("area") or "",
                "shutdown_event": task_shutdown_event,
                "known_place_ids": task_active_filter_pids,
            }
            if browser_session is not None:
                try:
                    import inspect
                    sig = inspect.signature(runner)
                    if "browser_session" in sig.parameters or any(
                        p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
                    ):
                        query_params["browser_session"] = browser_session
                except Exception:
                    pass

            # Bounded async queue decouples discovery scraping from gateway ingestion.
            # Scraper produces ahead into the queue while bounded concurrent ingest
            # workers send batches over network.
            candidate_queue: asyncio.Queue[Optional[dict]] = asyncio.Queue(maxsize=30)
            consumer_task: Optional[asyncio.Task] = None
            ingest_telemetry: Dict[str, Any] = {
                "ingest_concurrency": self.ingest_concurrency,
                "max_in_flight": 0,
                "batches_sent": 0,
                "ingest_latencies_ms": [],
                "max_queue_depth": 0,
                "producer_wait_ms": 0.0,
            }

            async def _discovery_producer():
                try:
                    async for raw_lead in runner(**query_params):
                        if (
                            self._shutdown_event.is_set()
                            or task_abort.is_set()
                            or task_shutdown_event.is_set()
                            or (consumer_task is not None and consumer_task.done())
                        ):
                            log.info("Task %s producer observed cancellation, shutdown, or consumer termination", task_id)
                            break
                        metrics["discovered"] += 1
                        link = raw_lead.get("maps_link") or ""
                        if link:
                            pid_m = re.search(r"!1s(0x[a-f0-9]+:0x[a-f0-9]+)", link, re.I)
                            if pid_m:
                                cand_hex = pid_m.group(1)
                                task_seen_place_ids.add(cand_hex)
                                task_active_filter_pids.add(cand_hex)
                                if plan_seen_set is not None:
                                    plan_seen_set.add(cand_hex)
                            chij_m = re.search(r"(ChIJ[\w\-]+)", link, re.I)
                            if chij_m:
                                cand_chij = chij_m.group(1)
                                task_seen_place_ids.add(cand_chij)
                                task_active_filter_pids.add(cand_chij)
                                if plan_seen_set is not None:
                                    plan_seen_set.add(cand_chij)
                        normalized = normalize_candidate_for_ingest(raw_lead, task)
                        t_put0 = time.monotonic()
                        while not (
                            self._shutdown_event.is_set()
                            or task_abort.is_set()
                            or task_shutdown_event.is_set()
                            or (consumer_task is not None and consumer_task.done())
                        ):
                            try:
                                await asyncio.wait_for(candidate_queue.put(normalized), timeout=0.2)
                                q_sz = candidate_queue.qsize()
                                if q_sz > ingest_telemetry["max_queue_depth"]:
                                    ingest_telemetry["max_queue_depth"] = q_sz
                                break
                            except asyncio.TimeoutError:
                                continue
                        ingest_telemetry["producer_wait_ms"] += (time.monotonic() - t_put0) * 1000.0
                        if metrics["discovered"] >= candidate_budget:
                            log.info("Task %s reached candidate budget %d discovered", task_id, candidate_budget)
                            break
                except Exception as exc:
                    log.exception("Discovery runner exception in task %s: %s", task_id, exc)
                    task_abort.set()
                    task_shutdown_event.set()
                    raise
                finally:
                    # Signal completion to consumer safely with bounded retry
                    for _ in range(5):
                        if (
                            self._shutdown_event.is_set()
                            or (consumer_task is not None and consumer_task.done())
                        ):
                            break
                        try:
                            await asyncio.wait_for(candidate_queue.put(None), timeout=0.2)
                            break
                        except (asyncio.TimeoutError, asyncio.CancelledError):
                            continue

            MAX_BATCH_LATENCY_S = 1.5
            max_consecutive_duplicates = int(os.environ.get("MAST_MAX_CONSECUTIVE_DUPLICATES", "4"))
            max_zero_yield_rejections = int(os.environ.get("MAST_MAX_ZERO_YIELD_REJECTIONS", "8"))
            max_consecutive_rejections = int(os.environ.get("MAST_MAX_CONSECUTIVE_REJECTIONS", "10"))
            consecutive_duplicates = 0
            consecutive_rejections = 0

            async def _ingest_consumer():
                nonlocal batch_index, exhausted, termination_reason, task_status, task_error, consecutive_duplicates, consecutive_rejections
                batch_buffer: List[dict] = []
                last_flush_time = time.monotonic()
                consumed = 0
                ingest_sem = asyncio.Semaphore(self.ingest_concurrency)
                in_flight: set[asyncio.Task] = set()
                in_flight_active = 0
                stop_dispatching = False

                async def _send_batch_worker(b_id: str, to_send: List[dict]) -> None:
                    nonlocal exhausted, termination_reason, task_status, task_error
                    nonlocal consecutive_duplicates, consecutive_rejections, in_flight_active, stop_dispatching
                    in_flight_active += 1
                    if in_flight_active > ingest_telemetry["max_in_flight"]:
                        ingest_telemetry["max_in_flight"] = in_flight_active
                    t_ing0 = time.monotonic()
                    try:
                        res = await self.client.ingest_batch(task_id, lease_token, b_id, to_send)
                        ingest_telemetry["batches_sent"] += 1
                        ingest_telemetry["ingest_latencies_ms"].append(
                            round((time.monotonic() - t_ing0) * 1000.0, 2)
                        )
                        if res is not None:
                            accepted_count = res.get("accepted", 0)
                            duplicate_count = res.get("duplicates", 0)
                            rejected_count = res.get("rejected", 0)
                            metrics["accepted"] += accepted_count
                            metrics["duplicates"] += duplicate_count
                            metrics["rejected"] += rejected_count

                            if accepted_count > 0:
                                consecutive_duplicates = 0
                                consecutive_rejections = 0
                            else:
                                if duplicate_count > 0:
                                    consecutive_duplicates += duplicate_count
                                if rejected_count > 0:
                                    consecutive_rejections += rejected_count

                            if res.get("planTargetReached") or res.get("limitReached"):
                                log.info("Parent plan target reached or limit reached for task %s. Stopping execution.", task_id)
                                termination_reason = "PLAN_TARGET_REACHED"
                                stop_dispatching = True
                                task_abort.set()
                                task_shutdown_event.set()
                                if plan_id and plan_id in self._plan_tasks:
                                    for sib_id in list(self._plan_tasks[plan_id]):
                                        if sib_id in self._active_tasks:
                                            self._active_tasks[sib_id].set()
                                return

                            if max_consecutive_duplicates > 0 and consecutive_duplicates >= max_consecutive_duplicates:
                                log.info(
                                    "Task %s reached %d consecutive duplicates (area saturation detected). Fast-advancing to next area.",
                                    task_id,
                                    consecutive_duplicates,
                                )
                                exhausted = True
                                termination_reason = "SUCCESS_EXHAUSTED"
                                stop_dispatching = True
                                task_abort.set()
                                task_shutdown_event.set()
                                return

                            if max_zero_yield_rejections > 0 and metrics["accepted"] == 0 and consecutive_rejections >= max_zero_yield_rejections:
                                log.info(
                                    "Task %s reached %d consecutive rejections with 0 accepted leads (low-yield area detected). Fast-advancing to next area.",
                                    task_id,
                                    consecutive_rejections,
                                )
                                exhausted = True
                                termination_reason = "SUCCESS_EXHAUSTED"
                                stop_dispatching = True
                                task_abort.set()
                                task_shutdown_event.set()
                                return

                            if max_consecutive_rejections > 0 and consecutive_rejections >= max_consecutive_rejections:
                                log.info(
                                    "Task %s reached %d consecutive rejections (area dried up). Fast-advancing to next area.",
                                    task_id,
                                    consecutive_rejections,
                                )
                                exhausted = True
                                termination_reason = "SUCCESS_EXHAUSTED"
                                stop_dispatching = True
                                task_abort.set()
                                task_shutdown_event.set()
                                return
                        else:
                            raw_err = getattr(self.client, "last_ingest_error", None)
                            ingest_err = raw_err if isinstance(raw_err, str) and raw_err else f"Ingestion failed for batch {b_id}"
                            log.error("Ingest failed for batch %s of task %s: %s. Aborting task.", b_id, task_id, ingest_err)
                            task_status = "failed"
                            task_error = ingest_err
                            termination_reason = "FAILURE_INGESTION"
                            stop_dispatching = True
                            task_abort.set()
                            task_shutdown_event.set()
                    finally:
                        in_flight_active -= 1
                        ingest_sem.release()

                async def _dispatch_current_buffer() -> bool:
                    nonlocal batch_index, last_flush_time
                    if not batch_buffer:
                        return True
                    if stop_dispatching or task_status == "failed":
                        return False
                    # Bounded concurrency backpressure: wait for an available ingest slot
                    await ingest_sem.acquire()
                    if stop_dispatching or task_status == "failed" or self._shutdown_event.is_set():
                        ingest_sem.release()
                        return False
                    batch_index += 1
                    batch_id = f"{task_id}-{attempt_nonce}-{batch_index}"
                    to_send = list(batch_buffer)
                    batch_buffer.clear()
                    last_flush_time = time.monotonic()

                    t = asyncio.create_task(_send_batch_worker(batch_id, to_send))
                    in_flight.add(t)
                    t.add_done_callback(in_flight.discard)
                    # Yield once so fast/synchronous mock responses and error signals
                    # surface before dispatching additional batches unnecessarily.
                    await asyncio.sleep(0)
                    return not stop_dispatching and task_status != "failed"

                try:
                    while True:
                        if stop_dispatching or self._shutdown_event.is_set() or task_abort.is_set() or task_shutdown_event.is_set():
                            log.info("Task %s ingest consumer observed cancellation or shutdown", task_id)
                            if termination_reason == "SUCCESS_TARGET_REACHED" and not exhausted:
                                termination_reason = "CANCELLED"
                            break

                        try:
                            candidate = await asyncio.wait_for(candidate_queue.get(), timeout=0.2)
                        except asyncio.TimeoutError:
                            if len(batch_buffer) > 0 and (time.monotonic() - last_flush_time >= MAX_BATCH_LATENCY_S):
                                ok = await _dispatch_current_buffer()
                                if not ok:
                                    break
                            continue

                        if candidate is None:
                            # Discovery stream completed
                            if self._shutdown_event.is_set() or task_abort.is_set() or task_shutdown_event.is_set():
                                if termination_reason not in ("FAILURE_INGESTION", "PLAN_TARGET_REACHED") and metrics["accepted"] < candidate_budget:
                                    termination_reason = "CANCELLED"
                            break

                        consumed += 1
                        batch_buffer.append(candidate)

                        # Flush criteria:
                        # 1. Immediate first lead (batch_index == 0) for lowest TTFL
                        # 2. Batch size reached (batch_size >= 5)
                        # 3. Candidate budget reached
                        should_flush = (
                            (batch_index == 0 and len(batch_buffer) >= 1)
                            or len(batch_buffer) >= self.batch_size
                            or (consumed >= candidate_budget)
                            or (metrics["accepted"] + len(batch_buffer) >= candidate_budget)
                        )

                        if should_flush:
                            ok = await _dispatch_current_buffer()
                            if not ok:
                                break

                        if metrics["accepted"] >= candidate_budget or consumed >= candidate_budget:
                            log.info(
                                "Task %s reached candidate budget %d (accepted=%d, discovered=%d)",
                                task_id,
                                candidate_budget,
                                metrics["accepted"],
                                metrics["discovered"],
                            )
                            termination_reason = "SUCCESS_TARGET_REACHED"
                            task_abort.set()
                            task_shutdown_event.set()
                            break

                    # Flush remaining buffered candidates on normal completion only
                    if batch_buffer and not (stop_dispatching or self._shutdown_event.is_set() or task_abort.is_set() or task_shutdown_event.is_set()) and task_status != "failed":
                        await _dispatch_current_buffer()
                finally:
                    # Drain every in-flight batch before completing the task so no
                    # already-dispatched candidates are dropped or orphaned.
                    if in_flight:
                        await asyncio.gather(*list(in_flight), return_exceptions=True)

                if metrics["accepted"] < candidate_budget and metrics["discovered"] < candidate_budget and not (self._shutdown_event.is_set() or task_abort.is_set() or task_shutdown_event.is_set()) and task_status != "failed":
                    exhausted = True
                    termination_reason = "SUCCESS_EXHAUSTED"

                latencies = ingest_telemetry["ingest_latencies_ms"]
                self.last_task_ingest_stats = {
                    "task_id": task_id,
                    "ingest_concurrency": ingest_telemetry["ingest_concurrency"],
                    "max_in_flight": ingest_telemetry["max_in_flight"],
                    "batches_sent": ingest_telemetry["batches_sent"],
                    "avg_ingest_ms": round(sum(latencies) / len(latencies), 2) if latencies else 0.0,
                    "max_queue_depth": ingest_telemetry["max_queue_depth"],
                    "producer_wait_ms": round(ingest_telemetry["producer_wait_ms"], 2),
                }

            consumer_task = asyncio.create_task(_ingest_consumer())
            producer_task = asyncio.create_task(_discovery_producer())

            try:
                await asyncio.gather(producer_task, consumer_task)
            finally:
                if not producer_task.done():
                    producer_task.cancel()
                if not consumer_task.done():
                    consumer_task.cancel()
                try:
                    await asyncio.gather(producer_task, consumer_task, return_exceptions=True)
                except Exception:
                    pass

            if (self._shutdown_event.is_set() or task_abort.is_set() or task_shutdown_event.is_set()) and termination_reason not in ("FAILURE_INGESTION", "PLAN_TARGET_REACHED", "SUCCESS_EXHAUSTED") and metrics["accepted"] < candidate_budget and metrics["discovered"] < candidate_budget:
                termination_reason = "CANCELLED"

        except Exception as exc:
            if (
                isinstance(exc, DiscoveryFailure)
                and (task_abort.is_set() or task_shutdown_event.is_set() or self._shutdown_event.is_set())
                and termination_reason in ("SUCCESS_EXHAUSTED", "PLAN_TARGET_REACHED")
            ):
                log.info(
                    "Task %s cleanly completed cooperative fast-advance (%s) despite producer cancellation signal",
                    task_id,
                    termination_reason,
                )
                task_status = "completed"
                exhausted = True
            else:
                log.exception("Engine failure during task %s: %s", task_id, exc)
                task_status = "failed"
                exc_type = type(exc).__name__
                task_error = f"{exc_type}: {exc}" if str(exc) else exc_type
                termination_reason = f"FAILURE_{exc_type.upper()}"
        finally:
            if self._engine_runner is None:
                try:
                    self._resource_coordinator.unregister_discovery_task(task_id)
                except Exception:
                    pass
            stop_heartbeat.set()
            task_shutdown_event.set()
            hb_task.cancel()
            abort_task.cancel()
            try:
                await asyncio.gather(hb_task, abort_task, return_exceptions=True)
            except Exception:
                pass

            # Clean up task-specific SQLite cache files to save RAM and disk space
            try:
                db_parent = Path(db_path).parent
                db_name = Path(db_path).name
                for p in db_parent.glob(f"{db_name}*"):
                    try:
                        p.unlink(missing_ok=True)
                    except Exception:
                        pass
            except Exception:
                pass

            # Explicit cleanup of task-scoped Place ID sets
            task_known_place_ids.clear()
            task_seen_place_ids.clear()
            task_active_filter_pids.clear()

            if task_status == "failed":
                completion_reason = "failed"
            elif metrics["accepted"] >= candidate_budget or metrics["discovered"] >= candidate_budget:
                completion_reason = "target_reached"
            elif termination_reason == "SUCCESS_EXHAUSTED" or exhausted:
                completion_reason = "exhausted"
                exhausted = True
            elif task_abort.is_set():
                completion_reason = "cancelled"
            else:
                completion_reason = "exhausted"

            await self.client.complete_task(
                task_id=task_id,
                lease_token=lease_token,
                status=task_status,
                discovered=metrics["discovered"],
                accepted=metrics["accepted"],
                rejected=metrics["rejected"],
                duplicates=metrics["duplicates"],
                exhausted=exhausted,
                completion_reason=completion_reason,
                termination_reason=termination_reason,
                error=task_error,
            )

        return task_status == "completed"

    async def _worker_slot_loop(self, slot_index: int, poll_interval_s: float, once: bool) -> None:
        log.info("Desktop scout slot %d started", slot_index + 1)
        slot_session = None
        if (
            self.warm_browser
            and not once
            and self._engine_runner is None
            and os.environ.get("MAST_MOCK_DISCOVERY") != "1"
        ):
            try:
                from scraper.maps_scraper import ScoutBrowserSession

                slot_session = ScoutBrowserSession(slot_id=f"desktop-slot-{slot_index + 1}")
                self._slot_sessions[slot_index] = slot_session
            except Exception as sess_err:
                log.warning("Could not initialize warm browser session for slot %d: %s", slot_index + 1, sess_err)
                slot_session = None
        if slot_index > 0 and not once:
            await asyncio.sleep(min(2.0, slot_index * 0.02))
        try:
            while not self._shutdown_event.is_set():
                try:
                    if not once:
                        now_mono = time.monotonic()
                        if now_mono < self._idle_backoff_until:
                            jitter = (slot_index % 15) * 0.02 if self.concurrency > 1 else 0.0
                            await asyncio.sleep((self._idle_backoff_until - now_mono) + jitter)
                            if self._shutdown_event.is_set():
                                break
                        # Shared local resource protection: if a local deep audit holds the
                        # exclusive browser slot, pause claiming new Playwright discovery tasks
                        # (for secondary slots or when deep audit is running) so PC RAM stays safe.
                        if self._engine_runner is None:
                            try:
                                if self._resource_coordinator.is_deep_audit_active():
                                    await asyncio.sleep(1.0)
                                    continue
                            except Exception:
                                pass
                    task = await self.client.claim_task()
                    if task:
                        self._idle_backoff_until = 0.0
                        task_id = task.get("id")
                        plan_id = task.get("planId")
                        task_abort = asyncio.Event()
                        if task_id:
                            self._active_tasks[task_id] = task_abort
                        if plan_id and task_id:
                            self._plan_tasks.setdefault(plan_id, set()).add(task_id)

                        try:
                            await self.execute_task(
                                task,
                                task_abort=task_abort,
                                browser_session=slot_session,
                            )
                        finally:
                            if task_id:
                                self._active_tasks.pop(task_id, None)
                            if plan_id and task_id and plan_id in self._plan_tasks:
                                self._plan_tasks[plan_id].discard(task_id)

                        if once:
                            log.info("Desktop scout slot %d completed single task mode (--once), exiting.", slot_index + 1)
                            break
                    else:
                        if once:
                            log.info("Desktop scout slot %d found no task in single task mode (--once), exiting.", slot_index + 1)
                            break
                        if getattr(self.client, "last_auth_error", False):
                            # Avoid aggressive polling when unauthenticated; back off until token refreshes
                            delay = min(poll_interval_s * 4, 30.0)
                        elif getattr(self.client, "last_rate_limit", False):
                            # Back off on 429 rate limit
                            delay = min(max(poll_interval_s * 3, 3.0), 10.0)
                        else:
                            active_plan = self.client._get_active_plan() if hasattr(self.client, "_get_active_plan") else None
                            delay = min(1.5, poll_interval_s) if active_plan else poll_interval_s
                        self._idle_backoff_until = max(self._idle_backoff_until, time.monotonic() + delay)
                        jitter = (slot_index % 15) * 0.02 if self.concurrency > 1 else 0.0
                        await asyncio.sleep(delay + jitter)
                except asyncio.CancelledError:
                    break
                except Exception as exc:
                    log.warning("Unexpected error in scout slot %d: %s", slot_index + 1, exc)
                    if once:
                        break
                    await asyncio.sleep(poll_interval_s)
        finally:
            if slot_session is not None:
                try:
                    slot_session.close()
                except Exception:
                    pass
                self._slot_sessions.pop(slot_index, None)

    async def run_loop(self, poll_interval_s: float = 5.0, once: bool = False) -> None:
        """Main polling loop claiming and executing discovery tasks across concurrent scout slots."""
        if hasattr(self.client, "_get_token"):
            try:
                self.client._get_token()
            except Exception:
                pass
        if not getattr(self.client, "auth_token", None):
            log.error("Desktop worker cannot run: No user authentication token provided (--auth-token or MAST_AUTH_TOKEN).")
            return

        log.info(
            "Desktop worker loop started (worker_id=%s, concurrency=%d, once=%s)",
            self.client.worker_id,
            self.concurrency,
            once,
        )

        if once:
            await self._worker_slot_loop(0, poll_interval_s=poll_interval_s, once=True)
            return

        slots = [
            asyncio.create_task(
                self._worker_slot_loop(i, poll_interval_s=poll_interval_s, once=False),
                name=f"desktop-scout-slot-{i + 1}",
            )
            for i in range(self.concurrency)
        ]

        try:
            await asyncio.gather(*slots)
        except asyncio.CancelledError:
            for s in slots:
                s.cancel()
            await asyncio.gather(*slots, return_exceptions=True)


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="MAST Desktop Discovery Worker")
    p.add_argument("--api-url", default=os.environ.get("MAST_API_URL", "http://localhost:3000"),
                   help="MAST Cloud API Base URL (default: http://localhost:3000)")
    p.add_argument("--auth-token", default=os.environ.get("MAST_AUTH_TOKEN", ""),
                   help="MAST User JWT Bearer Token")
    p.add_argument("--worker-id", default="",
                   help="Unique worker identifier (defaults to desktop-<hostname>-<shortid>)")
    p.add_argument("--batch-size", type=int, default=int(os.environ.get("MAST_DESKTOP_BATCH_SIZE", "8")),
                   help="Batch size for lead ingestion (default: 8)")
    p.add_argument("--concurrency", default=os.environ.get("MAST_DESKTOP_CONCURRENCY", "auto"),
                   help="Maximum concurrent scout tasks ('auto' sizes from available PC RAM, or an explicit integer)")
    p.add_argument("--poll-interval", type=float, default=5.0,
                   help="Polling interval when idle in seconds (default: 5.0)")
    p.add_argument("--heartbeat-interval", type=float, default=15.0,
                   help="Heartbeat renewal interval in seconds (default: 15.0)")
    p.add_argument("--once", action="store_true",
                   help="Run at most one task and exit")
    p.add_argument("--skip-browser-check", action="store_true",
                   help="Skip automatic Chromium provisioning check (for dry-run/testing)")
    p.add_argument("--test-browser", action="store_true",
                   help="Test launching and closing Chromium via Playwright, then exit")
    p.add_argument("--test-engine", action="store_true",
                   help="Test importing and verifying discovery engine (service.run_query), then exit")
    p.add_argument("--find-owner-stdin", action="store_true",
                   help="Read JSON array/object of businesses from stdin, run local owner finder, print JSON results, and exit")
    p.add_argument("--deep-audit-stdin", action="store_true",
                   help="Read a single lead JSON object from stdin, run local deep audit inspection, print JSON result, and exit")
    p.add_argument("--deep-audit-daemon", action="store_true",
                   help="Run persistent sequential deep-audit JSON-lines daemon over stdin/stdout, reusing one warm Chromium browser")
    return p


async def run_browser_test(browsers_path: str) -> int:
    log.info("Testing Playwright Chromium launch from %s...", browsers_path)
    from playwright.async_api import async_playwright
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page()
        await page.goto("about:blank")
        content = await page.evaluate("() => document.title || 'OK'")
        log.info("Browser launch and execution verified! Evaluated title: %s", content)
        await browser.close()
    log.info("Playwright Chromium browser closed cleanly.")
    return 0


async def run_local_owner_finder_stdin() -> int:
    """Read lead payload(s) from stdin, run enrichment.owner_finder locally, and emit ASCII-safe JSON."""
    raw = sys.stdin.read().strip()
    if not raw:
        print(json.dumps({"results": []}))
        return 0

    try:
        setup_playwright_browsers_path(provision_if_missing=False)
    except Exception:
        pass

    parsed = json.loads(raw)
    items = parsed if isinstance(parsed, list) else (parsed.get("leads") if isinstance(parsed, dict) and isinstance(parsed.get("leads"), list) else [parsed])

    from enrichment.owner_finder import find_business_owner

    sem = asyncio.Semaphore(10)

    async def _one(entry: Any) -> dict[str, Any]:
        if not isinstance(entry, dict):
            return {"leadId": None, "ownerProfile": None, "error": "Invalid lead payload"}
        lead_id = entry.get("leadId") if "leadId" in entry else entry.get("id")
        async with sem:
            try:
                profile = await asyncio.wait_for(
                    find_business_owner({
                        "business_name": entry.get("business_name") or entry.get("businessName") or "",
                        "website": entry.get("website") or "",
                        "location": entry.get("location") or "",
                        "instagram": entry.get("instagram") or entry.get("instagram_handle") or entry.get("instagramHandle") or "",
                        "ig_bio": entry.get("ig_bio") or entry.get("igBio") or "",
                        "phone": entry.get("phone") or "",
                        "email": entry.get("email") or "",
                        "owner_reply_names": entry.get("owner_reply_names") or entry.get("ownerReplyNames") or [],
                        "include_snippets": True,
                    }),
                    timeout=25.0,
                )
                desktop_ctx = profile.pop("_desktopContext", None) if isinstance(profile, dict) else None
                out_entry: dict[str, Any] = {"leadId": lead_id, "ownerProfile": profile}
                if desktop_ctx:
                    out_entry["desktopContext"] = desktop_ctx
                return out_entry
            except asyncio.TimeoutError:
                return {"leadId": lead_id, "ownerProfile": None, "error": "timeout"}
            except Exception as exc:
                return {"leadId": lead_id, "ownerProfile": None, "error": str(exc)}

    results = await asyncio.gather(*[_one(it) for it in items])
    sys.stdout.write(json.dumps({"results": results}, ensure_ascii=True) + "\n")
    sys.stdout.flush()
    return 0


async def run_local_deep_audit_stdin() -> int:
    """Read one lead payload from stdin, run local deep audit inspection, emit stage progress + final JSON."""
    raw = sys.stdin.read().strip()
    if not raw:
        sys.stdout.write(json.dumps({"type": "result", "ok": False, "error": "Empty deep audit input"}) + "\n")
        sys.stdout.flush()
        return 1

    try:
        setup_playwright_browsers_path(provision_if_missing=True)
    except Exception as exc:
        sys.stdout.write(json.dumps({"type": "result", "ok": False, "error": str(exc)}) + "\n")
        sys.stdout.flush()
        return 1

    payload = json.loads(raw)
    from deep_audit import DeepAuditBrowserSession, inspect_business_deep

    session = DeepAuditBrowserSession()
    req_id = payload.get("requestId")

    async def _on_stage(stage: str, detail: str) -> None:
        sys.stdout.write(json.dumps({
            "type": "progress",
            "requestId": req_id,
            "stage": stage,
            "detail": detail,
        }, ensure_ascii=True) + "\n")
        sys.stdout.flush()

    try:
        evidence = await inspect_business_deep(
            payload,
            browser_session=session,
            on_stage=_on_stage,
        )
        sys.stdout.write(json.dumps({
            "type": "result",
            "requestId": req_id,
            "ok": True,
            "evidence": evidence,
        }, ensure_ascii=True) + "\n")
        sys.stdout.flush()
        return 0
    except Exception as exc:
        sys.stdout.write(json.dumps({
            "type": "result",
            "requestId": req_id,
            "ok": False,
            "error": str(exc),
        }, ensure_ascii=True) + "\n")
        sys.stdout.flush()
        return 1
    finally:
        await session.close()


async def run_local_deep_audit_daemon() -> int:
    """
    Long-lived sequential deep-audit JSON-lines daemon over stdin/stdout.
    Reuses ONE warm Playwright Chromium browser across queued leads (strictly
    1 active audit at a time) while closing each business's BrowserContext/Page.
    """
    try:
        setup_playwright_browsers_path(provision_if_missing=True)
    except Exception as exc:
        sys.stdout.write(json.dumps({"type": "startup_error", "error": str(exc)}, ensure_ascii=True) + "\n")
        sys.stdout.flush()
        return 1

    from deep_audit import DeepAuditBrowserSession, inspect_business_deep

    session = DeepAuditBrowserSession()
    coord = LocalResourceCoordinator()
    loop = asyncio.get_running_loop()

    sys.stdout.write(json.dumps({"type": "ready"}, ensure_ascii=True) + "\n")
    sys.stdout.flush()

    try:
        while True:
            line = await loop.run_in_executor(None, sys.stdin.readline)
            if not line:
                break
            trimmed = line.strip()
            if not trimmed:
                continue
            try:
                msg = json.loads(trimmed)
            except Exception as parse_err:
                sys.stdout.write(json.dumps({
                    "type": "result",
                    "requestId": None,
                    "ok": False,
                    "error": f"Invalid JSON request: {parse_err}",
                }, ensure_ascii=True) + "\n")
                sys.stdout.flush()
                continue

            if msg.get("type") == "shutdown":
                break

            req_id = msg.get("requestId")
            payload = msg.get("payload") if isinstance(msg.get("payload"), dict) else msg

            async def _on_stage(stage: str, detail: str) -> None:
                sys.stdout.write(json.dumps({
                    "type": "progress",
                    "requestId": req_id,
                    "stage": stage,
                    "detail": detail,
                }, ensure_ascii=True) + "\n")
                sys.stdout.flush()

            try:
                evidence = await inspect_business_deep(
                    payload,
                    browser_session=session,
                    coordinator=coord,
                    on_stage=_on_stage,
                )
                sys.stdout.write(json.dumps({
                    "type": "result",
                    "requestId": req_id,
                    "ok": True,
                    "evidence": evidence,
                }, ensure_ascii=True) + "\n")
                sys.stdout.flush()
            except Exception as exc:
                sys.stdout.write(json.dumps({
                    "type": "result",
                    "requestId": req_id,
                    "ok": False,
                    "error": str(exc),
                }, ensure_ascii=True) + "\n")
                sys.stdout.flush()
    finally:
        await session.close()

    return 0


async def async_main() -> int:
    # Desktop discovery enforces Google Maps rating/review quality gates;
    # Overpass (OSM) lacks ratings/reviews and stalls up to 42s per area on public mirrors.
    os.environ.setdefault("DISCOVERY_ENABLE_OVERPASS", "false")
    parser = build_arg_parser()
    args = parser.parse_args()

    if args.find_owner_stdin:
        return await run_local_owner_finder_stdin()

    if args.deep_audit_stdin:
        return await run_local_deep_audit_stdin()

    if args.deep_audit_daemon:
        return await run_local_deep_audit_daemon()

    if args.test_engine:
        log.info("Testing engine run_query import and resolution...")
        from service import run_query
        assert callable(run_query)
        log.info("Engine run_query resolved and verified successfully!")
        return 0

    # Configure Playwright browsers path
    browsers_path = setup_playwright_browsers_path(provision_if_missing=not args.skip_browser_check)
    log.info("Configured Playwright browsers path: %s", browsers_path)

    if args.test_browser:
        return await run_browser_test(browsers_path)

    concurrency, available_ram_mb = resolve_desktop_concurrency(args.concurrency)
    log.info(
        "Resolved desktop scout concurrency=%d (requested=%r, available_ram_mb=%s)",
        concurrency,
        args.concurrency,
        f"{available_ram_mb:.0f}" if available_ram_mb is not None else "unknown",
    )

    worker_id = args.worker_id or f"desktop-{socket.gethostname()}-{uuid.uuid4().hex[:6]}"

    import aiohttp
    connector = aiohttp.TCPConnector(limit=max(100, concurrency * 2))
    async with aiohttp.ClientSession(connector=connector) as session:
        client = DesktopCoordinatorClient(
            api_base_url=args.api_url,
            auth_token=args.auth_token,
            worker_id=worker_id,
            session=session,
            max_scouts=concurrency,
        )
        worker = DesktopWorker(
            client=client,
            batch_size=args.batch_size,
            heartbeat_interval_s=args.heartbeat_interval,
            concurrency=concurrency,
        )
        await worker.run_loop(poll_interval_s=args.poll_interval, once=args.once)

    return 0


def main():
    try:
        sys.exit(asyncio.run(async_main()))
    except KeyboardInterrupt:
        log.info("Desktop worker interrupted by user, exiting.")
        sys.exit(0)


if __name__ == "__main__":
    main()
