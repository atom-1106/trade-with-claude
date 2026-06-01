"""Real-time MT5 sidecar full-endpoint smoke runner.

Exercises EVERY route + every meaningful scenario against a live broker.
Run with:

    cd mt5-broker
    ..\.venv\Scripts\python.exe tests\integration\full_endpoint_smoke.py

Prereqs:
    * MetaTrader 5 terminal running and logged in
    * Sidecar listening on http://127.0.0.1:8770 (start-broker.ps1)
    * AutoTrading (Algo) enabled in the terminal

Magic 420694 is reserved for THIS smoke runner so it never collides with
the integration-test (420693) or production (420691/420692) magics.
"""
from __future__ import annotations

import json
import sys
import time
from dataclasses import dataclass, field
from typing import Any
from urllib import error as urlerr
from urllib import request as urlreq

BASE = "http://127.0.0.1:8770"
SYMBOL = "EURUSD"
MAGIC = 420694
RISK_LOTS = 0.01  # min lot for a tiny demo trade

PASS = "\033[92m✓\033[0m"
FAIL = "\033[91m✗\033[0m"
SKIP = "\033[93m–\033[0m"


# -------------------- HTTP helpers --------------------------------------


def _http(method: str, path: str, body: dict | None = None, timeout: float = 15.0) -> tuple[int, dict]:
    url = f"{BASE}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urlreq.Request(
        url,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"} if body is not None else {},
    )
    try:
        with urlreq.urlopen(req, timeout=timeout) as resp:
            payload = resp.read()
            return resp.getcode(), json.loads(payload) if payload else {}
    except urlerr.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {"_raw": str(e)}


def get(path: str) -> tuple[int, dict]:
    return _http("GET", path)


def post(path: str, body: dict) -> tuple[int, dict]:
    return _http("POST", path, body)


# -------------------- result tracking ------------------------------------


@dataclass
class Result:
    name: str
    ok: bool
    detail: str = ""


@dataclass
class Runner:
    results: list[Result] = field(default_factory=list)
    failures: int = 0

    def step(self, n: str, name: str) -> None:
        print(f"\n──── {n}: {name} ────")

    def assert_ok(self, name: str, cond: bool, detail: str = "") -> bool:
        marker = PASS if cond else FAIL
        print(f"  {marker} {name}" + (f"  [{detail}]" if detail else ""))
        self.results.append(Result(name, cond, detail))
        if not cond:
            self.failures += 1
        return cond

    def info(self, msg: str) -> None:
        print(f"  · {msg}")

    def summary(self) -> int:
        total = len(self.results)
        ok = total - self.failures
        print("\n" + "=" * 60)
        print(f"PASSED: {ok}/{total}    FAILED: {self.failures}")
        if self.failures:
            print("\nFailures:")
            for r in self.results:
                if not r.ok:
                    print(f"  {FAIL} {r.name}  {r.detail}")
        print("=" * 60)
        return 0 if self.failures == 0 else 1


# -------------------- main runner ----------------------------------------


