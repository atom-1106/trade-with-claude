"""OpenAPI / Swagger metadata for the MT5 broker sidecar.

Centralised so all human-facing documentation is in one place. The FastAPI
app at `mt5_broker/api.py` imports these constants.

Read at /docs (Swagger UI), /redoc (ReDoc), or /openapi.json (raw spec).
A static snapshot is committed at `mt5-broker/openapi.json` so the spec is
browsable even when the sidecar isn't running.
"""
from __future__ import annotations

API_TITLE = "MT5 Broker Sidecar"
API_VERSION = "0.1.0"

API_DESCRIPTION = """
# MT5 Broker Sidecar — REST API

A self-contained FastAPI service that wraps the official **MetaTrader5** Python
package and exposes JSON HTTP endpoints. The Atlas trading-agent talks to this
service over HTTP; the agent itself never imports the MetaTrader5 library.

## Why this exists

- The `MetaTrader5` Python package is **Windows-only** and **singleton** (one
  active connection per process). Hosting it in a dedicated sidecar keeps the
  Node trading-agent platform-portable and isolates the MT5 terminal lifecycle
  from agent restarts.
- Single source of truth for retcode → canonical-error mapping, stops-level
  validation, idempotency, and order-comment formatting.

## How requests/responses are shaped

**Every response uses a common envelope:**

```json
{ "ok": true,  "data": <payload> }
{ "ok": false, "error": { "code": "INVALID_STOPS", "message": "...", "mt5_retcode": 10016 } }
```

When `ok=true`, `data` holds the route-specific payload. When `ok=false`,
`error.code` is one of the canonical codes (see the `BrokerError` schema).
HTTP status is `200` for both success and broker-side rejection — caller
inspects `ok` to branch. **HTTP `422`** means the request body failed
pydantic validation (caller bug, not a broker error).

## Idempotency

Every `POST /order/place` call requires a `client_order_id`. The sidecar
stores it as the MT5 order *comment* prefixed with `atlas:` (e.g.
`atlas:setup-abc-123`). Before placing, the sidecar searches both pending
orders and open positions filtered by `magic` for an existing entry with the
same comment. If found → `ok=false`, `error.code = "IDEMPOTENT_HIT"`,
includes `existing_ticket` + `existing_kind`. The caller treats this as
no-op success.

## Magic numbers (registry)

To prevent reconciliation crossing environments, each deployment uses a
distinct `magic` value:

| magic    | environment       |
|----------|-------------------|
| `420691` | prod              |
| `420692` | demo              |
| `420693` | integration-test  |

## Workflow at a glance

1. `GET /health` — confirm `mt5_connected: true`.
2. `GET /symbol/{symbol}` — read tick size, lot step, stops level.
3. Compute lots client-side (see `sizeOrder()` in TS client).
4. `POST /order/place` — pending or market order (idempotent by
   `client_order_id` + `magic`).
5. `POST /order/modify` — change pending price/SL/TP/expiry.
6. `POST /position/modify` — change open position SL/TP.
7. `POST /position/close` — full or partial close.
8. `POST /order/cancel` — cancel pending.
9. `GET /order/{ticket}` / `GET /position/{ticket}` — query state.
10. `GET /orders?magic=N` / `GET /positions?magic=N` — reconcile by magic.

## Status

Standalone: this sprint ships the wrapper only — the trading-agent does not
yet route real orders through it. Future integration:
[`docs/mt5-integration-design.md`](https://example.invalid/mt5-integration-design.md).
"""

TAGS_METADATA = [
    {
        "name": "health",
        "description": "Liveness + connection status. Hit this first; everything else assumes `mt5_connected: true`.",
    },
    {
        "name": "symbol",
        "description": (
            "Read-only symbol metadata. Returns tick size, tick value, lot "
            "step, **stops level** (minimum SL/TP distance in points), and "
            "trade mode. Required input to compute order lots."
        ),
    },
    {
        "name": "order",
        "description": (
            "Pending order lifecycle: place / modify / cancel / query. "
            "Pending orders are idempotent by `(magic, client_order_id)`."
        ),
    },
    {
        "name": "position",
        "description": (
            "Open position lifecycle: modify SL/TP / close (full or partial) "
            "/ query. Positions are owned by the broker once filled — Atlas "
            "tracks them by ticket + magic."
        ),
    },
    {
        "name": "reconciliation",
        "description": (
            "List orders/positions filtered by `magic`. The trading-agent "
            "polls these on a cron to detect drift between DB state and "
            "broker state."
        ),
    },
]

# ---- response examples ---------------------------------------------------

EXAMPLE_HEALTH_OK = {
    "ok": True,
    "data": {
        "ok": True,
        "mt5_connected": True,
        "account": {
            "login": 12345,
            "server": "Demo-Server",
            "currency": "USD",
            "balance": 10000.0,
            "equity": 10000.0,
            "margin": 0.0,
            "margin_free": 10000.0,
            "leverage": 100,
        },
        "terminal_version": "5.0.45",
    },
}

EXAMPLE_SYMBOL_OK = {
    "ok": True,
    "data": {
        "symbol": "EURUSD",
        "digits": 5,
        "point": 0.00001,
        "tick_size": 0.00001,
        "tick_value": 1.0,
        "contract_size": 100000.0,
        "min_lot": 0.01,
        "max_lot": 100.0,
        "lot_step": 0.01,
        "stops_level_points": 10,
        "freeze_level_points": 0,
        "trade_mode": 4,
        "volume_min": 0.01,
        "volume_max": 100.0,
    },
}

EXAMPLE_PLACE_REQUEST = {
    "symbol": "EURUSD",
    "side": "buy_limit",
    "lots": 0.10,
    "entry_price": 1.0900,
    "stop_loss": 1.0850,
    "take_profit": 1.1000,
    "magic": 420692,
    "client_order_id": "setup-abc-123",
    "deviation_points": None,
    "expires_at": None,
}

EXAMPLE_SEND_OK = {
    "ok": True,
    "data": {
        "retcode": 10009,
        "deal": 0,
        "order": 555_000_111,
        "position": 0,
        "volume": 0.10,
        "price": 1.0900,
        "comment": "Done",
    },
}

EXAMPLE_IDEMPOTENT_HIT = {
    "ok": False,
    "error": {
        "code": "IDEMPOTENT_HIT",
        "message": "existing order ticket=555000111 matches client_order_id",
        "mt5_retcode": None,
        "mt5_comment": None,
        "existing_kind": "order",
        "existing_ticket": 555_000_111,
    },
}

EXAMPLE_INVALID_STOPS = {
    "ok": False,
    "error": {
        "code": "INVALID_STOPS",
        "message": "MT5 retcode 10016",
        "mt5_retcode": 10016,
        "mt5_comment": "Invalid stops",
    },
}

EXAMPLE_NOT_CONNECTED = {
    "ok": False,
    "error": {
        "code": "MT5_NOT_CONNECTED",
        "message": "MT5 terminal not connected",
    },
}
