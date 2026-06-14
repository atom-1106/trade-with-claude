"""MT5 terminal session lifecycle.

The MetaTrader5 lib is a singleton — there can be only one active connection
per process. This module wraps init / shutdown / health-check / auto-reconnect.

`mt5.initialize()` blocks for ~60s when no terminal is installed, so we never
call it on the request path. A background thread (started by `start_reconnector()`)
periodically attempts to connect; routes inspect `state().connected` and
fast-fail with `MT5_NOT_CONNECTED` when the terminal is unreachable.
"""
from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Any

try:  # pragma: no cover — exercised only on Windows hosts with MT5 installed
    import MetaTrader5 as mt5  # type: ignore
except ImportError:  # pragma: no cover
    mt5 = None  # type: ignore[assignment]

from .settings import settings

log = logging.getLogger(__name__)


@dataclass
class SessionState:
    connected: bool = False
    last_error: str | None = None
    last_init_at: float | None = None
    last_attempt_at: float | None = None


_state = SessionState()
_lock = threading.RLock()
_reconnector_thread: threading.Thread | None = None
_reconnector_stop = threading.Event()


def is_available() -> bool:
    """True if the MetaTrader5 module is importable in this process."""
    return mt5 is not None


def get_mt5() -> Any:
    """Return the imported MetaTrader5 module (raises if unavailable)."""
    if mt5 is None:
        raise RuntimeError("MetaTrader5 package is not installed in this environment")
    return mt5


def state() -> SessionState:
    return _state


def initialize() -> bool:
    """Initialise the MT5 terminal connection. Returns True on success.

    Note: this can block for up to ~60s when no terminal is installed. Call
    only from the background reconnector thread, never from the request path.
    """
    if mt5 is None:
        _state.connected = False
        _state.last_error = "MetaTrader5 package not installed"
        return False

    with _lock:
        _state.last_attempt_at = time.time()

        # Strategy: prefer attaching to an already-running, already-authorised
        # terminal. Pass `path` (if set) so the lib finds the right install,
        # but omit login/password/server so it does NOT force a re-auth on a
        # session the user might have manually opened. If that attach fails,
        # fall back to the explicit-credentials path which can launch a fresh
        # terminal and log it in.
        attempts: list[dict[str, Any]] = []
        attach: dict[str, Any] = {}
        if settings.mt5_path:
            attach["path"] = settings.mt5_path
        attempts.append(attach)
        if settings.mt5_login is not None and settings.mt5_password and settings.mt5_server:
            full = dict(attach)
            full["login"] = settings.mt5_login
            full["password"] = settings.mt5_password
            full["server"] = settings.mt5_server
            attempts.append(full)

        last_err: Any = None
        for kwargs in attempts:
            mode = "login" if "login" in kwargs else "attach"
            try:
                ok = bool(mt5.initialize(**kwargs))  # type: ignore[attr-defined]
            except Exception as e:  # pragma: no cover
                ok = False
                last_err = repr(e)
                log.warning("MT5 initialize(%s) raised: %s", mode, e)
                continue
            if ok:
                # Verify we actually got an authenticated session.
                info = mt5.account_info()  # type: ignore[attr-defined]
                if info is None:
                    last_err = mt5.last_error()  # type: ignore[attr-defined]
                    log.warning("MT5 initialize(%s) ok but account_info=None err=%s", mode, last_err)
                    try:
                        mt5.shutdown()  # type: ignore[attr-defined]
                    except Exception:  # pragma: no cover
                        pass
                    continue
                _state.connected = True
                _state.last_error = None
                _state.last_init_at = time.time()
                log.info("MT5 connected via %s (login=%s server=%s)", mode, info.login, info.server)
                return True
            last_err = mt5.last_error()  # type: ignore[attr-defined]
            log.warning("MT5 initialize(%s) failed: %s", mode, last_err)

        _state.connected = False
        _state.last_error = f"initialize failed: {last_err}"
        return False


def shutdown() -> None:
    if mt5 is None:
        return
    _reconnector_stop.set()
    with _lock:
        try:
            mt5.shutdown()  # type: ignore[attr-defined]
        except Exception:  # pragma: no cover
            log.exception("MT5 shutdown raised")
        _state.connected = False


def ensure_connected() -> bool:
    """Fast check used on the request path. Never blocks.

    Returns True if a successful initialize has been recorded by the
    background reconnector. Returns False otherwise — callers surface
    `MT5_NOT_CONNECTED` to the HTTP client.
    """
    return _state.connected


def _reconnector_loop() -> None:
    """Background thread: keep trying to initialise until the process exits."""
    if mt5 is None:
        log.warning("Reconnector exiting: MetaTrader5 package not importable")
        return
    # Initial pause so the asyncio lifespan can yield and uvicorn can serve
    # /health before we hold the GIL inside `mt5.initialize()` (the C ext does
    # NOT release the GIL during its 60s IPC wait on Windows).
    if _reconnector_stop.wait(settings.reconnect_startup_delay_s):
        return
    delay = settings.reconnect_initial_delay_s
    while not _reconnector_stop.is_set():
        if not _state.connected:
            try:
                ok = initialize()
            except Exception:  # pragma: no cover
                log.exception("Reconnector initialize raised")
                ok = False
            if not ok:
                # Wide backoff between failed inits so /health stays responsive.
                if _reconnector_stop.wait(min(delay, settings.reconnect_max_delay_s)):
                    break
                delay = min(delay * 2, settings.reconnect_max_delay_s)
                continue
            # success → reset backoff for the next disconnect cycle.
            delay = settings.reconnect_initial_delay_s
        # Slow heartbeat — re-verify every 30s by checking account_info.
        if _reconnector_stop.wait(30.0):
            break
        try:
            info = mt5.account_info() if mt5 else None  # type: ignore[attr-defined]
            if info is None:
                log.warning("MT5 account_info returned None; flagging disconnected")
                _state.connected = False
                _state.last_error = "heartbeat: account_info returned None"
        except Exception as e:  # pragma: no cover
            log.warning("MT5 heartbeat raised: %s", e)
            _state.connected = False
            _state.last_error = f"heartbeat raised: {e}"


def start_reconnector() -> None:
    """Spawn the background reconnector thread (idempotent)."""
    global _reconnector_thread
    if _reconnector_thread is not None and _reconnector_thread.is_alive():
        return
    _reconnector_stop.clear()
    t = threading.Thread(target=_reconnector_loop, name="mt5-reconnector", daemon=True)
    t.start()
    _reconnector_thread = t
    log.info("MT5 reconnector started")


def account_info() -> dict[str, Any] | None:
    if mt5 is None or not _state.connected:
        return None
    info = mt5.account_info()  # type: ignore[attr-defined]
    if info is None:
        return None
    return {
        "login": int(info.login),
        "server": str(info.server),
        "name": str(info.name) if getattr(info, "name", None) else None,
        "currency": str(info.currency),
        "balance": float(info.balance),
        "equity": float(info.equity),
        "margin": float(info.margin),
        "margin_free": float(info.margin_free),
        "leverage": int(info.leverage),
    }


def terminal_version() -> str | None:
    if mt5 is None or not _state.connected:
        return None
    try:
        v = mt5.version()  # type: ignore[attr-defined]
        if v is None:
            return None
        return ".".join(str(x) for x in v[:3])
    except Exception:  # pragma: no cover
        return None
