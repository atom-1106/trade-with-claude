"""HTTP-level tests via FastAPI TestClient."""
from __future__ import annotations

import types

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def client(fake_mt5, make_symbol, make_send_result):
    fake_mt5.symbol_info_map["EURUSD"] = make_symbol("EURUSD")
    fake_mt5.tick_map["EURUSD"] = types.SimpleNamespace(bid=1.0998, ask=1.1002)
    fake_mt5.next_send_result = make_send_result(retcode=10009, order=12345)

    from mt5_broker.api import create_app
    return TestClient(create_app())


def test_health(client):
    r = client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["data"]["mt5_connected"] is True
    assert body["data"]["account"]["currency"] == "USD"


def test_symbol(client):
    r = client.get("/symbol/EURUSD")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"]
    assert body["data"]["symbol"] == "EURUSD"


def test_symbol_not_found(client):
    r = client.get("/symbol/ZZZZZZ")
    body = r.json()
    assert body["ok"] is False
    assert body["error"]["code"] == "SYMBOL_NOT_FOUND"


def test_order_place_success(client):
    r = client.post("/order/place", json={
        "symbol": "EURUSD",
        "side": "buy_limit",
        "lots": 0.10,
        "entry_price": 1.0900,
        "stop_loss": 1.0850,
        "take_profit": 1.1000,
        "magic": 420692,
        "client_order_id": "abc",
    })
    body = r.json()
    assert body["ok"], body
    assert body["data"]["order"] == 12345


def test_order_place_validation_error(client):
    # Negative lots → pydantic 422
    r = client.post("/order/place", json={
        "symbol": "EURUSD",
        "side": "buy_limit",
        "lots": -0.1,
        "magic": 1,
        "client_order_id": "x",
    })
    assert r.status_code == 422


def test_orders_list(client, fake_mt5):
    fake_mt5.pending_orders.append(types.SimpleNamespace(
        ticket=1, symbol="EURUSD", type=fake_mt5.ORDER_TYPE_BUY_LIMIT,
        volume_current=0.1, price_open=1.0, sl=0, tp=0, magic=420692, comment="atlas:k",
        time_setup=0, time_expiration=0,
    ))
    r = client.get("/orders", params={"magic": 420692})
    body = r.json()
    assert body["ok"]
    assert len(body["data"]["orders"]) == 1
