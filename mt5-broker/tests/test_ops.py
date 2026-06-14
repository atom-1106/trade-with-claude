"""End-to-end-ish tests that exercise ops.* against the mocked MetaTrader5 lib."""
from __future__ import annotations

import types

import pytest


def test_get_symbol_spec_happy_path(fake_mt5, make_symbol):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    import mt5_broker.ops as ops
    ok, spec, err = ops.get_symbol_spec("EURUSD")
    assert ok and err is None
    assert spec.symbol == "EURUSD"
    assert spec.min_lot == 0.01
    assert spec.stops_level_points == 10


def test_get_symbol_spec_missing(fake_mt5):
    import mt5_broker.ops as ops
    ok, spec, err = ops.get_symbol_spec("ZZZZZ")
    assert not ok
    assert err["code"] == "SYMBOL_NOT_FOUND"


def test_get_candles_happy_path(fake_mt5, make_symbol):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    fake_mt5.rates_map[("EURUSD", fake_mt5.TIMEFRAME_M5)] = [
        {
            "time": 1780336200,
            "open": 1.16172, "high": 1.16182, "low": 1.16160, "close": 1.16168,
            "tick_volume": 142, "spread": 3, "real_volume": 0,
        },
        {
            "time": 1780336500,
            "open": 1.16168, "high": 1.16175, "low": 1.16162, "close": 1.16170,
            "tick_volume": 121, "spread": 2, "real_volume": 0,
        },
    ]
    import mt5_broker.ops as ops
    ok, data, err = ops.get_candles("EURUSD", "M5", 10, None)
    assert ok and err is None
    assert data.symbol == "EURUSD"
    assert data.timeframe == "M5"
    assert len(data.candles) == 2
    assert data.candles[0].open == 1.16172
    assert data.candles[1].close == 1.16170


def test_get_candles_invalid_timeframe(fake_mt5, make_symbol):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    import mt5_broker.ops as ops
    ok, _, err = ops.get_candles("EURUSD", "X1", 10, None)
    assert not ok
    assert err["code"] == "REJECTED"
    assert "unknown timeframe" in err["message"]


def test_get_candles_count_bounds(fake_mt5, make_symbol):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    import mt5_broker.ops as ops
    ok, _, err = ops.get_candles("EURUSD", "M5", 0, None)
    assert not ok and err["code"] == "REJECTED"
    ok, _, err = ops.get_candles("EURUSD", "M5", 9999, None)
    assert not ok and err["code"] == "REJECTED"


def test_place_pending_order_happy_path(fake_mt5, make_symbol, make_send_result):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    fake_mt5.next_send_result = make_send_result(retcode=10009, order=12345)
    import mt5_broker.ops as ops
    ok, data, err = ops.place_order({
        "symbol": "EURUSD",
        "side": "buy_limit",
        "lots": 0.10,
        "entry_price": 1.0900,
        "stop_loss": 1.0850,
        "take_profit": 1.1000,
        "magic": 420692,
        "client_order_id": "setup-abc",
        "deviation_points": None,
        "expires_at": None,
    })
    assert ok and err is None
    assert data["order"] == 12345
    sent = fake_mt5.calls[-1]
    assert sent["comment"] == "atlas:setup-abc"
    assert sent["magic"] == 420692
    assert sent["sl"] == 1.0850
    assert sent["tp"] == 1.1000


def test_place_market_uses_current_tick(fake_mt5, make_symbol, make_send_result):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    fake_mt5.tick_map["EURUSD"] = types.SimpleNamespace(bid=1.0998, ask=1.1002)
    fake_mt5.next_send_result = make_send_result(retcode=10009)
    import mt5_broker.ops as ops
    ok, _, err = ops.place_order({
        "symbol": "EURUSD",
        "side": "buy_market",
        "lots": 0.05,
        "entry_price": None,
        "stop_loss": None,
        "take_profit": None,
        "magic": 420692,
        "client_order_id": "mkt-1",
        "deviation_points": 30,
        "expires_at": None,
    })
    assert ok, err
    sent = fake_mt5.calls[-1]
    assert sent["price"] == pytest.approx(1.1002)
    assert sent["deviation"] == 30


