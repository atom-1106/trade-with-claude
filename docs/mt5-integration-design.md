# MT5 integration design

**Status (2026-06-13):** Live execution is **shipped** behind `MT5_LIVE_EXECUTION_ENABLED`
(default off). Implementation plan: [mt5-live-execution-plan.md](./mt5-live-execution-plan.md).

Code: `trading-agent/src/broker/` (`brokerService.ts`, `driftTranslate.ts`,
`brokerReconciler.ts`, `brokerCloseOutcome.ts`, `sessionLossGuard.ts`).
Dashboard: `/api/broker/live-execution`, `/api/broker/execution-panel`.
Sidecar close price: `GET /position/{ticket}/close-deal`.

This document captures the integration between Atlas setups and MT5 orders.

The goal is to turn paper-tracked setups (rows in the `setups` table) into
real broker orders, and reconcile the two so the database always reflects the
live broker state.

## Architecture sketch

```
┌────────────────┐     proposeMutate.proposeSetup
│ Atlas worker   │─────────────────────────────────────┐
│  (tools/setup/ │                                     ▼
│  proposeMutate)│                       ┌──────────────────────┐
└────────────────┘ ◄────update/cancel────│  brokerService.ts    │ (NEW)
        │                                │  (orchestrates       │
        │  insertSetup / updateSetupCols │   wrapper + DB)      │
        ▼                                └──────────────────────┘
┌────────────────┐                                  │
│ PostgreSQL     │ ◄──── setups.payload.broker ─────┘
│  setups        │
│  setup_lineage │       reconciliation cron
│                │ ◄────────────────────────────────┐
└────────────────┘                                  │
                                                    │
                                          ┌──────────────────┐
                                          │  Mt5Client       │
                                          │  (this sprint)   │
                                          └──────────────────┘
                                                    │
                                                  HTTP
                                                    ▼
                                          ┌──────────────────┐
                                          │ Python sidecar   │
                                          │ (this sprint)    │
                                          └──────────────────┘
                                                    │
                                              MetaTrader5 lib
                                                    │
                                                    ▼
                                          ┌──────────────────┐
                                          │ MT5 terminal     │
                                          │ (broker-server)  │
                                          └──────────────────┘
```

`brokerService.ts` and the 30s reconciler (`brokerReconciler.ts`) are **implemented**.
See the plan doc for endpoint tables and verification steps.

## Setup payload extension

Add a `broker` block to `setups.payload`:

```ts
type SetupBrokerState = {
  /** Magic number used at place time. */
  magic: number;
  /** Active broker ticket. For pending → ticket from order_send.order;
   *  for triggered_open → ticket from order_send.position. Null after closure. */
  ticket: number | null;
  /** Original clientOrderId passed to the wrapper (= setupId). */
  comment: string;
  /** Lots placed. Survives partial-close updates by tracking remaining lots. */
  lots: number;
  /** ISO8601 of last successful sidecar sync. */
  lastSyncTs: string;
  /** Last broker error code (if any) — UI surfaces this for stuck setups. */
  lastError?: { code: string; message: string; ts: string };
  /** Final realised PnL in account currency, populated on closure. */
  realisedUSD?: number;
};
```

Why JSONB and not a side table:

- 1:1 relationship with setups — no need for joins.
- Query patterns are setup-scoped (open by setupId, list-by-status).
- A separate `setup_brokers` table is preferable only if we add per-setup
  history (multiple tickets due to partial fills, scale-ins). Defer.

## Lifecycle integration points

### Create — `proposeSetup` (status `armed`)

After `insertSetup` returns, call `brokerService.placeForSetup(setupId)`:

1. Read setup row (entry/stop/target/direction/symbol).
2. `getSymbolSpec` → `sizeOrder` from `risk_target_usd`.
3. `placeOrder({ side: <direction>_limit, clientOrderId: setupId, magic })`.
4. On success → write `payload.broker = {ticket, magic, comment, lots, lastSyncTs}`.
5. On `IDEMPOTENT_HIT` → record existing ticket (treat as success).
6. On retryable error → leave broker block empty; cron will retry.
7. On terminal error (`INVALID_STOPS`, `INSUFFICIENT_MARGIN`) → mark setup
   `cancelled` with reason `broker_rejected` and stamp `lastError`.

### Update — `mutateSetup action=update`

Existing flow already calls `updateSetupColumns`. Extend to:

- If `payload.broker.ticket` exists AND status is `armed` → `modifyOrder`.
- If status is `triggered_open` → `modifyPosition` (only SL/TP fields — entry
  is locked).
- On `ORDER_NOT_FOUND` → broker filled or cancelled out of band; trigger an
  immediate reconcile to find the position.

### Cancel — `mutateSetup action=cancel`

