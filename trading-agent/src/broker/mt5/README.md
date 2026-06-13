# MT5 broker — TypeScript client

Thin typed HTTP client for the [Python sidecar](../../../../mt5-broker/README.md).
Talks to `http://127.0.0.1:8770` (configurable).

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
  clientOrderId: `setup-${setupId}`,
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
clamped to `[minLot, maxLot]`.

For non-USD-quote symbols on a USD account (e.g. `USD/JPY`), pass
`quoteToAccountFx` so risk-per-lot stays in account currency. Default 1.0
(correct for `*/USD` symbols on a USD account).

If even `min_lot` would exceed the risk budget, returns
`{ ok: false, reason: "min_lot_exceeds_risk" }`. Callers decide whether to
bump risk, increase stop distance, or skip the trade.

## Idempotency

The wrapper takes `clientOrderId` as primitive — caller chooses the format.
Recommended pattern when this is wired into setups:
`clientOrderId = setupId` (24-char uuid). The sidecar stores it as
`atlas:<clientOrderId>` in the MT5 comment. Replays of the same place call
return `IDEMPOTENT_HIT` with the matched ticket — caller no-ops.

**The wrapper takes primitives only — no `setupId`, no DB writes, no Atlas-
specific knowledge.** The future integration layer (different sprint) maps
setupId ↔ ticket in `setups.payload.broker`. See
[docs/mt5-integration-design.md](../../../../docs/mt5-integration-design.md).

## Future call sites (not wired this sprint)

| Atlas action                                                               | Broker call                                                     |
| -------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `proposeMutate.proposeSetup` (after `insertSetup`)                         | `placeOrder({ side: ..._limit, ... })`                          |
| `proposeMutate.mutateSetup action=update` (currentEntry/stop/target patch) | `modifyOrder` if `armed`; `modifyPosition` if `triggered_open`  |
| `proposeMutate.mutateSetup action=cancel` (when `armed`)                   | `cancelOrder`                                                   |
| Trigger detection (`agentSetupReevaluator`)                                | replaced by broker fill webhook                                 |
| Outcome detection (`outcomeJob`)                                           | replaced by broker close webhook (positions auto-closed by MT5) |

## Tests

```pwsh
cd trading-agent
npx vitest run tests/broker.mt5.client.test.ts tests/broker.mt5.sizeOrder.test.ts
```

20 unit tests. Live integration walkthrough:

```pwsh
$env:MT5_INTEGRATION = "1"
npx tsx scripts/mt5-integration-test.ts
```

Requires the Python sidecar running with a demo MT5 terminal.