def test_place_pending_requires_entry_price(fake_mt5, make_symbol):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    import mt5_broker.ops as ops
    ok, _, err = ops.place_order({
        "symbol": "EURUSD",
        "side": "buy_limit",
        "lots": 0.10,
        "entry_price": None,
        "stop_loss": None,
        "take_profit": None,
        "magic": 420692,
        "client_order_id": "x",
        "deviation_points": None,
        "expires_at": None,
    })
    assert not ok
    assert err["code"] == "INVALID_STOPS"


def test_place_idempotent_hit_against_existing_pending(fake_mt5, make_symbol):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    fake_mt5.pending_orders.append(types.SimpleNamespace(
        ticket=999,
        symbol="EURUSD",
        type=fake_mt5.ORDER_TYPE_BUY_LIMIT,
        volume_current=0.10,
        price_open=1.09,
        sl=1.085,
        tp=1.10,
        magic=420692,
        comment="atlas:dup-cli",
        time_setup=0,
        time_expiration=0,
    ))
    import mt5_broker.ops as ops
    ok, data, err = ops.place_order({
        "symbol": "EURUSD",
        "side": "buy_limit",
        "lots": 0.10,
        "entry_price": 1.09,
        "stop_loss": 1.085,
        "take_profit": 1.10,
        "magic": 420692,
        "client_order_id": "dup-cli",
        "deviation_points": None,
        "expires_at": None,
    })
    assert not ok
    assert err["code"] == "IDEMPOTENT_HIT"
    assert err["existing_ticket"] == 999
    assert err["existing_kind"] == "order"
    # No order_send must have been issued.
    assert fake_mt5.calls == []


def test_place_idempotent_hit_against_existing_position(fake_mt5, make_symbol):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    fake_mt5.positions.append(types.SimpleNamespace(
        ticket=777,
        symbol="EURUSD",
        type=fake_mt5.POSITION_TYPE_BUY,
        volume=0.05,
        price_open=1.10,
        sl=1.09,
        tp=1.11,
        price_current=1.105,
        profit=2.5,
        swap=0.0,
        magic=420692,
        comment="atlas:already-filled",
        time=0,
    ))
    import mt5_broker.ops as ops
    ok, _, err = ops.place_order({
        "symbol": "EURUSD",
        "side": "buy_limit",
        "lots": 0.05,
        "entry_price": 1.10,
        "stop_loss": 1.09,
        "take_profit": 1.11,
        "magic": 420692,
        "client_order_id": "already-filled",
        "deviation_points": None,
        "expires_at": None,
    })
    assert not ok
    assert err["code"] == "IDEMPOTENT_HIT"
    assert err["existing_kind"] == "position"


def test_place_invalid_stops_retcode_mapped(fake_mt5, make_symbol, make_send_result):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    fake_mt5.next_send_result = make_send_result(retcode=10016, comment="Invalid stops")
    import mt5_broker.ops as ops
    ok, _, err = ops.place_order({
        "symbol": "EURUSD",
        "side": "buy_limit",
        "lots": 0.10,
        "entry_price": 1.09,
        "stop_loss": 1.0899,
        "take_profit": 1.10,
        "magic": 420692,
        "client_order_id": "tight-sl",
        "deviation_points": None,
        "expires_at": None,
    })
    assert not ok
    assert err["code"] == "INVALID_STOPS"
    assert err["mt5_retcode"] == 10016


