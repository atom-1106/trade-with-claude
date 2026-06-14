"""Shared pytest fixtures: mock MetaTrader5 and reset session state."""
from __future__ import annotations

import sys
import types
from typing import Any

import pytest


class _FakeMT5:
    """Minimal MT5 stand-in. Tests inject behaviour by setting attributes."""

    # ---- constants (subset, just enough for ops.py) ----
    ORDER_TYPE_BUY = 0
    ORDER_TYPE_SELL = 1
    ORDER_TYPE_BUY_LIMIT = 2
    ORDER_TYPE_SELL_LIMIT = 3
    ORDER_TYPE_BUY_STOP = 4
    ORDER_TYPE_SELL_STOP = 5

    POSITION_TYPE_BUY = 0
    POSITION_TYPE_SELL = 1

    TRADE_ACTION_DEAL = 1
    TRADE_ACTION_PENDING = 5
    TRADE_ACTION_SLTP = 6
    TRADE_ACTION_MODIFY = 7
    TRADE_ACTION_REMOVE = 8

    ORDER_TIME_GTC = 0
    ORDER_TIME_SPECIFIED = 2
    ORDER_FILLING_RETURN = 2
    ORDER_FILLING_IOC = 1

    ORDER_STATE_FILLED = 4
    ORDER_STATE_CANCELED = 5
    ORDER_STATE_EXPIRED = 7

    DEAL_ENTRY_IN = 0
    DEAL_ENTRY_OUT = 1
    DEAL_ENTRY_INOUT = 2
    DEAL_ENTRY_OUT_BY = 3

    # Timeframe constants (subset). Real MT5 uses opaque integers; tests only
    # need name → unique-int.
    TIMEFRAME_M1 = 1
    TIMEFRAME_M5 = 5
    TIMEFRAME_M15 = 15
    TIMEFRAME_H1 = 60
    TIMEFRAME_H4 = 240
    TIMEFRAME_D1 = 1440

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.symbol_info_map: dict[str, Any] = {}
        self.tick_map: dict[str, Any] = {}
        self.rates_map: dict[tuple[str, int], list[dict[str, Any]]] = {}
        self.pending_orders: list[Any] = []
        self.positions: list[Any] = []
        self.history_orders: list[Any] = []
        self.history_deals: list[Any] = []
        self.next_send_result: Any = None
        self._initialized = False
        self._account = types.SimpleNamespace(
            login=12345,
            server="Demo",
            currency="USD",
            balance=10_000.0,
            equity=10_000.0,
            margin=0.0,
            margin_free=10_000.0,
            leverage=100,
        )

    # ---- lifecycle ----
    def initialize(self, **kwargs: Any) -> bool:
        self._initialized = True
        return True

    def shutdown(self) -> None:
        self._initialized = False

    def last_error(self) -> tuple[int, str]:
        return (0, "ok")

    def version(self) -> tuple[int, int, int, str]:
        return (5, 0, 45, "Demo")

    def account_info(self) -> Any:
        return self._account

    # ---- symbol ----
    def symbol_info(self, symbol: str) -> Any:
        return self.symbol_info_map.get(symbol)

    def symbol_info_tick(self, symbol: str) -> Any:
        return self.tick_map.get(symbol)

    def symbol_select(self, symbol: str, _: bool) -> bool:
        if symbol in self.symbol_info_map:
            self.symbol_info_map[symbol].visible = True
            return True
        return False

    def copy_rates_from(self, symbol: str, timeframe: int, end_dt: Any, count: int) -> Any:
        rows = self.rates_map.get((symbol, int(timeframe)), [])
        return rows[-int(count):] if rows else []

    # ---- orders ----
    def orders_get(self, ticket: int | None = None, magic: int | None = None) -> list[Any]:
        out = list(self.pending_orders)
        if ticket is not None:
            out = [o for o in out if int(o.ticket) == int(ticket)]
        if magic is not None:
            out = [o for o in out if int(o.magic) == int(magic)]
        return out

    def history_orders_get(self, ticket: int | None = None) -> list[Any]:
        if ticket is None:
            return list(self.history_orders)
        return [o for o in self.history_orders if int(o.ticket) == int(ticket)]

    def positions_get(self, ticket: int | None = None, magic: int | None = None) -> list[Any]:
        out = list(self.positions)
        if ticket is not None:
            out = [p for p in out if int(p.ticket) == int(ticket)]
        if magic is not None:
            out = [p for p in out if int(p.magic) == int(magic)]
        return out

    def history_deals_get(
        self,
        date_from: Any = None,
        date_to: Any = None,
        group: str = "*",
        ticket: int | None = None,
        position: int | None = None,
    ) -> list[Any]:
        out = list(self.history_deals)
        if ticket is not None:
            out = [d for d in out if int(d.ticket) == int(ticket)]
        if position is not None:
            out = [
                d for d in out
                if int(getattr(d, "position_id", 0)) == int(position)
            ]
        return out

    def order_send(self, request: dict[str, Any]) -> Any:
        self.calls.append(dict(request))
        return self.next_send_result


@pytest.fixture
def fake_mt5(monkeypatch: pytest.MonkeyPatch) -> _FakeMT5:
    fake = _FakeMT5()
    fake_module = types.ModuleType("MetaTrader5")
    for name in dir(fake):
        if not name.startswith("_"):
            setattr(fake_module, name, getattr(fake, name))
    monkeypatch.setitem(sys.modules, "MetaTrader5", fake_module)

    # Re-import fresh so module-level `import MetaTrader5 as mt5` picks up fake.
    import importlib

    import mt5_broker.mt5_session as session
    importlib.reload(session)
    session._state.connected = True
    session._state.last_error = None

    import mt5_broker.ops as ops
    importlib.reload(ops)

    return fake


@pytest.fixture
def make_symbol() -> Any:
    def _make(symbol: str, **overrides: Any) -> Any:
        defaults = {
            "name": symbol,
            "visible": True,
            "digits": 5,
            "point": 0.00001,
            "trade_tick_size": 0.00001,
            "trade_tick_value": 1.0,
            "trade_contract_size": 100_000.0,
            "volume_min": 0.01,
            "volume_max": 100.0,
            "volume_step": 0.01,
            "trade_stops_level": 10,
            "trade_freeze_level": 0,
            "trade_mode": 4,
        }
        defaults.update(overrides)
        return types.SimpleNamespace(**defaults)
    return _make


@pytest.fixture
def make_send_result() -> Any:
    def _make(retcode: int = 10009, **overrides: Any) -> Any:
        defaults = {
            "retcode": retcode,
            "deal": 0,
            "order": 555,
            "position": 0,
            "volume": 0.1,
            "price": 1.10000,
            "comment": "Done",
        }
        defaults.update(overrides)
        return types.SimpleNamespace(**defaults)
    return _make
