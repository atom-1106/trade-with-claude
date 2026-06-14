"""Trading operations — wrap MetaTrader5 calls into canonical envelopes.

Every public function returns a tuple `(ok: bool, data | None, error_dict | None)`.
The HTTP layer translates this directly into the Envelope schema.

These functions never raise on broker errors; they always return an envelope.
Programmer errors (bad arg types) propagate as exceptions to FastAPI's 500 path.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from . import mt5_session
from .models import (
    AccountInfo,
    HealthResponse,
    OrderInfo,
    PositionInfo,
    SymbolSpec,
    SymbolTick,
    Candle,
    CandlesResponse,
)
from .retcodes import is_success, map_retcode

log = logging.getLogger(__name__)

COMMENT_PREFIX = "atlas:"
# Some brokers truncate the order comment field aggressively (FundingPips
# clips to 16 chars, against the documented 31). To keep idempotency robust
# we both (a) cap the wire comment at this conservative length and (b) treat
# any stored comment that is a *prefix* of our target as a match.
COMMENT_MAX_LEN = 16


# ---------- helpers -------------------------------------------------------


def _err(code: str, message: str, retcode: int | None = None, comment: str | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {"code": code, "message": message}
    if retcode is not None:
        out["mt5_retcode"] = retcode
    if comment is not None:
        out["mt5_comment"] = comment
    return out


def _not_connected() -> tuple[bool, None, dict[str, Any]]:
    return False, None, _err("MT5_NOT_CONNECTED", mt5_session.state().last_error or "MT5 terminal not connected")


def _ensure() -> tuple[bool, None, dict[str, Any]] | None:
    if not mt5_session.ensure_connected():
        return _not_connected()
    return None


def _ts(epoch_seconds: int | float | None) -> str | None:
    if not epoch_seconds:
        return None
    return datetime.fromtimestamp(int(epoch_seconds), tz=timezone.utc).isoformat()


def _client_order_id(comment: str | None) -> str | None:
    if comment and comment.startswith(COMMENT_PREFIX):
        return comment[len(COMMENT_PREFIX):]
    return None


def _build_comment(client_order_id: str) -> str:
    """Build the MT5 order comment, capped to a broker-safe length.

    MT5 nominally allows 31 chars but some brokers (e.g. FundingPips) clip to
    16. We pre-truncate so what we send equals what the broker stores, so
    later idempotency lookups can match exactly.
    """
    return f"{COMMENT_PREFIX}{client_order_id}"[:COMMENT_MAX_LEN]


def _comment_matches(stored: str, target: str) -> bool:
    """A broker-side comment matches our target if either is a prefix of the
    other AND both share the COMMENT_PREFIX. Handles brokers that clip
    comments below our cap and existing entries written with an older
    (longer) comment scheme.
    """
    if not stored or not stored.startswith(COMMENT_PREFIX):
        return False
    if stored == target:
        return True
    return stored.startswith(target) or target.startswith(stored)


# ---------- order side helpers --------------------------------------------

# Map our side enum to (order_type, action). Lazily resolved against MT5
# constants to avoid importing the lib at module load.
def _side_to_mt5_order_type(side: str) -> int:
    mt5 = mt5_session.get_mt5()
    table = {
        "buy_market": mt5.ORDER_TYPE_BUY,
        "sell_market": mt5.ORDER_TYPE_SELL,
        "buy_limit": mt5.ORDER_TYPE_BUY_LIMIT,
        "sell_limit": mt5.ORDER_TYPE_SELL_LIMIT,
        "buy_stop": mt5.ORDER_TYPE_BUY_STOP,
        "sell_stop": mt5.ORDER_TYPE_SELL_STOP,
    }
    return table[side]


def _mt5_order_type_to_side(order_type: int) -> str:
    mt5 = mt5_session.get_mt5()
    table = {
        mt5.ORDER_TYPE_BUY: "buy_market",
        mt5.ORDER_TYPE_SELL: "sell_market",
        mt5.ORDER_TYPE_BUY_LIMIT: "buy_limit",
        mt5.ORDER_TYPE_SELL_LIMIT: "sell_limit",
        mt5.ORDER_TYPE_BUY_STOP: "buy_stop",
        mt5.ORDER_TYPE_SELL_STOP: "sell_stop",
    }
    return table.get(order_type, "buy_market")


def _is_market_side(side: str) -> bool:
    return side in ("buy_market", "sell_market")


# ---------- public API ----------------------------------------------------


def health() -> HealthResponse:
    # Never block on init — `ensure_connected` is just a flag read. The
    # background reconnector is responsible for flipping that flag.
    connected = mt5_session.ensure_connected()
    acct = mt5_session.account_info() if connected else None
    return HealthResponse(
        ok=True,
        mt5_connected=connected,
        account=AccountInfo(**acct) if acct else None,
        terminal_version=mt5_session.terminal_version(),
    )


def get_symbol_spec(symbol: str) -> tuple[bool, SymbolSpec | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc

    mt5 = mt5_session.get_mt5()
    info = mt5.symbol_info(symbol)
    if info is None:
        return False, None, _err("SYMBOL_NOT_FOUND", f"symbol {symbol!r} not found")

    if not info.visible:
        # Try to enable it in Market Watch
        if not mt5.symbol_select(symbol, True):
            return False, None, _err("SYMBOL_NOT_VISIBLE", f"symbol {symbol!r} not in Market Watch")
        info = mt5.symbol_info(symbol)
        if info is None:
            return False, None, _err("SYMBOL_NOT_FOUND", f"symbol {symbol!r} disappeared after select")

    spec = SymbolSpec(
        symbol=info.name,
        digits=int(info.digits),
        point=float(info.point),
        tick_size=float(info.trade_tick_size),
        tick_value=float(info.trade_tick_value),
        contract_size=float(info.trade_contract_size),
        min_lot=float(info.volume_min),
        max_lot=float(info.volume_max),
        lot_step=float(info.volume_step),
        stops_level_points=int(info.trade_stops_level),
        freeze_level_points=int(info.trade_freeze_level),
        trade_mode=int(info.trade_mode),
        volume_min=float(info.volume_min),
        volume_max=float(info.volume_max),
    )
    return True, spec, None


def get_symbol_tick(symbol: str) -> tuple[bool, SymbolTick | None, dict[str, Any] | None]:
    """Return the broker's last-known tick for a symbol.

    Adds the symbol to Market Watch on demand (some brokers expose specs but
    not ticks until selected).
    """
    nc = _ensure()
    if nc is not None:
        return nc

    mt5 = mt5_session.get_mt5()
    info = mt5.symbol_info(symbol)
    if info is None:
        return False, None, _err("SYMBOL_NOT_FOUND", f"symbol {symbol!r} not found")
    if not info.visible and not mt5.symbol_select(symbol, True):
        return False, None, _err("SYMBOL_NOT_VISIBLE", f"symbol {symbol!r} not in Market Watch")

    tick = mt5.symbol_info_tick(symbol)
    if tick is None:
        return False, None, _err("SYMBOL_NOT_FOUND", f"no tick for {symbol!r}")

    info = mt5.symbol_info(symbol)  # re-read for tick_size after select
    tick_size = float(info.trade_tick_size) if info else 0.0
    bid = float(tick.bid)
    ask = float(tick.ask)
    spread_pts = int(round((ask - bid) / tick_size)) if tick_size > 0 else 0

    return True, SymbolTick(
        symbol=symbol,
        bid=bid,
        ask=ask,
        last=float(getattr(tick, "last", 0.0) or 0.0) or None,
        volume=float(getattr(tick, "volume", 0.0) or 0.0) or None,
        spread_points=spread_pts,
        time=datetime.fromtimestamp(int(tick.time), tz=timezone.utc).isoformat(),
        time_msc=int(getattr(tick, "time_msc", int(tick.time) * 1000)),
    ), None


# ---------- candles -------------------------------------------------------

# Map our timeframe strings to MT5 constants. Resolved lazily so we don't
# import the module at top level.
_TIMEFRAME_NAMES = (
    "M1", "M2", "M3", "M4", "M5", "M6", "M10", "M12", "M15", "M20", "M30",
    "H1", "H2", "H3", "H4", "H6", "H8", "H12",
    "D1", "W1", "MN1",
)


def _resolve_timeframe(tf: str) -> int | None:
    mt5 = mt5_session.get_mt5()
    return getattr(mt5, f"TIMEFRAME_{tf.upper()}", None)


def get_candles(
    symbol: str,
    timeframe: str,
    count: int,
    end_time: str | None = None,
) -> tuple[bool, CandlesResponse | None, dict[str, Any] | None]:
    """Return historical OHLC candles ending at `end_time` (default: now)."""
    nc = _ensure()
    if nc is not None:
        return nc

    if count <= 0 or count > 5000:
        return False, None, _err("REJECTED", f"count must be 1..5000, got {count}")

    tf_const = _resolve_timeframe(timeframe)
    if tf_const is None:
        return False, None, _err(
            "REJECTED",
            f"unknown timeframe {timeframe!r}; valid: {', '.join(_TIMEFRAME_NAMES)}",
        )

    mt5 = mt5_session.get_mt5()
    info = mt5.symbol_info(symbol)
    if info is None:
        return False, None, _err("SYMBOL_NOT_FOUND", f"symbol {symbol!r} not found")
    if not info.visible and not mt5.symbol_select(symbol, True):
        return False, None, _err("SYMBOL_NOT_VISIBLE", f"symbol {symbol!r} not in Market Watch")

    if end_time:
        try:
            end_dt = datetime.fromisoformat(end_time.replace("Z", "+00:00"))
        except ValueError:
            return False, None, _err("REJECTED", f"invalid end_time: {end_time!r}")
    else:
        end_dt = datetime.now(tz=timezone.utc)

    rates = mt5.copy_rates_from(symbol, tf_const, end_dt, int(count))
    if rates is None or len(rates) == 0:
        return False, None, _err(
            "SYMBOL_NOT_FOUND",
            f"no candle data for {symbol!r} {timeframe} ending {end_dt.isoformat()}",
        )

    candles = [
        Candle(
            time=datetime.fromtimestamp(int(r["time"]), tz=timezone.utc).isoformat(),
            time_msc=int(r["time"]) * 1000,
            open=float(r["open"]),
            high=float(r["high"]),
            low=float(r["low"]),
            close=float(r["close"]),
            tick_volume=int(r["tick_volume"]),
            spread=int(r["spread"]),
            real_volume=int(r["real_volume"]),
        )
        for r in rates
    ]
    return True, CandlesResponse(symbol=symbol, timeframe=timeframe.upper(), candles=candles), None


# ---------- order lookup / idempotency ------------------------------------


def _order_to_info(order: Any) -> OrderInfo:
    return OrderInfo(
        ticket=int(order.ticket),
        symbol=str(order.symbol),
        side=_mt5_order_type_to_side(int(order.type)),
        state="pending",
        lots=float(order.volume_current),
        entry_price=float(order.price_open) if order.price_open else None,
        stop_loss=float(order.sl) if order.sl else None,
        take_profit=float(order.tp) if order.tp else None,
        magic=int(order.magic),
        comment=str(order.comment),
        client_order_id=_client_order_id(str(order.comment)),
        setup_time=_ts(getattr(order, "time_setup", None)),
        expires_at=_ts(getattr(order, "time_expiration", None)),
    )


def _position_to_info(pos: Any) -> PositionInfo:
    mt5 = mt5_session.get_mt5()
    side = "buy" if int(pos.type) == mt5.POSITION_TYPE_BUY else "sell"
    return PositionInfo(
        ticket=int(pos.ticket),
        symbol=str(pos.symbol),
        side=side,
        state="open",
        lots=float(pos.volume),
        entry_price=float(pos.price_open),
        stop_loss=float(pos.sl) if pos.sl else None,
        take_profit=float(pos.tp) if pos.tp else None,
        current_price=float(pos.price_current) if pos.price_current else None,
        profit=float(pos.profit) if pos.profit is not None else None,
        swap=float(pos.swap) if pos.swap is not None else None,
        magic=int(pos.magic),
        comment=str(pos.comment),
        client_order_id=_client_order_id(str(pos.comment)),
        open_time=_ts(getattr(pos, "time", None)),
    )


def _find_existing_by_client_id(magic: int, client_order_id: str) -> tuple[OrderInfo | PositionInfo | None, str]:
    """Search both pending orders and open positions for a (magic, comment) match.

    Returns (entity, kind) where kind ∈ {"order", "position", ""}.
    """
    mt5 = mt5_session.get_mt5()
    target_comment = _build_comment(client_order_id)

    orders = mt5.orders_get(magic=magic) or []
    for o in orders:
        if _comment_matches(str(o.comment), target_comment):
            return _order_to_info(o), "order"

    positions = mt5.positions_get(magic=magic) or []
    for p in positions:
        if _comment_matches(str(p.comment), target_comment):
            return _position_to_info(p), "position"

    return None, ""


# ---------- place ---------------------------------------------------------


def place_order(req: dict[str, Any]) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc

    # Idempotency: if a (magic, comment) match already exists, return it.
    existing, kind = _find_existing_by_client_id(req["magic"], req["client_order_id"])
    if existing is not None:
        return False, None, _err(
            "IDEMPOTENT_HIT",
            f"existing {kind} ticket={existing.ticket} matches client_order_id",
        ) | {"existing_kind": kind, "existing_ticket": existing.ticket}

    mt5 = mt5_session.get_mt5()

    side = req["side"]
    is_market = _is_market_side(side)

    # Resolve a price for market orders from the current tick.
    price = req.get("entry_price")
    if is_market:
        tick = mt5.symbol_info_tick(req["symbol"])
        if tick is None:
            return False, None, _err("SYMBOL_NOT_FOUND", f"no tick for {req['symbol']}")
        price = float(tick.ask) if side == "buy_market" else float(tick.bid)
    elif price is None:
        return False, None, _err("INVALID_STOPS", "entry_price required for pending orders")

    request: dict[str, Any] = {
        "action": mt5.TRADE_ACTION_DEAL if is_market else mt5.TRADE_ACTION_PENDING,
        "symbol": req["symbol"],
        "volume": float(req["lots"]),
        "type": _side_to_mt5_order_type(side),
        "price": float(price),
        "magic": int(req["magic"]),
        "comment": _build_comment(req["client_order_id"]),
        "type_time": mt5.ORDER_TIME_GTC,
        "type_filling": mt5.ORDER_FILLING_IOC if is_market else mt5.ORDER_FILLING_RETURN,
    }
    if req.get("stop_loss") is not None:
        request["sl"] = float(req["stop_loss"])
    if req.get("take_profit") is not None:
        request["tp"] = float(req["take_profit"])
    if is_market:
        request["deviation"] = int(req.get("deviation_points") or 20)
    if req.get("expires_at"):
        # MT5 wants epoch seconds for time_expiration.
        try:
            dt = datetime.fromisoformat(req["expires_at"].replace("Z", "+00:00"))
            request["type_time"] = mt5.ORDER_TIME_SPECIFIED
            request["expiration"] = int(dt.timestamp())
        except ValueError:
            return False, None, _err("REJECTED", f"invalid expires_at: {req['expires_at']!r}")

    result = mt5.order_send(request)
    ok, data, err = _interpret_send_result(result)
    # For market deals MT5 sometimes returns position=0 in the send result,
    # because the position ticket is only assigned once the deal is recorded.
    # Look it up via the deal so callers always get a usable position ticket.
    if ok and is_market and data is not None and not data.get("position"):
        deal_id = data.get("deal") or 0
        if deal_id:
            try:
                deals = mt5.history_deals_get(ticket=deal_id) or []
                if deals:
                    pos_id = int(getattr(deals[0], "position_id", 0) or 0)
                    if pos_id:
                        data["position"] = pos_id
            except Exception:  # pragma: no cover
                log.exception("history_deals_get raised while resolving position")
    return ok, data, err


def _interpret_send_result(result: Any) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    if result is None:
        return False, None, _err("REJECTED", "order_send returned None")

    retcode = int(result.retcode)
    if not is_success(retcode):
        return False, None, _err(
            map_retcode(retcode),
            f"MT5 retcode {retcode}",
            retcode=retcode,
            comment=str(getattr(result, "comment", "")) or None,
        )

    data: dict[str, Any] = {
        "retcode": retcode,
        "deal": int(getattr(result, "deal", 0) or 0),
        "order": int(getattr(result, "order", 0) or 0),
        "position": int(getattr(result, "position", 0) or 0),
        "volume": float(getattr(result, "volume", 0.0) or 0.0),
        "price": float(getattr(result, "price", 0.0) or 0.0),
        "comment": str(getattr(result, "comment", "")),
    }
    return True, data, None


# ---------- modify pending ------------------------------------------------


def modify_order(req: dict[str, Any]) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc

    mt5 = mt5_session.get_mt5()
    ticket = int(req["ticket"])
    orders = mt5.orders_get(ticket=ticket) or []
    if not orders:
        return False, None, _err("ORDER_NOT_FOUND", f"pending order ticket={ticket} not found")
    order = orders[0]

    request: dict[str, Any] = {
        "action": mt5.TRADE_ACTION_MODIFY,
        "order": ticket,
        "symbol": str(order.symbol),
        "price": float(req["entry_price"]) if req.get("entry_price") is not None else float(order.price_open),
        "sl": float(req["stop_loss"]) if req.get("stop_loss") is not None else float(order.sl or 0.0),
        "tp": float(req["take_profit"]) if req.get("take_profit") is not None else float(order.tp or 0.0),
        "type_time": mt5.ORDER_TIME_GTC,
    }
    if req.get("expires_at"):
        try:
            dt = datetime.fromisoformat(req["expires_at"].replace("Z", "+00:00"))
            request["type_time"] = mt5.ORDER_TIME_SPECIFIED
            request["expiration"] = int(dt.timestamp())
        except ValueError:
            return False, None, _err("REJECTED", f"invalid expires_at: {req['expires_at']!r}")

    result = mt5.order_send(request)
    return _interpret_send_result(result)


# ---------- cancel pending ------------------------------------------------


def cancel_order(ticket: int) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc
    mt5 = mt5_session.get_mt5()
    orders = mt5.orders_get(ticket=int(ticket)) or []
    if not orders:
        return False, None, _err("ORDER_NOT_FOUND", f"pending order ticket={ticket} not found")
    request = {
        "action": mt5.TRADE_ACTION_REMOVE,
        "order": int(ticket),
    }
    result = mt5.order_send(request)
    return _interpret_send_result(result)


# ---------- modify position -----------------------------------------------


def modify_position(req: dict[str, Any]) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc
    mt5 = mt5_session.get_mt5()
    ticket = int(req["ticket"])
    positions = mt5.positions_get(ticket=ticket) or []
    if not positions:
        return False, None, _err("POSITION_NOT_FOUND", f"position ticket={ticket} not found")
    pos = positions[0]
    request = {
        "action": mt5.TRADE_ACTION_SLTP,
        "position": ticket,
        "symbol": str(pos.symbol),
        "sl": float(req["stop_loss"]) if req.get("stop_loss") is not None else float(pos.sl or 0.0),
        "tp": float(req["take_profit"]) if req.get("take_profit") is not None else float(pos.tp or 0.0),
    }
    result = mt5.order_send(request)
    return _interpret_send_result(result)


# ---------- close position (full or partial) ------------------------------


def close_position(req: dict[str, Any]) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc
    mt5 = mt5_session.get_mt5()
    ticket = int(req["ticket"])
    positions = mt5.positions_get(ticket=ticket) or []
    if not positions:
        return False, None, _err("POSITION_NOT_FOUND", f"position ticket={ticket} not found")
    pos = positions[0]

    volume = float(req.get("volume") or pos.volume)
    if volume <= 0 or volume > float(pos.volume):
        return False, None, _err("INVALID_VOLUME", f"volume {volume} not in (0, {pos.volume}]")

    tick = mt5.symbol_info_tick(pos.symbol)
    if tick is None:
        return False, None, _err("SYMBOL_NOT_FOUND", f"no tick for {pos.symbol}")

    # Closing a long → sell at bid; short → buy at ask.
    is_long = int(pos.type) == mt5.POSITION_TYPE_BUY
    request = {
        "action": mt5.TRADE_ACTION_DEAL,
        "position": ticket,
        "symbol": str(pos.symbol),
        "volume": volume,
        "type": mt5.ORDER_TYPE_SELL if is_long else mt5.ORDER_TYPE_BUY,
        "price": float(tick.bid) if is_long else float(tick.ask),
        "deviation": int(req.get("deviation_points") or 20),
        "magic": int(pos.magic),
        "comment": str(pos.comment),
        "type_time": mt5.ORDER_TIME_GTC,
        "type_filling": mt5.ORDER_FILLING_IOC,
    }
    result = mt5.order_send(request)
    return _interpret_send_result(result)


# ---------- queries -------------------------------------------------------


def get_order(ticket: int) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc
    mt5 = mt5_session.get_mt5()
    pending = mt5.orders_get(ticket=int(ticket)) or []
    if pending:
        return True, _order_to_info(pending[0]).model_dump(), None

    # Maybe it filled / cancelled — check history.
    history = mt5.history_orders_get(ticket=int(ticket)) or []
    if not history:
        return False, None, _err("ORDER_NOT_FOUND", f"order ticket={ticket} not found")
    o = history[0]
    state = "filled" if int(o.state) == mt5.ORDER_STATE_FILLED else (
        "cancelled" if int(o.state) == mt5.ORDER_STATE_CANCELED else (
            "expired" if int(o.state) == mt5.ORDER_STATE_EXPIRED else "rejected"
        )
    )
    info = OrderInfo(
        ticket=int(o.ticket),
        symbol=str(o.symbol),
        side=_mt5_order_type_to_side(int(o.type)),
        state=state,  # type: ignore[arg-type]
        lots=float(o.volume_initial),
        entry_price=float(o.price_open) if o.price_open else None,
        stop_loss=float(o.sl) if o.sl else None,
        take_profit=float(o.tp) if o.tp else None,
        magic=int(o.magic),
        comment=str(o.comment),
        client_order_id=_client_order_id(str(o.comment)),
        setup_time=_ts(getattr(o, "time_setup", None)),
        fill_price=float(o.price_current) if o.price_current and state == "filled" else None,
        fill_time=_ts(getattr(o, "time_done", None)),
    )
    return True, info.model_dump(), None


def get_position(ticket: int) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc
    mt5 = mt5_session.get_mt5()
    open_pos = mt5.positions_get(ticket=int(ticket)) or []
    if open_pos:
        return True, _position_to_info(open_pos[0]).model_dump(), None
    # fall back to history deals
    return False, None, _err("POSITION_NOT_FOUND", f"position ticket={ticket} not found (closed positions are queried via history)")


def get_position_close_deal(
    position_ticket: int,
    magic: int,
) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    """Return the latest OUT deal for a closed position (reconciler exit price)."""
    nc = _ensure()
    if nc is not None:
        return nc
    mt5 = mt5_session.get_mt5()
    ticket = int(position_ticket)

    open_pos = mt5.positions_get(ticket=ticket) or []
    if open_pos:
        return False, None, _err(
            "POSITION_STILL_OPEN",
            f"position ticket={ticket} still open",
        )

    from datetime import timedelta

    now = datetime.now(timezone.utc)
    lookback = now - timedelta(days=30)
    deals = mt5.history_deals_get(lookback, now + timedelta(days=1), position=ticket) or []
    if not deals:
        deals = mt5.history_deals_get(position=ticket) or []

    deals = [d for d in deals if int(getattr(d, "magic", 0) or 0) == int(magic)]
    if not deals:
        return False, None, _err(
            "CLOSE_DEAL_NOT_FOUND",
            f"no deal history for position ticket={ticket} magic={magic}",
        )

    out_types = {
        int(getattr(mt5, "DEAL_ENTRY_OUT", 1)),
        int(getattr(mt5, "DEAL_ENTRY_OUT_BY", 3)),
        int(getattr(mt5, "DEAL_ENTRY_INOUT", 2)),
    }
    out_deals = [d for d in deals if int(getattr(d, "entry", 0) or 0) in out_types]
    close_deal = max(
        out_deals or deals,
        key=lambda d: int(getattr(d, "time", 0) or 0),
    )

    profit = float(getattr(close_deal, "profit", 0) or 0)
    commission = float(getattr(close_deal, "commission", 0) or 0)
    swap = float(getattr(close_deal, "swap", 0) or 0)
    data = {
        "ticket": int(close_deal.ticket),
        "position_id": int(getattr(close_deal, "position_id", ticket) or ticket),
        "symbol": str(close_deal.symbol),
        "price": float(close_deal.price),
        "profit": profit,
        "commission": commission,
        "swap": swap,
        "realized_usd": profit + commission + swap,
        "time": _ts(getattr(close_deal, "time", None)),
        "magic": int(magic),
    }
    return True, data, None


def list_orders_by_magic(magic: int) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc
    mt5 = mt5_session.get_mt5()
    orders = mt5.orders_get(magic=int(magic)) or []
    return True, {"orders": [_order_to_info(o).model_dump() for o in orders]}, None


def list_positions_by_magic(magic: int) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    nc = _ensure()
    if nc is not None:
        return nc
    mt5 = mt5_session.get_mt5()
    positions = mt5.positions_get(magic=int(magic)) or []
    return True, {"positions": [_position_to_info(p).model_dump() for p in positions]}, None


def get_order_by_client_id(magic: int, client_order_id: str) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    existing, kind = _find_existing_by_client_id(magic, client_order_id)
    if existing is None or kind != "order":
        return False, None, _err("ORDER_NOT_FOUND", f"no pending order for client_order_id={client_order_id!r}")
    return True, existing.model_dump(), None


def get_position_by_client_id(magic: int, client_order_id: str) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    existing, kind = _find_existing_by_client_id(magic, client_order_id)
    if existing is None or kind != "position":
        return False, None, _err("POSITION_NOT_FOUND", f"no open position for client_order_id={client_order_id!r}")
    return True, existing.model_dump(), None


def get_pnl_summary(magic: int, session_from: str | None = None) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    from .pnl import pnl_summary

    return pnl_summary(magic, session_from)
