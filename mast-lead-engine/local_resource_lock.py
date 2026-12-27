"""
MAST Desktop — Shared Local Resource Coordinator.

Protects the user's local PC memory and CPU when both Desktop Discovery
(`desktop_worker.py`) and Desktop Deep Opportunity Audits (`deep_audit.py`)
can run Playwright Chromium processes on the same machine.

Guarantees:
  1. At most ONE active deep audit at any moment (`deep_audit` exclusive lock).
  2. Active discovery tasks and deep audits share visibility via an atomic,
     PID-verified state file in `%LOCALAPPDATA%\\MAST\\locks\\local_resources.json`.
  3. Dead/crashed PIDs and expired leases are pruned automatically so a crash
     never wedges future audits or discovery runs.
"""

from __future__ import annotations

import asyncio
import json
import os
import platform
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, Iterator, Optional


DEFAULT_LEASE_TTL_S = 180.0


def _default_locks_dir() -> Path:
    if platform.system() == "Windows":
        base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
        root = Path(base) / "MAST" if base else Path.home() / ".mast"
    else:
        root = Path.home() / ".mast"
    d = root / "locks"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _is_pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if pid == os.getpid():
        return True
    if platform.system() == "Windows":
        try:
            import ctypes

            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            handle = ctypes.windll.kernel32.OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION, False, pid
            )
            if not handle:
                return False
            try:
                exit_code = ctypes.c_ulong()
                if ctypes.windll.kernel32.GetExitCodeProcess(
                    handle, ctypes.byref(exit_code)
                ):
                    return exit_code.value == STILL_ACTIVE
                return True
            finally:
                ctypes.windll.kernel32.CloseHandle(handle)
        except Exception:
            return True
    else:
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        except Exception:
            return False


@contextmanager
def _interprocess_mutex(lock_file: Path) -> Iterator[None]:
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    fh = open(lock_file, "a+b")
    try:
        if platform.system() == "Windows":
            import msvcrt

            deadline = time.monotonic() + 5.0
            while True:
                try:
                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("Timed out acquiring local resource mutex")
                    time.sleep(0.02)
            try:
                yield
            finally:
                try:
                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    finally:
        fh.close()