def test_modify_order_uses_existing_values_when_none(fake_mt5, make_send_result):
    fake_mt5.pending_orders.append(types.SimpleNamespace(
        ticket=42,
        symbol="EURUSD",
        type=fake_mt5.ORDER_TYPE_BUY_LIMIT,
        volume_current=0.10,
        price_open=1.0900,
        sl=1.0850,
        tp=1.1000,
        magic=420692,
        comment="atlas:x",
        time_setup=0,
        time_expiration=0,
    ))
    fake_mt5.next_send_result = make_send_result(retcode=10009)
    import mt5_broker.ops as ops
    ok, _, err = ops.modify_order({
        "ticket": 42,
        "entry_price": None,
        "stop_loss": 1.0860,  # only SL changes
        "take_profit": None,
        "expires_at": None,
    })
    assert ok, err
    sent = fake_mt5.calls[-1]
    assert sent["price"] == 1.0900
    assert sent["sl"] == 1.0860
    assert sent["tp"] == 1.1000


def test_modify_order_missing(fake_mt5):
    import mt5_broker.ops as ops
    ok, _, err = ops.modify_order({"ticket": 999, "entry_price": 1.1, "stop_loss": None, "take_profit": None, "expires_at": None})
    assert not ok
    assert err["code"] == "ORDER_NOT_FOUND"


def test_cancel_order(fake_mt5, make_send_result):
    fake_mt5.pending_orders.append(types.SimpleNamespace(
        ticket=10, symbol="EURUSD", type=fake_mt5.ORDER_TYPE_BUY_LIMIT,
        volume_current=0.1, price_open=1.0, sl=0, tp=0, magic=1, comment="atlas:c",
        time_setup=0, time_expiration=0,
    ))
    fake_mt5.next_send_result = make_send_result(retcode=10009)
    import mt5_broker.ops as ops
    ok, _, err = ops.cancel_order(10)
    assert ok, err
    assert fake_mt5.calls[-1]["action"] == fake_mt5.TRADE_ACTION_REMOVE


def test_close_position_full(fake_mt5, make_send_result):
    fake_mt5.positions.append(types.SimpleNamespace(
        ticket=88, symbol="EURUSD", type=fake_mt5.POSITION_TYPE_BUY,
        volume=0.10, price_open=1.10, sl=1.09, tp=1.11,
        price_current=1.105, profit=5.0, swap=0.0, magic=1, comment="atlas:p", time=0,
    ))
    fake_mt5.tick_map["EURUSD"] = types.SimpleNamespace(bid=1.1051, ask=1.1052)
    fake_mt5.next_send_result = make_send_result(retcode=10009)
    import mt5_broker.ops as ops
    ok, _, err = ops.close_position({"ticket": 88, "volume": None, "deviation_points": None})
    assert ok, err
    sent = fake_mt5.calls[-1]
    assert sent["volume"] == 0.10
    assert sent["type"] == fake_mt5.ORDER_TYPE_SELL  # closing a long
    assert sent["price"] == pytest.approx(1.1051)


def test_close_position_partial_volume_validated(fake_mt5):
    fake_mt5.positions.append(types.SimpleNamespace(
        ticket=88, symbol="EURUSD", type=fake_mt5.POSITION_TYPE_BUY,
        volume=0.10, price_open=1.10, sl=0, tp=0, price_current=1.10, profit=0, swap=0,
        magic=1, comment="x", time=0,
    ))
    fake_mt5.tick_map["EURUSD"] = types.SimpleNamespace(bid=1.10, ask=1.10)
    import mt5_broker.ops as ops
    ok, _, err = ops.close_position({"ticket": 88, "volume": 0.20, "deviation_points": None})
    assert not ok
    assert err["code"] == "INVALID_VOLUME"


