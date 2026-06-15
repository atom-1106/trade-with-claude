"""FastAPI HTTP routes — translate ops result tuples to Envelope JSON.

Every route is heavily annotated with `summary` / `description` / `tags` /
`response_model` / `responses` so the auto-generated OpenAPI spec at
`/openapi.json` (Swagger UI at `/docs`, ReDoc at `/redoc`) is fully
self-explanatory for someone with zero prior context.
"""
from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, FastAPI, Path, Query
from fastapi.responses import JSONResponse

from . import ops
from .models import (
    CancelOrderRequest,
    ClosePositionRequest,
    HealthEnvelope,
    ModifyOrderRequest,
    ModifyPositionRequest,
    OrderEnvelope,
    OrderListEnvelope,
    PlaceOrderRequest,
    PositionEnvelope,
    PositionListEnvelope,
    PositionCloseDealEnvelope,
    SendEnvelope,
    SymbolEnvelope,
    SymbolTickEnvelope,
    CandlesEnvelope,
)
from .openapi_meta import (
    API_DESCRIPTION,
    API_TITLE,
    API_VERSION,
    EXAMPLE_HEALTH_OK,
    EXAMPLE_IDEMPOTENT_HIT,
    EXAMPLE_INVALID_STOPS,
    EXAMPLE_NOT_CONNECTED,
    EXAMPLE_PLACE_REQUEST,
    EXAMPLE_SEND_OK,
    EXAMPLE_SYMBOL_OK,
    TAGS_METADATA,
)

log = logging.getLogger(__name__)

router = APIRouter()


def _envelope(ok: bool, data: Any = None, error: dict[str, Any] | None = None, status: int = 200) -> JSONResponse:
    body: dict[str, Any] = {"ok": ok}
    if data is not None:
        body["data"] = data
    if error is not None:
        body["error"] = error
    return JSONResponse(body, status_code=status)


# ---------- health --------------------------------------------------------


@router.get(
    "/health",
    response_model=HealthEnvelope,
    tags=["health"],
    summary="Liveness + connection status",
    description=(
        "Returns process liveness, MT5 connection status, account snapshot, and "
        "terminal version. **Hit this first** before any other call — every "
        "other endpoint assumes `mt5_connected: true`.\n\n"
        "**Reading the response:**\n"
        "- `data.ok` — sidecar process is alive (always true here).\n"
        "- `data.mt5_connected` — terminal is reachable.\n"
        "- `data.account` — populated only when connected.\n"
    ),
    responses={200: {"content": {"application/json": {"example": EXAMPLE_HEALTH_OK}}}},
)
def health() -> JSONResponse:
    h = ops.health()
    return _envelope(True, data=h.model_dump())


# ---------- symbol --------------------------------------------------------


@router.get(
    "/symbol/{symbol}",
    response_model=SymbolEnvelope,
    tags=["symbol"],
    summary="Symbol metadata (tick size, lot step, stops level)",
    description=(
        "Returns static / semi-static metadata for a tradable symbol. Use the "
        "result to compute order lots client-side and to validate that proposed "
        "SL/TP respect `stops_level_points`.\n\n"
        "If the symbol is not in Market Watch, the sidecar attempts to add it; "
        "if that fails it returns `SYMBOL_NOT_VISIBLE`."
    ),
    responses={
        200: {
            "content": {
                "application/json": {
                    "examples": {
                        "ok": {"summary": "Found", "value": EXAMPLE_SYMBOL_OK},
                        "not_found": {
                            "summary": "Unknown symbol",
                            "value": {
                                "ok": False,
                                "error": {"code": "SYMBOL_NOT_FOUND", "message": "symbol 'ZZZZZ' not found"},
                            },
                        },
                    },
                }
            }
        }
    },
)
def symbol(symbol: str = Path(..., description="Broker symbol e.g. `EURUSD`.", examples=["EURUSD"])) -> JSONResponse:
    ok, spec, err = ops.get_symbol_spec(symbol)
    if ok and spec is not None:
        return _envelope(True, data=spec.model_dump())
    return _envelope(False, error=err)


# ---------- symbol tick ---------------------------------------------------


