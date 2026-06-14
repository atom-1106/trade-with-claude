# MT5 broker — TypeScript client

Thin typed HTTP client for the [Python sidecar](../../../../mt5-broker/README.md).
Talks to `http://127.0.0.1:8770` (configurable via `MT5_BROKER_URL`).

**Integration layer (live execution ON):** [brokerService.ts](../brokerService.ts),
[driftTranslate.ts](../driftTranslate.ts), [brokerReconciler.ts](../brokerReconciler.ts).

**Plan & endpoints:** [docs/mt5-live-execution-plan.md](../../../../docs/mt5-live-execution-plan.md)

## Client methods

| Method | Sidecar path |
| ------ | ------------ |
| `getHealth()` | GET `/health` |
| `getSymbolSpec(symbol)` | GET `/symbol/{symbol}` |
| `getSymbolTick(symbol)` | GET `/symbol/{symbol}/tick` |
| `getCandles(...)` | GET `/symbol/{symbol}/candles` |
| `placeOrder` / `modifyOrder` / `cancelOrder` | POST `/order/*` |
| `modifyPosition` / `closePosition` | POST `/position/*` |
| `getOrder` / `getPosition` | GET `/order|position/{ticket}` |
| `getPositionCloseDeal(ticket, magic)` | GET `/position/{ticket}/close-deal` |
| `listOrdersByMagic` / `listPositionsByMagic` | GET `/orders`, `/positions` |
| `getOrderByClientId` / `getPositionByClientId` | GET `/*/by-client-id` |
| `getPnlSummary(magic, sessionFrom?)` | GET `/account/pnl-summary` |

## Surface

```ts
import { Mt5Client, sizeOrder } from "./broker/mt5/index.js";

const client = new Mt5Client({
  baseUrl: config.MT5_BROKER_URL,
  timeoutMs: config.MT5_BROKER_TIMEOUT_MS,
});

const health = await client.getHealth();
const spec = await client.getSymbolSpec("EURUSD");

const sized = sizeOrder({
  spec: spec.ok
    ? spec.data
    : (() => {
        throw new Error("no spec");
      })(),
  riskUSD: 15,
  entry: 1.1,
  stop: 1.095,
});
if (!sized.ok) throw new Error(sized.message);

const place = await client.placeOrder({
  symbol: "EURUSD",
  side: "buy_limit",
  lots: sized.lots,
  entryPrice: 1.1,
  stopLoss: 1.095,
  takeProfit: 1.11,
  magic: config.MT5_BROKER_MAGIC,
  clientOrderId: String(setupId),
});

if (!place.ok) {
  if (place.error.code === "IDEMPOTENT_HIT") {
    // existing ticket already covers this clientOrderId — no-op
  } else {
    throw new Error(place.error.message);
  }
}
```

Every method returns a `BrokerResult<T> = { ok: true; data } | { ok: false; error }`.
The client never throws on broker failures — it always returns the discriminated
union. Throws _only_ on bugs (e.g. illegal request shape).

## Result helpers

```ts
import { isRetryable, isNoOp } from "./broker/mt5/errors.js";

if (!result.ok) {
  if (isRetryable(result.error)) /* schedule retry */ ;
  if (isNoOp(result.error)) /* treat as success */ ;
}
```

`isRetryable` covers `REQUOTE` / `TIMEOUT` / `TRANSPORT`.
`isNoOp` covers `IDEMPOTENT_HIT` / `ORDER_NOT_FOUND` / `POSITION_NOT_FOUND`.

## Sizing

`sizeOrder()` is pure and DOES NOT call the broker. Pass it the symbol spec,
risk budget, entry, and stop. Returns lots rounded DOWN to `lot_step`,
clamped to `[minLot, maxLot]` (caps at `max_lot` with warning when risk exceeded).

For non-USD-quote symbols on a USD account (e.g. `USD/JPY`), pass
`quoteToAccountFx` so risk-per-lot stays in account currency. Default 1.0
(correct for `*/USD` symbols on a USD account).

If even `min_lot` would exceed the risk budget, returns
`{ ok: false, reason: "min_lot_exceeds_risk" }`. Callers decide whether to
bump risk, increase stop distance, or skip the trade.

## Idempotency

`clientOrderId` = setup id (string). Sidecar stores `atlas:<clientOrderId>` in
the MT5 comment (truncated to broker-safe length). Replays return
`IDEMPOTENT_HIT` with `existing_ticket` — treat as success.

`brokerService.ts` maps setup lifecycle ↔ ticket in `setups.payload.broker`.

## Wired call sites (live execution ON)

| Atlas action | Broker call |
| ------------ | ----------- |
| `proposeSetup` (armed) | `brokerService.placeForSetup` |
| `mutateSetup` update | `modifyOrder` / `modifyPosition` |
| `mutateSetup` cancel (armed) | `cancelOrder` |
| `mutateSetup` cancel (triggered_open) | `closePosition` |
| Reconciler fill | `onBrokerFill` |
| Reconciler close | `getPositionCloseDeal` → `onBrokerClose` |
| Toggle OFF | `cancelAllPendingByMagic` |

Candle entry trigger and outcome job are **disabled** when live execution is ON.

## Tests

```pwsh
cd trading-agent
npx vitest run tests/broker.
```

Live integration:

```pwsh
$env:MT5_INTEGRATION = "1"
npx tsx scripts/mt5-integration-test.ts
npx tsx scripts/mt5-lifecycle-walkthrough.ts
```

Requires the Python sidecar running with a demo MT5 terminal.