- Status `armed` → `cancelOrder`. Then `recordEarlyCancelOutcome`.
- Status `triggered_open` → `closePosition` at market. Then standard
  `recordOutcome` (post-mortem reads broker fill price, not candle-derived).

### Trigger detection — replace candle-based heuristic

Today, `agentSetupReevaluator.entryTouched` polls candles and flips
`armed → triggered_open` when a candle wick crosses entry. With broker fills:

- Replace polling with broker-side `IS_FILLED` notification (sidecar exposes
  `/orders/{ticket}` returning `state="filled"` — long-poll or websocket
  upgrade).
- Stamp `triggered_open` immediately on the actual fill price, not the wick.
- This eliminates I3 (candle-vs-broker mismatch) entirely.

### Outcome detection — replace candle-based heuristic

Today, `outcomeJob` walks candles to detect SL/TP hits. With brokers:

- Subscribe to position-closed events.
- Compute realised PnL directly from the broker (no slippage estimation).
-   `closeSource = "broker"` instead of `"candle"`.

## Drift translation (feed offset)

Atlas stores entry/stop/target in TwelveData coordinates. MT5 uses broker bar
closes that may differ slightly. At each place/modify, `driftTranslate.ts`:

1. For each TF in `MT5_DRIFT_TIMEFRAMES` (default `5min,15min,1h`), load the
   latest TwelveData bar close from Redis and the **aligned** MT5 bar close
   from `GET /symbol/{symbol}/candles`.
2. Compute `offset = MT5_close − TwelveData_close` per TF.
3. **Drift** = average of offsets. Shift entry/stop/target by that amount
   (parallel shift; DB columns unchanged).
4. Fail closed if `|drift|` exceeds `MT5_MAX_DRIFT_PIPS` or refs are stale
   (`MT5_ATLAS_REF_MAX_AGE_MS`).

Live MT5 tick mid is still fetched for limit/stop **side** selection only
(`derivePendingSide`), not for drift magnitude.

## Reconciliation cron

Runs every 30s from `startBrokerReconciler()` when live execution is ON:

1. `listOrdersByMagic` / `listPositionsByMagic` — broker state by magic.
2. Query DB: setups in `armed` or `triggered_open` with broker payload.
3. **Fill:** armed setup + open position → `onBrokerFill` → `triggered_open`.
4. **Close:** `triggered_open` + position gone → `GET /position/{ticket}/close-deal`
   for real exit price (not entry); `onBrokerClose` writes outcome + R.
5. **Re-place:** armed + no pending and no ticket → `placeForSetup`.
6. **Orphans:** pending orders with magic but no active setup → cancel.

If close-deal is not yet in MT5 history, reconciler logs `close_deal_pending`
and retries on the next tick.

## Test environments

| Env              | Magic    | MT5 account                 | Sidecar host                 |
| ---------------- | -------- | --------------------------- | ---------------------------- |
| local-dev        | `420692` | demo (Forex.com or similar) | this Windows host            |
| integration-test | `420693` | demo (separate account)     | CI-on-Windows runner         |
| prod             | `420691` | live                        | dedicated server next to MT5 |

Magics never overlap so reconciliation by magic is environment-isolated.

## Open questions (deferred)

1. **Partial-close strategy** — Atlas v3 doesn't currently propose partial
   exits. If T15/T16 (planned tier-2) introduce them, do we want
   `closePosition({ volume: half })` or full-close-then-replace? The wrapper
   supports both — agent flow needs a `mutateSetup action=partial_close`.
2. **Account-currency conversion** — symbols with non-USD profit currency on
   a USD account (e.g. EUR-quoted instruments) need an FX rate. Plan: at
   reconcile-time, fetch USDXXX from the broker tick and cache it; pass to
   `sizeOrder.quoteToAccountFx`.
3. **Symbol mapping** — Atlas uses `EUR/USD`; brokers vary (`EURUSD`,
   `EURUSD.r`, `EURUSD-pro`). Add `app_config` table column
   `mt5_symbol_alias` (JSONB map).
4. **Webhooks vs polling** — MT5 doesn't ship a webhook system out of the
   box; sidecar can implement long-poll on `/order/{ticket}/wait` or convert
   the polling cron to push via Server-Sent Events. Polling wins for v1.

## Migration plan — completed vs remaining

| Step | Status |
| ---- | ------ |
| `brokerService.ts` + migration 016 | Done |
| Wire propose/mutate/cancel | Done |
| Disable candle trigger/outcome when live ON | Done |
| Reconciler fill/close + close-deal exit price | Done |
| Dashboard toggle + execution panel | Done |
| JSONB zod validation for `payload.broker` | Deferred |
| Prod magic 420691 cutover | Deferred |
| Critic `BROKER_DRIFT` alert | Deferred |

Rollback: dashboard toggle OFF (one click).