@router.get(
    "/symbol/{symbol}/tick",
    response_model=SymbolTickEnvelope,
    tags=["symbol"],
    summary="Live last-known bid/ask for a symbol",
    description=(
        "Returns the broker's last-quoted tick (bid, ask, spread). Useful for "
        "manual / read-only queries; the trading-agent does NOT poll this on "
        "a hot path. Adds the symbol to Market Watch on demand.\n\n"
        "Note: this is a snapshot, not a stream. The freshness depends on "
        "whether the symbol is currently in the terminal's Market Watch."
    ),
    responses={
        200: {
            "content": {
                "application/json": {
                    "examples": {
                        "ok": {
                            "summary": "Live EURUSD tick",
                            "value": {
                                "ok": True,
                                "data": {
                                    "symbol": "EURUSD",
                                    "bid": 1.16510,
                                    "ask": 1.16513,
                                    "last": None,
                                    "volume": 14.0,
                                    "spread_points": 3,
                                    "time": "2026-06-01T13:55:42+00:00",
                                    "time_msc": 1780322142123,
                                },
                            },
                        },
                        "not_found": {
                            "summary": "Unknown symbol",
                            "value": {
                                "ok": False,
                                "error": {"code": "SYMBOL_NOT_FOUND", "message": "symbol 'ZZZZZ' not found"},
                            },
                        },
                    },
                }
            }
        }
    },
)
def symbol_tick(symbol: str = Path(..., description="Broker symbol e.g. `EURUSD`.", examples=["EURUSD"])) -> JSONResponse:
    ok, tick, err = ops.get_symbol_tick(symbol)
    if ok and tick is not None:
        return _envelope(True, data=tick.model_dump())
    return _envelope(False, error=err)


# ---------- candles -------------------------------------------------------


@router.get(
    "/symbol/{symbol}/candles",
    response_model=CandlesEnvelope,
    tags=["symbol"],
    summary="Historical OHLC bars",
    description=(
        "Returns up to `count` (1..5000) historical candles for `symbol` at "
        "`timeframe`, ending at `end_time` (UTC ISO-8601; default = now). The "
        "result is sorted ascending by bar-open time.\n\n"
        "Valid `timeframe` values: `M1, M2, M3, M4, M5, M6, M10, M12, M15, M20, "
        "M30, H1, H2, H3, H4, H6, H8, H12, D1, W1, MN1`.\n\n"
        "Volumes: `tick_volume` is always populated; `real_volume` is broker-"
        "dependent (often 0 on FX). The bar `close` for the most recent bar is "
        "the latest mid price; older bars are settled."
    ),
    responses={
        200: {
            "content": {
                "application/json": {
                    "examples": {
                        "ok": {
                            "summary": "M5 EURUSD ×3",
                            "value": {
                                "ok": True,
                                "data": {
                                    "symbol": "EURUSD",
                                    "timeframe": "M5",
                                    "candles": [
                                        {
                                            "time": "2026-06-01T17:50:00+00:00",
                                            "time_msc": 1780336200000,
                                            "open": 1.16172,
                                            "high": 1.16182,
                                            "low": 1.16160,
                                            "close": 1.16168,
                                            "tick_volume": 142,
                                            "spread": 3,
                                            "real_volume": 0,
                                        }
                                    ],
                                },
                            },
                        },
                        "bad_timeframe": {
                            "summary": "Invalid timeframe",
                            "value": {
                                "ok": False,
                                "error": {"code": "REJECTED", "message": "unknown timeframe 'X1'; valid: M1, ..."},
                            },
                        },
                    },
                }
            }
        }
    },
)
def symbol_candles(
    symbol: str = Path(..., description="Broker symbol e.g. `EURUSD`.", examples=["EURUSD"]),
    timeframe: str = Query("M5", description="Bar interval (M1..MN1).", examples=["M5"]),
    count: int = Query(100, ge=1, le=5000, description="Number of bars to return (1..5000)."),
    end_time: str | None = Query(
        None,
        alias="end_time",
        description="ISO-8601 UTC end time. Default = now.",
        examples=["2026-06-01T17:00:00Z"],
    ),
) -> JSONResponse:
    ok, candles, err = ops.get_candles(symbol, timeframe, count, end_time)
    if ok and candles is not None:
        return _envelope(True, data=candles.model_dump())
    return _envelope(False, error=err)


# ---------- order place ---------------------------------------------------