class LocalResourceCoordinator:
    """Cross-process coordinator for local Playwright browser workloads."""

    def __init__(
        self,
        locks_dir: Optional[Path] = None,
        lease_ttl_s: float = DEFAULT_LEASE_TTL_S,
    ) -> None:
        self.locks_dir = Path(locks_dir) if locks_dir else _default_locks_dir()
        self.locks_dir.mkdir(parents=True, exist_ok=True)
        self.state_path = self.locks_dir / "local_resources.json"
        self.mutex_path = self.locks_dir / "local_resources.lock"
        self.lease_ttl_s = max(15.0, float(lease_ttl_s))

    def _read_state_unlocked(self) -> Dict[str, Any]:
        now = time.time()
        state: Dict[str, Any] = {"deep_audit": None, "discovery_tasks": {}}
        if self.state_path.is_file():
            try:
                raw = json.loads(self.state_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    state["deep_audit"] = raw.get("deep_audit")
                    if isinstance(raw.get("discovery_tasks"), dict):
                        state["discovery_tasks"] = dict(raw["discovery_tasks"])
            except Exception:
                pass

        # Prune stale/dead deep_audit lease
        da = state.get("deep_audit")
        if isinstance(da, dict):
            updated_at = float(da.get("updated_at") or 0.0)
            pid = int(da.get("pid") or 0)
            if (now - updated_at > self.lease_ttl_s) or (pid > 0 and not _is_pid_alive(pid)):
                state["deep_audit"] = None
        else:
            state["deep_audit"] = None

        # Prune stale/dead discovery tasks
        clean_disc: Dict[str, Any] = {}
        for tid, info in state["discovery_tasks"].items():
            if not isinstance(info, dict):
                continue
            updated_at = float(info.get("updated_at") or 0.0)
            pid = int(info.get("pid") or 0)
            if (now - updated_at <= self.lease_ttl_s) and (pid <= 0 or _is_pid_alive(pid)):
                clean_disc[tid] = info
        state["discovery_tasks"] = clean_disc
        return state

    def _write_state_unlocked(self, state: Dict[str, Any]) -> None:
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state), encoding="utf-8")
        tmp.replace(self.state_path)

    def get_snapshot(self) -> Dict[str, Any]:
        with _interprocess_mutex(self.mutex_path):
            state = self._read_state_unlocked()
            return {
                "deep_audit_active": state["deep_audit"] is not None,
                "deep_audit": state["deep_audit"],
                "active_discovery_count": len(state["discovery_tasks"]),
                "discovery_tasks": state["discovery_tasks"],
            }

    def is_deep_audit_active(self) -> bool:
        return bool(self.get_snapshot()["deep_audit_active"])

    def active_discovery_count(self) -> int:
        return int(self.get_snapshot()["active_discovery_count"])

    def register_discovery_task(self, task_id: str, pid: Optional[int] = None) -> None:
        with _interprocess_mutex(self.mutex_path):
            state = self._read_state_unlocked()
            now = time.time()
            state["discovery_tasks"][str(task_id)] = {
                "pid": int(pid or os.getpid()),
                "started_at": state["discovery_tasks"].get(str(task_id), {}).get("started_at", now),
                "updated_at": now,
            }
            self._write_state_unlocked(state)

    def heartbeat_discovery_task(self, task_id: str) -> None:
        with _interprocess_mutex(self.mutex_path):
            state = self._read_state_unlocked()
            entry = state["discovery_tasks"].get(str(task_id))
            if isinstance(entry, dict):
                entry["updated_at"] = time.time()
                self._write_state_unlocked(state)

    def unregister_discovery_task(self, task_id: str) -> None:
        with _interprocess_mutex(self.mutex_path):
            state = self._read_state_unlocked()
            if str(task_id) in state["discovery_tasks"]:
                state["discovery_tasks"].pop(str(task_id), None)
                self._write_state_unlocked(state)

    def try_acquire_deep_audit(
        self,
        lead_id: Optional[int] = None,
        *,
        allow_with_discovery: bool = False,
    ) -> Optional[str]:
        """
        Attempts to acquire the exclusive deep-audit slot.
        By default (`allow_with_discovery=False`), yields while local discovery
        tasks are actively using Playwright so discovery and deep audits do not
        compete for the user's PC RAM.
        """
        with _interprocess_mutex(self.mutex_path):
            state = self._read_state_unlocked()
            if state["deep_audit"] is not None:
                return None
            if not allow_with_discovery and len(state["discovery_tasks"]) > 0:
                return None
            token = uuid.uuid4().hex
            now = time.time()
            state["deep_audit"] = {
                "token": token,
                "pid": os.getpid(),
                "lead_id": lead_id,
                "started_at": now,
                "updated_at": now,
            }
            self._write_state_unlocked(state)
            return token

    async def acquire_deep_audit_blocking(
        self,
        lead_id: Optional[int] = None,
        *,
        timeout_s: float = 30.0,
        poll_s: float = 0.25,
        allow_with_discovery: bool = False,
        cancel_event: Optional[asyncio.Event] = None,
    ) -> str:
        deadline = time.monotonic() + max(0.1, timeout_s)
        while True:
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("Cancelled while waiting for local resource lock")
            token = self.try_acquire_deep_audit(
                lead_id=lead_id,
                allow_with_discovery=allow_with_discovery,
            )
            if token is not None:
                return token
            if time.monotonic() >= deadline:
                snap = self.get_snapshot()
                if snap["active_discovery_count"] > 0:
                    raise TimeoutError(
                        "Local discovery is currently active and using browser resources. Pause or wait for discovery to finish before running a deep audit."
                    )
                raise TimeoutError("Another local deep audit is currently active.")
            await asyncio.sleep(poll_s)

    def release_deep_audit(self, token: Optional[str]) -> None:
        if not token:
            return
        with _interprocess_mutex(self.mutex_path):
            state = self._read_state_unlocked()
            da = state.get("deep_audit")
            if isinstance(da, dict) and da.get("token") == token:
                state["deep_audit"] = None
                self._write_state_unlocked(state)
