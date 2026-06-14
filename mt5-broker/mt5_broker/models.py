"""Pydantic request/response models. Mirrors the TS types in
`trading-agent/src/broker/mt5/types.ts` — keep both in sync.

Every field carries a `description=` so the auto-generated OpenAPI spec
displays it in Swagger UI / ReDoc.
"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field

# ---------- error envelope ------------------------------------------------

ErrorCode = Literal[
    "MT5_NOT_CONNECTED",
    "SYMBOL_NOT_FOUND",
    "SYMBOL_NOT_VISIBLE",
    "INSUFFICIENT_MARGIN",
    "INVALID_STOPS",
    "INVALID_VOLUME",
    "MARKET_CLOSED",
    "REQUOTE",
    "TIMEOUT",
    "IDEMPOTENT_HIT",
    "ORDER_NOT_FOUND",
    "POSITION_NOT_FOUND",
    "REJECTED",
    "INTERNAL",
]


class BrokerError(BaseModel):
    """Canonical error returned inside `Envelope.error` when `ok=false`.

    `mt5_retcode` is the raw MetaTrader5 retcode (integer 10004…10034 family
    for trade requests). `mt5_comment` is the broker-server-supplied text.
    """

    code: ErrorCode = Field(
        description=(
            "Canonical error code. REQUOTE/TIMEOUT are retryable; "
            "INVALID_STOPS/INSUFFICIENT_MARGIN/IDEMPOTENT_HIT are terminal; "
            "ORDER_NOT_FOUND/POSITION_NOT_FOUND mean the entity vanished."
        ),
    )
    message: str = Field(description="Human-readable error message.")
    mt5_retcode: Optional[int] = Field(
        default=None, description="Original MT5 trade retcode (10004-10034) when available."
    )
    mt5_comment: Optional[str] = Field(
        default=None, description="Original MT5 comment text from the broker server."
    )


class Envelope(BaseModel):
    """Wrapping envelope used by every endpoint.

    Caller branches on `ok`. HTTP status is 200 even when `ok=false`.
    """

    ok: bool
    data: object | None = None
    error: BrokerError | None = None


# ---------- core types ----------------------------------------------------

OrderSide = Literal[
    "buy_limit",
    "sell_limit",
    "buy_stop",
    "sell_stop",
    "buy_market",
    "sell_market",
]

OrderState = Literal["pending", "filled", "cancelled", "expired", "rejected"]
PositionState = Literal["open", "closed"]


class SymbolSpec(BaseModel):
    """Static + semi-static metadata about a tradable symbol.

    Returned by `GET /symbol/{symbol}`. Required input for client-side
    position sizing.
    """

    symbol: str = Field(description="Broker symbol identifier, e.g. `EURUSD`.")
    digits: int = Field(description="Number of decimals in the price quote.")
    point: float = Field(description="Smallest price increment (`10^-digits`).")
    tick_size: float = Field(
        description="Smallest price change in quote-currency units. For most FX = `point`."
    )
    tick_value: float = Field(
        description=(
            "Profit (in **account currency**) per **1.0 lot** per **1 tick** of "
            "favourable price movement. Multiply by ticks×lots to estimate PnL."
        ),
    )
    contract_size: float = Field(description="Units per 1.0 lot. e.g. 100,000 for FX majors.")
    min_lot: float = Field(description="Minimum order volume in lots.")
    max_lot: float = Field(description="Maximum order volume in lots.")
    lot_step: float = Field(description="Volume rounding step (e.g. 0.01).")
    stops_level_points: int = Field(
        description=(
            "**Minimum SL/TP distance** from market/entry, in points (1 point = "
            "`tick_size`). Orders with closer stops are rejected with INVALID_STOPS."
        ),
    )
    freeze_level_points: int = Field(
        description="Minimum distance for modifying a price near market."
    )
    trade_mode: int = Field(
        description="MT5 enum: 0 disabled, 1 long-only, 2 short-only, 3 close-only, 4 full."
    )
    volume_min: float = Field(description="Alias of min_lot (kept for parity with MT5 schema).")
    volume_max: float = Field(description="Alias of max_lot.")


class AccountInfo(BaseModel):
    """Snapshot of the connected MT5 account."""

    login: int
    server: str
    name: Optional[str] = Field(default=None, description="Account holder display name from MT5.")
    currency: str = Field(description="Account base currency, e.g. `USD`.")
    balance: float
    equity: float = Field(description="Balance + unrealised PnL on open positions.")
    margin: float = Field(description="Currently locked margin (used by open positions).")
    margin_free: float = Field(description="Equity - margin. Cap on new position margin.")
    leverage: int


class HealthResponse(BaseModel):
    """Returned by `GET /health`."""

    ok: bool = Field(description="Always true; presence proves the sidecar process is alive.")
    mt5_connected: bool = Field(description="True iff the MetaTrader5 terminal is reachable.")
    account: Optional[AccountInfo] = Field(
        default=None, description="Account snapshot when connected."
    )
    terminal_version: Optional[str] = Field(
        default=None, description="MT5 terminal build, e.g. `5.0.45`."
    )


# ---------- order requests ------------------------------------------------


class PlaceOrderRequest(BaseModel):
    """Body for `POST /order/place`.

    Idempotent: a second call with the same `(magic, client_order_id)` returns
    `IDEMPOTENT_HIT`. For market orders (`*_market`), `entry_price` is ignored
    and the current bid/ask is used.
    """

    symbol: str = Field(description="Broker symbol to trade, e.g. `EURUSD`.")
    side: OrderSide = Field(
        description="Order direction + type. `*_limit`/`*_stop` are pending; `*_market` fills immediately."
    )
    lots: float = Field(
        gt=0,
        description="Order volume in lots. Must already be rounded to `lot_step` (do this client-side).",
    )
    entry_price: Optional[float] = Field(
        default=None,
        description="Required for `*_limit`/`*_stop`. Ignored (and may be None) for market orders.",
    )
    stop_loss: Optional[float] = Field(
        default=None, description="Absolute SL price. Must respect `stops_level_points`."
    )
    take_profit: Optional[float] = Field(
        default=None, description="Absolute TP price. Must respect `stops_level_points`."
    )
    magic: int = Field(
        description="Magic number stamped on the order. Use the env-specific value (420691/420692/420693)."
    )
    client_order_id: str = Field(
        description=(
            "Caller-supplied idempotency token. Stored as MT5 comment "
            "`atlas:<client_order_id>`. Replays of the same id return "
            "`IDEMPOTENT_HIT` with `existing_ticket`."
        ),
    )
    deviation_points: Optional[int] = Field(
        default=None, description="Max slippage in points (market orders only). Default 20."
    )
    expires_at: Optional[str] = Field(
        default=None,
        description="ISO-8601 expiry for pending orders. None = good-till-cancelled.",
    )


class ModifyOrderRequest(BaseModel):
    """Body for `POST /order/modify`. Only modifies pending orders.

    Fields left as None preserve the current value on the broker side.
    """

    ticket: int = Field(description="Pending order ticket returned by `POST /order/place` as `data.order`.")
    entry_price: Optional[float] = None
    stop_loss: Optional[float] = None
    take_profit: Optional[float] = None
    expires_at: Optional[str] = Field(
        default=None, description="ISO-8601. Setting it converts a GTC order to time-limited."
    )


class CancelOrderRequest(BaseModel):
    """Body for `POST /order/cancel`."""

    ticket: int = Field(description="Pending order ticket to cancel.")


class ModifyPositionRequest(BaseModel):
    """Body for `POST /position/modify`. Only SL/TP can change post-fill.

    Fields left as None preserve the current value.
    """

    ticket: int = Field(description="Open position ticket.")
    stop_loss: Optional[float] = None
    take_profit: Optional[float] = None


class ClosePositionRequest(BaseModel):
    """Body for `POST /position/close`. Closes the position at market.

    To partially close, set `volume` to less than the position's current
    volume (must respect `lot_step`).
    """

    ticket: int = Field(description="Open position ticket.")
    volume: Optional[float] = Field(
        default=None, description="None = close full position. Else partial close at this lot size."
    )
    deviation_points: Optional[int] = Field(
        default=None, description="Max slippage in points. Default 20."
    )


# ---------- order responses -----------------------------------------------


class OrderInfo(BaseModel):
    """Pending or historical order — returned by `GET /order/{ticket}` and
    `GET /orders?magic=N`."""

    ticket: int
    symbol: str
    side: OrderSide
    state: OrderState = Field(
        description="`pending` for live; `filled`/`cancelled`/`expired`/`rejected` for history."
    )
    lots: float
    entry_price: Optional[float] = None
    stop_loss: Optional[float] = None
    take_profit: Optional[float] = None
    magic: int
    comment: str = Field(description="Raw MT5 comment, e.g. `atlas:setup-abc-123`.")
    client_order_id: Optional[str] = Field(
        default=None, description="Parsed from `comment` (suffix after `atlas:`)."
    )
    setup_time: Optional[str] = None
    expires_at: Optional[str] = None
    fill_price: Optional[float] = Field(
        default=None, description="Populated only when `state=filled`."
    )
    fill_time: Optional[str] = None
    position_id: Optional[int] = Field(
        default=None, description="Linked position ticket when state=filled."
    )


class PositionInfo(BaseModel):
    """Open position — returned by `GET /position/{ticket}` and
    `GET /positions?magic=N`."""

    ticket: int
    symbol: str
    side: Literal["buy", "sell"]
    state: PositionState
    lots: float
    entry_price: float = Field(description="Actual fill price (not the original pending entry).")
    stop_loss: Optional[float] = None
    take_profit: Optional[float] = None
    current_price: Optional[float] = Field(
        default=None, description="Latest bid (long) / ask (short)."
    )
    profit: Optional[float] = Field(
        default=None, description="Unrealised PnL in account currency."
    )
    swap: Optional[float] = Field(default=None, description="Accumulated overnight financing.")
    magic: int
    comment: str
    client_order_id: Optional[str] = None
    open_time: Optional[str] = None


# ---------- send-result payload ------------------------------------------


class SendResult(BaseModel):
    """Returned in `data` for every place/modify/cancel/close operation.

    Mirrors the MetaTrader5 `OrderSendResult` struct.
    """

    retcode: int = Field(description="MT5 retcode. Successful: 10008/10009/10010.")
    deal: int = Field(description="Deal ticket created (market orders).")
    order: int = Field(description="Order ticket created (pending orders).")
    position: int = Field(description="Position ticket affected (close/modify position).")
    volume: float
    price: float
    comment: str


# ---------- typed envelopes (for OpenAPI response_model) ------------------


class HealthEnvelope(BaseModel):
    ok: bool
    data: Optional[HealthResponse] = None
    error: Optional[BrokerError] = None


class SymbolEnvelope(BaseModel):
    ok: bool
    data: Optional[SymbolSpec] = None
    error: Optional[BrokerError] = None


class SymbolTick(BaseModel):
    """Live last-known tick for a symbol.

    Returned by `GET /symbol/{symbol}/tick`. The values come from the broker's
    last quote update; the sidecar does NOT subscribe to a streaming feed.
    """

    symbol: str = Field(description="Broker symbol identifier, e.g. `EURUSD`.")
    bid: float = Field(description="Best bid (price you can SELL at).")
    ask: float = Field(description="Best ask (price you can BUY at).")
    last: Optional[float] = Field(
        default=None,
        description="Last traded price. Often 0 / null on FX (CFD/futures populate this).",
    )
    volume: Optional[float] = Field(
        default=None, description="Tick volume (counts of price updates, not lots traded)."
    )
    spread_points: int = Field(
        description="Ask - bid expressed in points (1 point = `tick_size`)."
    )
    time: str = Field(description="ISO-8601 UTC timestamp of the last tick update.")
    time_msc: int = Field(description="Tick timestamp in epoch milliseconds.")


class SymbolTickEnvelope(BaseModel):
    ok: bool
    data: Optional[SymbolTick] = None
    error: Optional[BrokerError] = None


class Candle(BaseModel):
    """One OHLC bar for a symbol/timeframe."""

    time: str = Field(description="ISO-8601 UTC bar-open time.")
    time_msc: int = Field(description="Bar-open epoch milliseconds.")
    open: float
    high: float
    low: float
    close: float
    tick_volume: int = Field(description="Number of ticks during the bar.")
    spread: int = Field(description="Spread (in points) at the bar close.")
    real_volume: int = Field(description="Real traded volume; typically 0 on FX.")


class CandlesResponse(BaseModel):
    """Body of `GET /symbol/{symbol}/candles`."""

    symbol: str
    timeframe: str = Field(description="Requested timeframe, e.g. `M1`, `H1`, `D1`.")
    candles: list[Candle] = Field(description="Bars sorted by time ascending.")


class CandlesEnvelope(BaseModel):
    ok: bool
    data: Optional[CandlesResponse] = None
    error: Optional[BrokerError] = None


class SendEnvelope(BaseModel):
    ok: bool
    data: Optional[SendResult] = None
    error: Optional[BrokerError] = None


class OrderEnvelope(BaseModel):
    ok: bool
    data: Optional[OrderInfo] = None
    error: Optional[BrokerError] = None


class PositionEnvelope(BaseModel):
    ok: bool
    data: Optional[PositionInfo] = None
    error: Optional[BrokerError] = None


class OrderListData(BaseModel):
    orders: list[OrderInfo]


class PositionListData(BaseModel):
    positions: list[PositionInfo]


class OrderListEnvelope(BaseModel):
    ok: bool
    data: Optional[OrderListData] = None
    error: Optional[BrokerError] = None


class PositionListEnvelope(BaseModel):
    ok: bool
    data: Optional[PositionListData] = None
    error: Optional[BrokerError] = None


class PositionCloseDeal(BaseModel):
    """Closing deal for a fully-closed MT5 position."""

    ticket: int = Field(description="MT5 deal ticket for the closing fill.")
    position_id: int = Field(description="MT5 position identifier.")
    symbol: str
    price: float = Field(description="Fill price of the closing deal.")
    profit: float
    commission: float
    swap: float
    realized_usd: float = Field(
        description="profit + commission + swap in account currency."
    )
    time: Optional[str] = Field(default=None, description="ISO-8601 UTC close time.")
    magic: int


class PositionCloseDealEnvelope(BaseModel):
    ok: bool
    data: Optional[PositionCloseDeal] = None
    error: Optional[BrokerError] = None