@router.post(
    "/order/place",
    response_model=SendEnvelope,
    tags=["order"],
    summary="Place a pending or market order (idempotent)",
    description=(
        "Places either a pending order (`buy_limit`/`sell_limit`/`buy_stop`/`sell_stop`) "
        "or a market order (`buy_market`/`sell_market`).\n\n"
        "**Idempotency contract**\n\n"
        "Before submitting, the sidecar searches both pending orders and open "
        "positions filtered by `magic` for an existing entry whose comment is "
        "`atlas:<client_order_id>`. If found → returns `IDEMPOTENT_HIT` with "
        "`existing_ticket` + `existing_kind` (`order` or `position`). The "
        "caller treats this as no-op success.\n\n"
        "**Pending vs market**\n\n"
        "- Pending requires `entry_price`. Order is good-till-cancelled unless "
        "`expires_at` is set.\n"
        "- Market ignores `entry_price`; sidecar reads current bid/ask and uses "
        "`deviation_points` as max slippage (default 20).\n\n"
        "**Common rejections**\n\n"
        "- `INVALID_STOPS` — SL/TP closer than `stops_level_points`.\n"
        "- `INSUFFICIENT_MARGIN` — not enough free margin for `lots`.\n"
        "- `MARKET_CLOSED` — symbol not currently tradable.\n"
        "- `REQUOTE` — price moved during execution; safe to retry.\n"
    ),
    responses={
        200: {
            "content": {
                "application/json": {
                    "examples": {
                        "success": {"summary": "Placed", "value": EXAMPLE_SEND_OK},
                        "idempotent_hit": {
                            "summary": "Same client_order_id already placed",
                            "value": EXAMPLE_IDEMPOTENT_HIT,
                        },
                        "invalid_stops": {
                            "summary": "SL too close to entry",
                            "value": EXAMPLE_INVALID_STOPS,
                        },
                        "not_connected": {"summary": "Terminal offline", "value": EXAMPLE_NOT_CONNECTED},
                    }
                }
            }
        }
    },
    openapi_extra={
        "requestBody": {
            "content": {"application/json": {"example": EXAMPLE_PLACE_REQUEST}}
        }
    },
)
def order_place(req: PlaceOrderRequest) -> JSONResponse:
    ok, data, err = ops.place_order(req.model_dump())
    return _envelope(ok, data=data, error=err)


# ---------- order modify --------------------------------------------------


@router.post(
    "/order/modify",
    response_model=SendEnvelope,
    tags=["order"],
    summary="Modify a pending order's price/SL/TP/expiry",
    description=(
        "Updates one or more fields on a **pending** order. Fields left as "
        "`null` keep their current value.\n\n"
        "Returns `ORDER_NOT_FOUND` if the ticket is no longer pending (e.g. "
        "filled or cancelled out-of-band). Caller should follow up with "
        "`GET /order/{ticket}` to resolve."
    ),
)
def order_modify(req: ModifyOrderRequest) -> JSONResponse:
    ok, data, err = ops.modify_order(req.model_dump())
    return _envelope(ok, data=data, error=err)


# ---------- order cancel --------------------------------------------------


@router.post(
    "/order/cancel",
    response_model=SendEnvelope,
    tags=["order"],
    summary="Cancel a pending order",
    description=(
        "Removes a pending order from the broker. The order ticket is preserved "
        "in MT5 history (queryable via `GET /order/{ticket}` afterwards)."
    ),
)
def order_cancel(req: CancelOrderRequest) -> JSONResponse:
    ok, data, err = ops.cancel_order(req.ticket)
    return _envelope(ok, data=data, error=err)


# ---------- position modify -----------------------------------------------


@router.post(
    "/position/modify",
    response_model=SendEnvelope,
    tags=["position"],
    summary="Modify SL/TP on an open position",
    description=(
        "Updates SL/TP on an already-filled position. Entry price and volume "
        "are immutable post-fill — change those by closing + re-opening.\n\n"
        "Setting `stop_loss = 0` or `take_profit = 0` removes that level. To "
        "leave a level unchanged, omit the field (send `null`)."
    ),
)
def position_modify(req: ModifyPositionRequest) -> JSONResponse:
    ok, data, err = ops.modify_position(req.model_dump())
    return _envelope(ok, data=data, error=err)


# ---------- position close ------------------------------------------------


@router.post(
    "/position/close",
    response_model=SendEnvelope,
    tags=["position"],
    summary="Close a position (full or partial) at market",
    description=(
        "Closes the position at the current bid (long) or ask (short).\n\n"
        "**Partial close**: pass `volume` < current position volume (must "
        "respect `lot_step`). The remaining volume stays open as a separate "
        "MT5 position with a fresh ticket — the original ticket is closed."
    ),
)
def position_close(req: ClosePositionRequest) -> JSONResponse:
    ok, data, err = ops.close_position(req.model_dump())
    return _envelope(ok, data=data, error=err)


# ---------- lookup by client id (must register before /order/{ticket}) -----


@router.get(
    "/order/by-client-id",
    response_model=OrderEnvelope,
    tags=["reconciliation"],
    summary="Lookup pending order by client_order_id",
)
def order_by_client_id(
    magic: int = Query(...),
    client_order_id: str = Query(..., alias="client_order_id"),
) -> JSONResponse:
    ok, data, err = ops.get_order_by_client_id(magic, client_order_id)
    return _envelope(ok, data=data, error=err)


