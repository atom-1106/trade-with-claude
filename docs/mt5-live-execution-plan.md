# MT5 live execution — implementation plan

**Status:** Implemented (2026-06-13) on branch `feature/mt5-broker`  
**Design:** [mt5-integration-design.md](./mt5-integration-design.md)  
**Operator guide:** [SETUP.md §10](../SETUP.md#10-optional-mt5-live-execution)  
**Sidecar API:** [mt5-broker/README.md](../mt5-broker/README.md) · [openapi.json](../mt5-broker/openapi.json)

This document is the plan that was followed to wire Atlas paper setups to real
MT5 orders. It records phases, endpoints, agent integration points, and
verification steps so future work (prod cutover, partial close, webhook push)
can extend without re-discovering context.

---

## Goal

When `MT5_LIVE_EXECUTION_ENABLED=true` (dashboard toggle):

1. **Armed** setups → pending MT5 orders sized from risk USD and drift-translated levels.
2. **Updates** → modify pending order or open position SL/TP on the broker.
3. **Cancels** → cancel pending or market-close open position.
4. **Fills / closes** → 30s reconciler drives `triggered_open` and `closed` in Postgres;
   candle-based entry trigger and outcome job are **disabled**.
5. **Session loss cap** → auto-OFF when magic-filtered realized loss exceeds configured USD.

When toggle is **OFF**, all broker hooks no-op; paper lifecycle unchanged.

---

## Architecture

```
Dashboard (9103)  POST /api/broker/live-execution
       │
Worker (9102)     brokerService · brokerReconciler (30s) · sessionLossGuard
       │            driftTranslate · symbolAlias · toolGateShapeResolve
       │            proposeMutate / reevaluator / outcomeJob (gated)
       ▼
Mt5Client         trading-agent/src/broker/mt5/client.ts
       │ HTTP
       ▼
Python sidecar    mt5-broker/ :8770
       │ MetaTrader5
       ▼
MT5 terminal      (Windows, logged-in account)
```

**DB:** `setups.payload.broker` (JSONB ticket/state), `broker_exec_session`,
`broker_action_log` (migration `016_broker_exec_session.sql`).

---

## Implementation phases (completed)

| Phase | Deliverable | Key paths |
| ----- | ----------- | --------- |
| 1 | Typed sidecar + TS client | `mt5-broker/`, `trading-agent/src/broker/mt5/` |
| 2 | Config + migration + dashboard toggle | `env.ts`, `016_*.sql`, `brokerLiveExecution.ts`, `configRegistry.ts` |
| 3 | Drift + sizing + alias | `driftTranslate.ts`, `sizeOrder.ts`, `symbolAlias.ts`, `brokerSymbolConfig.ts` |
| 4 | Lifecycle orchestrator | `brokerService.ts`, hooks in `proposeMutate.ts`, reevaluator, mutations |
| 5 | Reconciler + loss cap | `brokerReconciler.ts`, `sessionLossGuard.ts`, `pnl.py` |
| 6 | Close-price fix (P0) | `GET /position/{ticket}/close-deal`, `brokerCloseOutcome.ts` |
| 7 | Tests + walkthrough scripts | `tests/broker.*`, `scripts/mt5-lifecycle-walkthrough.ts` |

Rollback for any phase: set `MT5_LIVE_EXECUTION_ENABLED=false` in dashboard.

---

## Sidecar HTTP endpoints

Base URL default: `http://127.0.0.1:8770`. All responses: `{ ok, data }` or `{ ok, error }`.

### Health & symbol

| Method | Path | Purpose |
| ------ | ---- | ------- |
| GET | `/health` | Liveness, `mt5_connected`, account snapshot |
| GET | `/symbol/{symbol}` | Lot step, tick size/value, stops level, trade mode |
| GET | `/symbol/{symbol}/tick` | Live bid/ask (drift side selection, gate-shape fallback) |
| GET | `/symbol/{symbol}/candles?timeframe=&count=&end_time=` | OHLC bars for drift translation |

### Orders & positions

| Method | Path | Purpose |
| ------ | ---- | ------- |
| POST | `/order/place` | Pending or market; idempotent via `magic` + `client_order_id` → comment `atlas:<id>` |
| POST | `/order/modify` | Pending entry/SL/TP |
| POST | `/order/cancel` | Remove pending order |
| POST | `/position/modify` | Open position SL/TP |
| POST | `/position/close` | Full or partial market close |
| GET | `/order/{ticket}` | Pending or historical order state |
| GET | `/position/{ticket}` | Open position + unrealized PnL |

### Reconciliation & P/L

| Method | Path | Purpose |
| ------ | ---- | ------- |
| GET | `/orders?magic=` | Pending orders for reconciler |
| GET | `/positions?magic=` | Open positions for reconciler |
| GET | `/order/by-client-id?magic=&client_order_id=` | Lookup pending by setup id |
| GET | `/position/by-client-id?magic=&client_order_id=` | Lookup open position by setup id |
| GET | `/position/{ticket}/close-deal?magic=` | **Closing deal** price + realized USD after position gone |
| GET | `/account/pnl-summary?magic=&session_from=` | Session/today/week P/L for loss cap + dashboard panel |

### Canonical error codes (selected)

| Code | Retry? | Notes |
| ---- | ------ | ----- |
| `IDEMPOTENT_HIT` | no | Treat as success; use `existing_ticket` |
| `CLOSE_DEAL_NOT_FOUND` | yes | Reconciler waits next 30s tick |
| `POSITION_STILL_OPEN` | yes | Close-deal called while position exists |
| `INVALID_STOPS` | no | Widen SL/TP or reject setup |
| `MARKET_CLOSED` | yes | Weekend / session closed |
| `missing_broker_alias` | no | Agent-side validation before toggle ON |

Regenerate static OpenAPI after schema changes:

```powershell
cd mt5-broker
..\.venv\Scripts\python.exe -m mt5_broker.tools.export_openapi
```

Browse offline: open `mt5-broker/swagger.html` (loads `openapi.json`).

---

## Agent integration map

| Atlas event | Live ON behavior | Module |
| ----------- | ---------------- | ------ |
| Setup created (`armed`) | `placeForSetup` | `brokerService.ts` |
| Setup updated | `modifyForSetup` | `brokerService.ts` |
| Cancel (`armed`) | `cancelForSetup` | `brokerService.ts` |
| Cancel / bail (`triggered_open`) | `closeForSetup` + lineage close | `proposeMutate.ts` |
| Candle entry touch | **skipped** | `agentSetupReevaluator.ts` |
| Outcome job SL/TP scan | **skipped** | `outcomeJob.ts` |
| Pending missing on broker | Re-place | `brokerReconciler.ts` |
| Position appeared (armed) | `onBrokerFill` → `triggered_open` | `brokerReconciler.ts` |
| Position gone (`triggered_open`) | `close-deal` → `onBrokerClose` → `closed` + R | `brokerReconciler.ts` |
| Toggle ON | Validate aliases, start session, sidecar health | `brokerLiveExecution.ts` |
| Toggle OFF | Cancel all pending by magic | `brokerService.cancelAllPendingOnToggleOff` |
| Loss cap breached | Auto-OFF + cancel pending | `sessionLossGuard.ts` |

### Drift translation

Config: `MT5_DRIFT_TIMEFRAMES` (default `5min,15min,1h`), `MT5_MAX_DRIFT_PIPS`,
`MT5_ATLAS_REF_MAX_AGE_MS`.

Per TF: `offset = MT5_bar_close − TwelveData_bar_close` (aligned bars).  
**Drift** = mean(offsets). Shift entry/stop/target in broker coordinates only.

### Close price (P0 fix)

Previously the reconciler passed **entry** as exit price when MT5 closed a trade.
Now it calls `/position/{ticket}/close-deal`, records actual fill price, infers
`sl_hit` / `tp_hit` / `manual_close`, and writes `exit_price` + `realized_r`.

---

## Environment variables (agent)

| Variable | Default | Role |
| -------- | ------- | ---- |
| `MT5_LIVE_EXECUTION_ENABLED` | `false` | Master toggle (dashboard overrides via Redis/config) |
| `MT5_BROKER_URL` | `http://127.0.0.1:8770` | Sidecar base URL |
| `MT5_BROKER_MAGIC` | `420692` | Demo magic; isolate envs |
| `MT5_BROKER_TIMEOUT_MS` | `8000` | HTTP timeout |
| `MT5_SESSION_LOSS_CAP_USD` | `50` | Auto-OFF threshold |
| `MT5_SYMBOL_ALIAS_JSON` | EUR/USD, XAU/USD, BTC/USD | Atlas symbol → broker symbol |
| `MT5_RISK_USD_BY_SYMBOL_JSON` | BTC/XAU: 15 | Per-symbol risk budget |
| `MT5_DRIFT_TIMEFRAMES` | `5min,15min,1h` | Multi-bar drift |
| `MT5_TOOL_GATE_SHAPE_MAX_AGE_MS` | `300000` | Redis snapshot staleness for gate fallback |

---

## Verification checklist

### Sidecar

```powershell
Invoke-WebRequest http://127.0.0.1:8770/health -UseBasicParsing
Invoke-WebRequest "http://127.0.0.1:8770/position/999999/close-deal?magic=420692" -UseBasicParsing
# Expect CLOSE_DEAL_NOT_FOUND (route live)
```

### Agent (toggle OFF — plumbing only)

```powershell
cd trading-agent
npx vitest run tests/broker.
npx tsx scripts/mt5-lifecycle-walkthrough.ts
```

### Agent (toggle ON — market hours)

1. Dashboard → MT5 Live Execution → Test Connection → Enable.
2. Create armed setup; confirm pending in MT5 + `broker_action_log`.
3. Let fill or modify; confirm `triggered_open`.
4. SL/TP or manual close; confirm `closed` with correct `exit_price` / `realized_r`.

Cleanup test setups: `npx tsx scripts/cleanup-walkthrough-setups.ts`

---

## Deferred / follow-ups

1. **M9 manual close PnL** — `proposeMutate` may still record candle-based exit before
   `closeForSetup` returns broker fill; align with `closeForSetup` price.
2. **Envelope cancel on `triggered_open`** — status semantics vs tool path.
3. **Partial close** — `closePosition({ volume })` when Atlas supports scale-out.
4. **Push vs poll** — long-poll or SSE on sidecar instead of 30s reconciler.
5. **Prod magic** — promote `420692` → `420691` after demo soak.

---

## Related files

| File | Role |
| ---- | ---- |
| `trading-agent/src/broker/brokerService.ts` | Place/modify/cancel/close orchestration |
| `trading-agent/src/broker/brokerReconciler.ts` | 30s sync loop |
| `trading-agent/src/broker/driftTranslate.ts` | Multi-TF drift |
| `trading-agent/src/broker/brokerCloseOutcome.ts` | Exit R + outcome inference |
| `trading-agent/scripts/mt5-lifecycle-walkthrough.ts` | E2E lifecycle script |
| `mt5-broker/mt5_broker/ops.py` | All sidecar operations |
| `mt5-broker/tests/integration/full_endpoint_smoke.py` | Live sidecar smoke |