def test_modify_position(fake_mt5, make_send_result):
    fake_mt5.positions.append(types.SimpleNamespace(
        ticket=88, symbol="EURUSD", type=fake_mt5.POSITION_TYPE_BUY,
        volume=0.10, price_open=1.10, sl=1.09, tp=1.11,
        price_current=1.105, profit=5.0, swap=0.0, magic=1, comment="x", time=0,
    ))
    fake_mt5.next_send_result = make_send_result(retcode=10009)
    import mt5_broker.ops as ops
    ok, _, err = ops.modify_position({"ticket": 88, "stop_loss": 1.0950, "take_profit": None})
    assert ok, err
    sent = fake_mt5.calls[-1]
    assert sent["sl"] == 1.0950
    assert sent["tp"] == 1.11
    assert sent["action"] == fake_mt5.TRADE_ACTION_SLTP


def test_list_orders_by_magic(fake_mt5):
    fake_mt5.pending_orders.append(types.SimpleNamespace(
        ticket=1, symbol="EURUSD", type=fake_mt5.ORDER_TYPE_BUY_LIMIT,
        volume_current=0.1, price_open=1.0, sl=0, tp=0, magic=420692, comment="atlas:a",
        time_setup=0, time_expiration=0,
    ))
    fake_mt5.pending_orders.append(types.SimpleNamespace(
        ticket=2, symbol="EURUSD", type=fake_mt5.ORDER_TYPE_BUY_LIMIT,
        volume_current=0.1, price_open=1.0, sl=0, tp=0, magic=999, comment="atlas:b",
        time_setup=0, time_expiration=0,
    ))
    import mt5_broker.ops as ops
    ok, data, err = ops.list_orders_by_magic(420692)
    assert ok and err is None
    assert len(data["orders"]) == 1
    assert data["orders"][0]["ticket"] == 1
    assert data["orders"][0]["client_order_id"] == "a"


def test_get_order_from_history(fake_mt5):
    fake_mt5.history_orders.append(types.SimpleNamespace(
        ticket=500, symbol="EURUSD", type=fake_mt5.ORDER_TYPE_BUY_LIMIT,
        volume_initial=0.10, price_open=1.09, sl=1.08, tp=1.10,
        magic=1, comment="atlas:h", time_setup=0, time_done=1700000000,
        state=fake_mt5.ORDER_STATE_FILLED, price_current=1.0905,
    ))
    import mt5_broker.ops as ops
    ok, data, err = ops.get_order(500)
    assert ok and err is None
    assert data["state"] == "filled"
    assert data["fill_price"] == pytest.approx(1.0905)


def test_get_position_close_deal_returns_out_fill(fake_mt5):
    fake_mt5.history_deals.extend([
        types.SimpleNamespace(
            ticket=901, position_id=88, symbol="EURUSD", price=1.0850,
            profit=0.0, commission=0.0, swap=0.0, magic=420692,
            entry=fake_mt5.DEAL_ENTRY_IN, time=1700000000,
        ),
        types.SimpleNamespace(
            ticket=902, position_id=88, symbol="EURUSD", price=1.0830,
            profit=-20.0, commission=-0.5, swap=0.0, magic=420692,
            entry=fake_mt5.DEAL_ENTRY_OUT, time=1700003600,
        ),
    ])
    import mt5_broker.ops as ops
    ok, data, err = ops.get_position_close_deal(88, 420692)
    assert ok and err is None
    assert data["price"] == pytest.approx(1.0830)
    assert data["realized_usd"] == pytest.approx(-20.5)
    assert data["ticket"] == 902


def test_get_position_close_deal_rejects_open_position(fake_mt5):
    fake_mt5.positions.append(types.SimpleNamespace(
        ticket=88, symbol="EURUSD", type=fake_mt5.POSITION_TYPE_BUY,
        volume=0.1, price_open=1.0850, sl=1.0830, tp=1.0890,
        price_current=1.0840, profit=-10.0, swap=0.0, magic=420692,
        comment="atlas:1",
    ))
    import mt5_broker.ops as ops
    ok, data, err = ops.get_position_close_deal(88, 420692)
    assert not ok and data is None
    assert err["code"] == "POSITION_STILL_OPEN"