@router.get(
    "/position/by-client-id",
    response_model=PositionEnvelope,
    tags=["reconciliation"],
    summary="Lookup open position by client_order_id",
)
def position_by_client_id(
    magic: int = Query(...),
    client_order_id: str = Query(..., alias="client_order_id"),
) -> JSONResponse:
    ok, data, err = ops.get_position_by_client_id(magic, client_order_id)
    return _envelope(ok, data=data, error=err)


# ---------- order get -----------------------------------------------------


@router.get(
    "/order/{ticket}",
    response_model=OrderEnvelope,
    tags=["order"],
    summary="Read pending or historical order by ticket",
    description=(
        "Returns the order's current state. Live pending orders return "
        "`state=pending`; finalised orders return `filled`/`cancelled`/"
        "`expired`/`rejected` from MT5 history."
    ),
)
def order_get(ticket: int = Path(..., description="MT5 order ticket.", examples=[555000111])) -> JSONResponse:
    ok, data, err = ops.get_order(ticket)
    return _envelope(ok, data=data, error=err)


# ---------- position get --------------------------------------------------


@router.get(
    "/position/{ticket}",
    response_model=PositionEnvelope,
    tags=["position"],
    summary="Read an open position by ticket",
    description=(
        "Returns position details + current PnL. Closed positions return "
        "`POSITION_NOT_FOUND` — they live in MT5's deal history (not yet "
        "exposed by this sidecar; track closures via `GET /order/{ticket}` "
        "of the closing deal or via the trading-agent's reconciliation cron)."
    ),
)
def position_get(ticket: int = Path(..., description="MT5 position ticket.", examples=[7770001])) -> JSONResponse:
    ok, data, err = ops.get_position(ticket)
    return _envelope(ok, data=data, error=err)


@router.get(
    "/position/{ticket}/close-deal",
    response_model=PositionCloseDealEnvelope,
    tags=["position", "reconciliation"],
    summary="Closing deal for a fully-closed position",
    description=(
        "Returns the latest OUT deal for a closed MT5 position. Used by the "
        "trading-agent reconciler to record the real exit price after SL/TP/"
        "manual close. Returns `POSITION_STILL_OPEN` if the position is open, "
        "or `CLOSE_DEAL_NOT_FOUND` when deal history is not yet available."
    ),
)
def position_close_deal(
    ticket: int = Path(..., description="MT5 position ticket.", examples=[7770001]),
    magic: int = Query(..., description="Magic number filter.", examples=[420692]),
) -> JSONResponse:
    ok, data, err = ops.get_position_close_deal(ticket, magic)
    return _envelope(ok, data=data, error=err)


# ---------- list by magic -------------------------------------------------


@router.get(
    "/orders",
    response_model=OrderListEnvelope,
    tags=["reconciliation"],
    summary="List pending orders by magic",
    description=(
        "Returns all currently-pending orders whose `magic` matches. Used by "
        "the trading-agent's reconciliation cron to detect drift between DB "
        "state and broker state."
    ),
)
def orders_list(magic: int = Query(..., description="Magic number to filter by.", examples=[420692])) -> JSONResponse:
    ok, data, err = ops.list_orders_by_magic(magic)
    return _envelope(ok, data=data, error=err)


@router.get(
    "/positions",
    response_model=PositionListEnvelope,
    tags=["reconciliation"],
    summary="List open positions by magic",
    description="Returns all currently-open positions whose `magic` matches. See `/orders` for the reconciliation pattern.",
)
def positions_list(magic: int = Query(..., description="Magic number to filter by.", examples=[420692])) -> JSONResponse:
    ok, data, err = ops.list_positions_by_magic(magic)
    return _envelope(ok, data=data, error=err)


@router.get(
    "/account/pnl-summary",
    tags=["reconciliation"],
    summary="Aggregated P/L by period and symbol (magic-filtered)",
)
def account_pnl_summary(
    magic: int = Query(...),
    session_from: str | None = Query(None, alias="session_from"),
) -> JSONResponse:
    ok, data, err = ops.get_pnl_summary(magic, session_from)
    return _envelope(ok, data=data, error=err)


# ---------- app factory ---------------------------------------------------


def create_app(lifespan=None) -> FastAPI:
    app = FastAPI(
        title=API_TITLE,
        version=API_VERSION,
        description=API_DESCRIPTION,
        openapi_tags=TAGS_METADATA,
        docs_url="/docs",
        redoc_url="/redoc",
        openapi_url="/openapi.json",
        contact={"name": "Atlas trading-agent", "url": "https://example.invalid/atlas"},
        license_info={"name": "Internal"},
        lifespan=lifespan,
    )
    app.include_router(router)
    return app
