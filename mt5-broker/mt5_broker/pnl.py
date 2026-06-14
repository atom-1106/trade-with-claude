"""P/L aggregation for dashboard + session loss cap."""
from __future__ import annotations

from datetime import datetime, timezone, timedelta
from typing import Any

from . import mt5_session


def _day_start_utc(now: datetime | None = None) -> datetime:
    now = now or datetime.now(timezone.utc)
    return now.replace(hour=0, minute=0, second=0, microsecond=0)


def _week_start_utc(now: datetime | None = None) -> datetime:
    now = now or datetime.now(timezone.utc)
    start = _day_start_utc(now)
    return start - timedelta(days=start.weekday())


def _aggregate_deals(
    deals: list[Any],
    positions: list[Any],
    session_from: datetime | None,
) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    today_start = _day_start_utc(now)
    week_start = _week_start_utc(now)

    def bucket(from_ts: datetime | None) -> dict[str, float]:
        realized = 0.0
        for d in deals:
            t = datetime.fromtimestamp(int(d.time), tz=timezone.utc)
            if from_ts and t < from_ts:
                continue
            realized += float(d.profit) + float(getattr(d, "commission", 0) or 0) + float(getattr(d, "swap", 0) or 0)
        unrealized = sum(float(getattr(p, "profit", 0) or 0) for p in positions)
        return {"realized": realized, "unrealized": unrealized, "total": realized + unrealized}

    by_symbol: dict[str, dict[str, float]] = {}
    sym_trades: dict[str, int] = {}
    for d in deals:
        sym = str(d.symbol)
        profit = float(d.profit) + float(getattr(d, "commission", 0) or 0) + float(getattr(d, "swap", 0) or 0)
        by_symbol.setdefault(sym, {"realized": 0.0, "unrealized": 0.0})
        by_symbol[sym]["realized"] += profit
        sym_trades[sym] = sym_trades.get(sym, 0) + 1
    for p in positions:
        sym = str(p.symbol)
        by_symbol.setdefault(sym, {"realized": 0.0, "unrealized": 0.0})
        by_symbol[sym]["unrealized"] += float(getattr(p, "profit", 0) or 0)

    by_symbol_list = [
        {
            "symbol": sym,
            "realized": v["realized"],
            "unrealized": v["unrealized"],
            "trades": sym_trades.get(sym, 0),
        }
        for sym, v in sorted(by_symbol.items())
    ]

    return {
        "by_period": {
            "session": bucket(session_from),
            "today": bucket(today_start),
            "week": bucket(week_start),
        },
        "by_symbol": by_symbol_list,
    }


def pnl_summary(magic: int, session_from: str | None = None) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    mt5 = mt5_session.get_mt5()
    if mt5 is None or not mt5_session.state().connected:
        return False, None, {"code": "MT5_NOT_CONNECTED", "message": "MT5 not connected"}

    acct = mt5_session.account_info()
    if acct is None:
        return False, None, {"code": "MT5_NOT_CONNECTED", "message": "no account info"}

    session_dt: datetime | None = None
    if session_from:
        try:
            session_dt = datetime.fromisoformat(session_from.replace("Z", "+00:00"))
        except ValueError:
            session_dt = None

    week_start = _week_start_utc()
    deals = mt5.history_deals_get(week_start, datetime.now(timezone.utc) + timedelta(days=1)) or []
    deals = [d for d in deals if int(getattr(d, "magic", 0) or 0) == magic]
    positions = mt5.positions_get(magic=magic) or []

    agg = _aggregate_deals(deals, positions, session_dt)
    data = {"account": acct, **agg}
    return True, data, None
