"""MT5 retcode → canonical broker error code mapping.

The MetaTrader5 lib exposes integer retcodes (TRADE_RETCODE_*) and matching
comments. We map the common ones to the canonical codes the trading-agent
client knows about. Unknown retcodes fall through as REJECTED.
"""
from __future__ import annotations

# Subset of TRADE_RETCODE_* values from MetaTrader5; mirrored here so the
# mapping table is unit-testable without importing MT5 (CI-friendly).
_RETCODE_MAP: dict[int, str] = {
    10004: "REQUOTE",            # TRADE_RETCODE_REQUOTE
    10006: "REJECTED",           # TRADE_RETCODE_REJECT
    10007: "REJECTED",           # TRADE_RETCODE_CANCEL
    10008: "REJECTED",           # TRADE_RETCODE_PLACED  (not strictly an error)
    10009: "REJECTED",           # TRADE_RETCODE_DONE    (success retcode)
    10010: "REJECTED",           # TRADE_RETCODE_DONE_PARTIAL
    10013: "REJECTED",           # TRADE_RETCODE_INVALID
    10014: "INVALID_VOLUME",     # TRADE_RETCODE_INVALID_VOLUME
    10015: "INVALID_STOPS",      # TRADE_RETCODE_INVALID_PRICE
    10016: "INVALID_STOPS",      # TRADE_RETCODE_INVALID_STOPS
    10017: "REJECTED",           # TRADE_RETCODE_TRADE_DISABLED
    10018: "MARKET_CLOSED",      # TRADE_RETCODE_MARKET_CLOSED
    10019: "INSUFFICIENT_MARGIN",  # TRADE_RETCODE_NO_MONEY
    10020: "REQUOTE",            # TRADE_RETCODE_PRICE_CHANGED
    10021: "REQUOTE",            # TRADE_RETCODE_PRICE_OFF
    10022: "REJECTED",           # TRADE_RETCODE_INVALID_EXPIRATION
    10023: "REJECTED",           # TRADE_RETCODE_ORDER_CHANGED
    10024: "REJECTED",           # TRADE_RETCODE_TOO_MANY_REQUESTS
    10025: "REJECTED",           # TRADE_RETCODE_NO_CHANGES
    10026: "REJECTED",           # TRADE_RETCODE_SERVER_DISABLES_AT
    10027: "REJECTED",           # TRADE_RETCODE_CLIENT_DISABLES_AT
    10028: "TIMEOUT",            # TRADE_RETCODE_LOCKED
    10029: "REJECTED",           # TRADE_RETCODE_FROZEN
    10030: "REJECTED",           # TRADE_RETCODE_INVALID_FILL
    10031: "TIMEOUT",            # TRADE_RETCODE_CONNECTION
    10032: "REJECTED",           # TRADE_RETCODE_ONLY_REAL
    10033: "REJECTED",           # TRADE_RETCODE_LIMIT_ORDERS
    10034: "REJECTED",           # TRADE_RETCODE_LIMIT_VOLUME
}

# These retcodes mean the request actually succeeded.
SUCCESS_RETCODES = {10008, 10009, 10010}


def map_retcode(retcode: int) -> str:
    """Map an MT5 retcode to a canonical broker error code."""
    return _RETCODE_MAP.get(retcode, "REJECTED")


def is_success(retcode: int) -> bool:
    return retcode in SUCCESS_RETCODES