def main() -> int:  # noqa: C901 - linear smoke runner is intentionally long
    r = Runner()
    client_id_base = f"smk-{int(time.time())}"

    # =========================================================
    # 1. HEALTH
    # =========================================================
    r.step("1", "GET /health  (connected check)")
    code, body = get("/health")
    r.assert_ok("health http 200", code == 200)
    r.assert_ok("health ok=true", body.get("ok") is True)
    data = body.get("data", {})
    r.assert_ok("mt5_connected=true", data.get("mt5_connected") is True, str(data.get("account", {}).get("login")))
    if not data.get("mt5_connected"):
        r.info("Cannot proceed — MT5 not connected.")
        return r.summary()
    bal = data["account"]["balance"]
    r.info(f"login={data['account']['login']} balance=${bal:.2f} server={data['account']['server']}")

    # =========================================================
    # 2. SYMBOL SPEC
    # =========================================================
    r.step("2", f"GET /symbol/{SYMBOL}  (valid)")
    code, body = get(f"/symbol/{SYMBOL}")
    r.assert_ok("symbol valid http 200", code == 200)
    r.assert_ok("symbol valid ok=true", body.get("ok") is True)
    spec = body.get("data") or {}
    r.assert_ok("symbol has digits", "digits" in spec)
    r.assert_ok("symbol has stops_level_points", "stops_level_points" in spec)
    point = spec["point"]
    digits = spec["digits"]
    stops_pts = max(spec["stops_level_points"], 50)  # safety pad
    min_lot = spec["min_lot"]
    lot_step = spec["lot_step"]
    r.info(f"point={point} digits={digits} stops_lvl={spec['stops_level_points']}pts min_lot={min_lot} lot_step={lot_step}")

    r.step("3", "GET /symbol/ZZZZZ  (invalid → SYMBOL_NOT_FOUND)")
    code, body = get("/symbol/ZZZZZ")
    r.assert_ok("invalid symbol http 200", code == 200)
    r.assert_ok("invalid symbol ok=false", body.get("ok") is False)
    err = body.get("error") or {}
    r.assert_ok("invalid symbol code=SYMBOL_NOT_FOUND", err.get("code") == "SYMBOL_NOT_FOUND", err.get("code", ""))

    # =========================================================
    # 3. TICK
    # =========================================================
    r.step("4", f"GET /symbol/{SYMBOL}/tick  (valid)")
    code, body = get(f"/symbol/{SYMBOL}/tick")
    r.assert_ok("tick http 200", code == 200)
    r.assert_ok("tick ok=true", body.get("ok") is True)
    tick = body.get("data") or {}
    r.assert_ok("tick has bid", isinstance(tick.get("bid"), (int, float)))
    r.assert_ok("tick has ask", isinstance(tick.get("ask"), (int, float)))
    r.assert_ok("tick spread>=0", tick.get("spread_points", -1) >= 0)
    bid = tick["bid"]
    ask = tick["ask"]
    mid = round((bid + ask) / 2, digits)
    r.info(f"bid={bid} ask={ask} spread={tick['spread_points']}pts mid={mid}")

    r.step("5", "GET /symbol/ZZZZZ/tick  (invalid)")
    code, body = get("/symbol/ZZZZZ/tick")
    r.assert_ok("invalid tick ok=false", body.get("ok") is False)
    r.assert_ok("invalid tick code=SYMBOL_NOT_FOUND", (body.get("error") or {}).get("code") == "SYMBOL_NOT_FOUND")

    # =========================================================
    # 4. CANDLES
    # =========================================================
    r.step("6", f"GET /symbol/{SYMBOL}/candles?timeframe=M5&count=3  (happy path)")
    code, body = get(f"/symbol/{SYMBOL}/candles?timeframe=M5&count=3")
    r.assert_ok("candles M5 ok=true", body.get("ok") is True)
    bars = (body.get("data") or {}).get("candles") or []
    r.assert_ok("candles M5 count=3", len(bars) == 3, f"got {len(bars)}")
    if bars:
        r.info(f"latest bar t={bars[-1]['time']} o={bars[-1]['open']} c={bars[-1]['close']}")

    r.step("7", "GET /candles  M1, count=1 (smallest TF)")
    code, body = get(f"/symbol/{SYMBOL}/candles?timeframe=M1&count=1")
    r.assert_ok("candles M1 ok=true", body.get("ok") is True)
    r.assert_ok("candles M1 has 1 bar", len((body.get("data") or {}).get("candles") or []) == 1)

    r.step("8", "GET /candles  H1, count=10")
    code, body = get(f"/symbol/{SYMBOL}/candles?timeframe=H1&count=10")
    r.assert_ok("candles H1 ok=true", body.get("ok") is True)
    r.assert_ok("candles H1 has 10 bars", len((body.get("data") or {}).get("candles") or []) == 10)

    r.step("9", "GET /candles  D1, count=5 with explicit end_time")
    code, body = get(f"/symbol/{SYMBOL}/candles?timeframe=D1&count=5&end_time=2026-06-01T00:00:00Z")
    r.assert_ok("candles D1 end_time ok=true", body.get("ok") is True)
    r.assert_ok("candles D1 end_time has 5 bars", len((body.get("data") or {}).get("candles") or []) == 5)

    r.step("10", "GET /candles  bad timeframe (X1) → REJECTED")
    code, body = get(f"/symbol/{SYMBOL}/candles?timeframe=X1&count=3")
    r.assert_ok("bad timeframe ok=false", body.get("ok") is False)
    r.assert_ok("bad timeframe code=REJECTED", (body.get("error") or {}).get("code") == "REJECTED")

    r.step("11", "GET /candles  count=0 → 422 validation")
    code, body = get(f"/symbol/{SYMBOL}/candles?timeframe=M5&count=0")
    r.assert_ok("count=0 rejected by validator", code == 422, f"http={code}")

    r.step("12", "GET /candles  count=10000 → 422 (>5000)")
    code, body = get(f"/symbol/{SYMBOL}/candles?timeframe=M5&count=10000")
    r.assert_ok("count>5000 rejected", code == 422)

    # =========================================================
    # 5. RECONCILE LISTS (initial empty)
    # =========================================================
    r.step("13", f"GET /orders?magic={MAGIC}  (should be empty initially)")
    code, body = get(f"/orders?magic={MAGIC}")
    r.assert_ok("orders list ok=true", body.get("ok") is True)
    initial_orders = (body.get("data") or {}).get("orders") or []
    r.assert_ok("orders list initially empty", len(initial_orders) == 0, f"got {len(initial_orders)}")

    r.step("14", f"GET /positions?magic={MAGIC}  (should be empty initially)")
    code, body = get(f"/positions?magic={MAGIC}")
    r.assert_ok("positions list ok=true", body.get("ok") is True)
    initial_pos = (body.get("data") or {}).get("positions") or []
    r.assert_ok("positions list initially empty", len(initial_pos) == 0, f"got {len(initial_pos)}")

    # =========================================================
    # 6. PENDING BUY_LIMIT lifecycle
    # =========================================================
    pending_id = f"{client_id_base}-pl"
    # Far below market — non-fillable
    safe_offset = max(stops_pts * point * 4, 0.0050)  # at least 50 pips
    entry_pl = round(bid - safe_offset * 4, digits)
    sl_pl = round(entry_pl - stops_pts * point * 2, digits)
    tp_pl = round(entry_pl + stops_pts * point * 4, digits)

    r.step("15", f"POST /order/place  buy_limit @ {entry_pl} (well below market)")
    code, body = post("/order/place", {
        "symbol": SYMBOL,
        "side": "buy_limit",
        "lots": min_lot,
        "entry_price": entry_pl,
        "stop_loss": sl_pl,
        "take_profit": tp_pl,
        "magic": MAGIC,
        "client_order_id": pending_id,
    })
    r.assert_ok("place buy_limit ok=true", body.get("ok") is True, str(body.get("error")))
    pending_ticket = (body.get("data") or {}).get("order")
    r.assert_ok("place buy_limit returned ticket", isinstance(pending_ticket, int) and pending_ticket > 0,
                str(pending_ticket))
    r.info(f"pending order ticket={pending_ticket}")

    r.step("16", "POST /order/place  same client_order_id → IDEMPOTENT_HIT")
    code, body = post("/order/place", {
        "symbol": SYMBOL, "side": "buy_limit", "lots": min_lot,
        "entry_price": entry_pl, "stop_loss": sl_pl, "take_profit": tp_pl,
        "magic": MAGIC, "client_order_id": pending_id,
    })
    r.assert_ok("idempotent replay ok=false", body.get("ok") is False)
    err = body.get("error") or {}
    r.assert_ok("idempotent code=IDEMPOTENT_HIT", err.get("code") == "IDEMPOTENT_HIT", err.get("code", ""))

    r.step("17", f"GET /order/{pending_ticket}  (live pending)")
    code, body = get(f"/order/{pending_ticket}")
    r.assert_ok("order get ok=true", body.get("ok") is True)
    odata = body.get("data") or {}
    r.assert_ok("order state=pending", odata.get("state") == "pending", str(odata.get("state")))
    r.assert_ok("order side=buy_limit", odata.get("side") == "buy_limit")

    r.step("18", "POST /order/place  bad SL distance → INVALID_STOPS")
    if spec["stops_level_points"] == 0:
        r.info(f"broker reports stops_level_points=0 (no minimum) — INVALID_STOPS test not applicable; soft-pass")
        r.assert_ok("INVALID_STOPS test (broker-permissive: stops_level=0)", True, "skipped")
    else:
        # Use a fully distinct id (no shared prefix with pending_id) to avoid
        # the broker's 16-char comment-truncation idempotency collision.
        bad_sl_id = f"bad-{int(time.time() * 1000) % 1_000_000}"
        bad_sl = round(entry_pl - point * 1, digits)
        code, body = post("/order/place", {
            "symbol": SYMBOL, "side": "buy_limit", "lots": min_lot,
            "entry_price": entry_pl, "stop_loss": bad_sl, "take_profit": tp_pl,
            "magic": MAGIC, "client_order_id": bad_sl_id,
        })
        if body.get("ok") is True:
            # Broker accepted — clean up and soft-pass
            post("/order/cancel", {"ticket": (body.get("data") or {}).get("order")})
            r.assert_ok("INVALID_STOPS guard (broker accepted tight SL — soft pass)", True, "broker-permissive")
        else:
            r.assert_ok("INVALID_STOPS rejected",
                        (body.get("error") or {}).get("code") in ("INVALID_STOPS", "REJECTED"),
                        (body.get("error") or {}).get("code", ""))

    r.step("19", f"POST /order/modify  ticket={pending_ticket}  (change SL/TP/entry)")
    new_entry = round(entry_pl - point * 50, digits)
    new_sl = round(new_entry - stops_pts * point * 3, digits)
    new_tp = round(new_entry + stops_pts * point * 6, digits)
    code, body = post("/order/modify", {
        "ticket": pending_ticket,
        "entry_price": new_entry,
        "stop_loss": new_sl,
        "take_profit": new_tp,
    })
    r.assert_ok("modify pending ok=true", body.get("ok") is True, str(body.get("error")))

    r.step("20", "GET /order/{ticket}  verify modification took")
    code, body = get(f"/order/{pending_ticket}")
    odata = body.get("data") or {}
    r.assert_ok("entry updated", abs((odata.get("entry_price") or 0) - new_entry) < point * 2,
                f"got {odata.get('entry_price')}")
    r.assert_ok("SL updated", abs((odata.get("stop_loss") or 0) - new_sl) < point * 2,
                f"got {odata.get('stop_loss')}")
    r.assert_ok("TP updated", abs((odata.get("take_profit") or 0) - new_tp) < point * 2,
                f"got {odata.get('take_profit')}")

    r.step("21", f"GET /orders?magic={MAGIC}  shows pending ticket")
    code, body = get(f"/orders?magic={MAGIC}")
    found = [o for o in (body.get("data") or {}).get("orders", []) if o.get("ticket") == pending_ticket]
    r.assert_ok("pending appears in /orders", len(found) == 1)

    r.step("22", f"POST /order/cancel  ticket={pending_ticket}")
    code, body = post("/order/cancel", {"ticket": pending_ticket})
    r.assert_ok("cancel ok=true", body.get("ok") is True, str(body.get("error")))

    r.step("23", f"GET /order/{pending_ticket}  → state=cancelled")
    code, body = get(f"/order/{pending_ticket}")
    r.assert_ok("cancelled order still queryable", body.get("ok") is True, str(body.get("error")))
    odata = body.get("data") or {}
    r.assert_ok("state in {cancelled,rejected,expired}",
                odata.get("state") in ("cancelled", "rejected", "expired"),
                str(odata.get("state")))

    # =========================================================
    # 7. PENDING SELL_STOP variant
    # =========================================================
    sell_stop_id = f"{client_id_base}-ss"
    entry_ss = round(bid - safe_offset * 4, digits)  # well below — sell_stop fires going down
    r.step("24", f"POST /order/place  sell_stop @ {entry_ss}")
    code, body = post("/order/place", {
        "symbol": SYMBOL, "side": "sell_stop", "lots": min_lot,
        "entry_price": entry_ss,
        "stop_loss": round(entry_ss + stops_pts * point * 3, digits),
        "take_profit": round(entry_ss - stops_pts * point * 6, digits),
        "magic": MAGIC, "client_order_id": sell_stop_id,
    })
    r.assert_ok("sell_stop place ok=true", body.get("ok") is True, str(body.get("error")))
    ss_ticket = (body.get("data") or {}).get("order")

    if ss_ticket:
        r.step("25", f"POST /order/cancel  sell_stop ticket={ss_ticket}")
        code, body = post("/order/cancel", {"ticket": ss_ticket})
        r.assert_ok("sell_stop cancel ok=true", body.get("ok") is True)

    # =========================================================
    # 8. MARKET BUY lifecycle
    # =========================================================
    mkt_id = f"{client_id_base}-mb"
    r.step("26", f"POST /order/place  buy_market lots={min_lot * 2}")
    # use 2 × min_lot so we can test partial close
    place_lots = round(min_lot * 2 / lot_step) * lot_step
    code, body = post("/order/place", {
        "symbol": SYMBOL, "side": "buy_market", "lots": place_lots,
        "magic": MAGIC, "client_order_id": mkt_id,
        "deviation_points": 30,
    })
    if not body.get("ok"):
        err = body.get("error") or {}
        if err.get("code") == "MARKET_CLOSED":
            r.info("MARKET_CLOSED — skipping market lifecycle")
            position_ticket: int | None = None
        else:
            r.assert_ok(f"market buy place (expected ok)", False, f"{err.get('code')} {err.get('message')}")
            position_ticket = None
    else:
        r.assert_ok("market buy place ok=true", True)
        position_ticket = (body.get("data") or {}).get("position")
        r.assert_ok("market buy returned position ticket", isinstance(position_ticket, int) and position_ticket > 0,
                    str(position_ticket))
        fill_price = (body.get("data") or {}).get("price")
        r.info(f"position={position_ticket} fill={fill_price}")

    if position_ticket:
        r.step("27", f"GET /position/{position_ticket}")
        code, body = get(f"/position/{position_ticket}")
        r.assert_ok("position get ok=true", body.get("ok") is True, str(body.get("error")))
        pdata = body.get("data") or {}
        r.assert_ok("position side=buy", pdata.get("side") == "buy", str(pdata.get("side")))
        r.assert_ok("position lots=place_lots", abs((pdata.get("lots") or 0) - place_lots) < lot_step / 2)
        entry_actual = pdata.get("entry_price") or 0

        r.step("28", "POST /position/modify  set SL+TP")
        sl_pos = round(entry_actual - stops_pts * point * 2, digits)
        tp_pos = round(entry_actual + stops_pts * point * 4, digits)
        code, body = post("/position/modify", {
            "ticket": position_ticket,
            "stop_loss": sl_pos,
            "take_profit": tp_pos,
        })
        r.assert_ok("position modify ok=true", body.get("ok") is True, str(body.get("error")))

        # verify
        code, body = get(f"/position/{position_ticket}")
        pdata = body.get("data") or {}
        r.assert_ok("position SL applied", abs((pdata.get("stop_loss") or 0) - sl_pos) < point * 2,
                    f"got {pdata.get('stop_loss')}")
        r.assert_ok("position TP applied", abs((pdata.get("take_profit") or 0) - tp_pos) < point * 2,
                    f"got {pdata.get('take_profit')}")

        r.step("29", f"POST /position/close  PARTIAL ({min_lot} of {place_lots})")
        code, body = post("/position/close", {
            "ticket": position_ticket,
            "volume": min_lot,
            "deviation_points": 30,
        })
        partial_ok = body.get("ok") is True
        r.assert_ok("partial close ok=true", partial_ok, str(body.get("error")))
        time.sleep(0.5)

        if partial_ok:
            # Find the remaining position by magic — its ticket may have changed
            code, body = get(f"/positions?magic={MAGIC}")
            remaining = [p for p in (body.get("data") or {}).get("positions") or []
                         if p.get("client_order_id", "").startswith(mkt_id[:14])
                         or p.get("comment", "").startswith(f"atlas:{mkt_id}"[:16])]
            if remaining:
                pos_after = remaining[0]
                remaining_ticket = pos_after["ticket"]
                r.assert_ok("remaining position after partial close",
                            abs(pos_after["lots"] - (place_lots - min_lot)) < lot_step / 2,
                            f"lots={pos_after['lots']} ticket={remaining_ticket}")
            else:
                r.info("could not find remaining position by comment — using original ticket")
                remaining_ticket = position_ticket
        else:
            remaining_ticket = position_ticket

        r.step("30", f"POST /position/close  FULL remainder ticket={remaining_ticket}")
        code, body = post("/position/close", {
            "ticket": remaining_ticket,
            "deviation_points": 30,
        })
        r.assert_ok("full close ok=true", body.get("ok") is True, str(body.get("error")))

        time.sleep(0.5)
        r.step("31", f"GET /position/{remaining_ticket}  → POSITION_NOT_FOUND")
        code, body = get(f"/position/{remaining_ticket}")
        r.assert_ok("closed position not found", body.get("ok") is False)
        r.assert_ok("code=POSITION_NOT_FOUND", (body.get("error") or {}).get("code") == "POSITION_NOT_FOUND",
                    (body.get("error") or {}).get("code", ""))

    # =========================================================
    # 9. MARKET SELL lifecycle (quick)
    # =========================================================
    sell_id = f"{client_id_base}-ms"
    r.step("32", f"POST /order/place  sell_market lots={min_lot}")
    code, body = post("/order/place", {
        "symbol": SYMBOL, "side": "sell_market", "lots": min_lot,
        "magic": MAGIC, "client_order_id": sell_id,
        "deviation_points": 30,
    })
    sell_pos: int | None = None
    if body.get("ok"):
        sell_pos = (body.get("data") or {}).get("position")
        r.assert_ok("sell_market ok=true", True)
        r.info(f"sell position={sell_pos}")
    else:
        err = body.get("error") or {}
        if err.get("code") == "MARKET_CLOSED":
            r.info("MARKET_CLOSED — skipping sell market lifecycle")
        else:
            r.assert_ok("sell_market place", False, f"{err.get('code')} {err.get('message')}")

    if sell_pos:
        r.step("33", f"POST /position/close  sell_pos={sell_pos}")
        code, body = post("/position/close", {"ticket": sell_pos, "deviation_points": 30})
        r.assert_ok("close sell position ok=true", body.get("ok") is True, str(body.get("error")))

    # =========================================================
    # 10. NEGATIVE PATHS
    # =========================================================
    BAD = 99999999

    r.step("34", f"GET /order/{BAD}  → ORDER_NOT_FOUND")
    code, body = get(f"/order/{BAD}")
    r.assert_ok("nonexistent order ok=false", body.get("ok") is False)
    r.assert_ok("code=ORDER_NOT_FOUND", (body.get("error") or {}).get("code") == "ORDER_NOT_FOUND",
                (body.get("error") or {}).get("code", ""))

    r.step("35", f"GET /position/{BAD}  → POSITION_NOT_FOUND")
    code, body = get(f"/position/{BAD}")
    r.assert_ok("nonexistent position ok=false", body.get("ok") is False)
    r.assert_ok("code=POSITION_NOT_FOUND", (body.get("error") or {}).get("code") == "POSITION_NOT_FOUND",
                (body.get("error") or {}).get("code", ""))

    r.step("36", f"POST /order/cancel  ticket={BAD} (nonexistent)")
    code, body = post("/order/cancel", {"ticket": BAD})
    r.assert_ok("cancel nonexistent ok=false", body.get("ok") is False)
    r.assert_ok("cancel error code in {ORDER_NOT_FOUND,REJECTED}",
                (body.get("error") or {}).get("code") in ("ORDER_NOT_FOUND", "REJECTED"),
                (body.get("error") or {}).get("code", ""))

    r.step("37", f"POST /position/modify  ticket={BAD} (nonexistent)")
    code, body = post("/position/modify", {"ticket": BAD, "stop_loss": 1.0})
    r.assert_ok("modify nonexistent position ok=false", body.get("ok") is False)
    r.assert_ok("modify error code in {POSITION_NOT_FOUND,REJECTED}",
                (body.get("error") or {}).get("code") in ("POSITION_NOT_FOUND", "REJECTED"),
                (body.get("error") or {}).get("code", ""))

    r.step("38", f"POST /position/close  ticket={BAD} (nonexistent)")
    code, body = post("/position/close", {"ticket": BAD})
    r.assert_ok("close nonexistent position ok=false", body.get("ok") is False)
    r.assert_ok("close error code in {POSITION_NOT_FOUND,REJECTED}",
                (body.get("error") or {}).get("code") in ("POSITION_NOT_FOUND", "REJECTED"),
                (body.get("error") or {}).get("code", ""))

    # =========================================================
    # 11. FINAL RECONCILE — should be empty again
    # =========================================================
    r.step("39", f"GET /orders?magic={MAGIC}  (should be empty)")
    code, body = get(f"/orders?magic={MAGIC}")
    final_orders = (body.get("data") or {}).get("orders") or []
    r.assert_ok("final orders empty", len(final_orders) == 0, f"got {len(final_orders)}")

    r.step("40", f"GET /positions?magic={MAGIC}  (should be empty)")
    code, body = get(f"/positions?magic={MAGIC}")
    final_pos = (body.get("data") or {}).get("positions") or []
    r.assert_ok("final positions empty", len(final_pos) == 0, f"got {len(final_pos)}")

    return r.summary()


if __name__ == "__main__":
    sys.exit(main())
