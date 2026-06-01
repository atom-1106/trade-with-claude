#!/usr/bin/env tsx
/**
 * MT5 broker integration walkthrough — runs against a LIVE demo MT5 sidecar.
 *
 * Skipped unless `MT5_INTEGRATION=1` is set. Set the broker URL via
 * `MT5_BROKER_URL`. Tests must be run on a Windows host with the MT5 terminal
 * running, logged into a demo account, and the sidecar started via
 * `mt5-broker/start-broker.ps1`.
 *
 * Walkthrough:
 *   1. Health
 *   2. Symbol spec
 *   3. sizeOrder()
 *   4. Place pending limit (idempotent — second call returns IDEMPOTENT_HIT)
 *   5. Modify pending SL/TP
 *   6. Cancel pending
 *   7. Place market order
 *   8. Modify position SL
 *   9. Close position
 *  10. Reconcile by magic
 */
import { Mt5Client, sizeOrder } from "../src/broker/mt5/index.js";

const enabled = process.env.MT5_INTEGRATION === "1";
if (!enabled) {
  console.log("MT5_INTEGRATION!=1 — skipping. Set it to '1' to run against a live demo broker.");
  process.exit(0);
}

const baseUrl = process.env.MT5_BROKER_URL ?? "http://127.0.0.1:8770";
const symbol = process.env.MT5_INTEGRATION_SYMBOL ?? "EURUSD";
const magic = Number.parseInt(process.env.MT5_BROKER_MAGIC ?? "420693", 10); // 420693 = integration-test
const riskUSD = Number.parseFloat(process.env.MT5_INTEGRATION_RISK_USD ?? "5");
const clientId = `it-${Date.now()}`;

const client = new Mt5Client({ baseUrl, timeoutMs: 15_000 });

function step(n: number, label: string) {
  console.log(`\n──── step ${n}: ${label} ────`);
}

async function main(): Promise<void> {
  step(1, "health");
  const h = await client.getHealth();
  if (!h.ok) throw new Error(`health failed: ${h.error.code} ${h.error.message}`);
  console.log("health:", JSON.stringify(h.data, null, 2));
  if (!h.data.mt5Connected) {
    throw new Error("MT5 terminal not connected — start the terminal and retry.");
  }

  step(2, `symbol spec for ${symbol}`);
  const s = await client.getSymbolSpec(symbol);
  if (!s.ok) throw new Error(`symbol failed: ${s.error.code} ${s.error.message}`);
  console.log("spec:", JSON.stringify(s.data, null, 2));
  const spec = s.data;

  step(3, "sizeOrder");
  // Pick a tight stop ~50 ticks away to exercise sizing.
  const refMid = (h.data.account?.balance ?? 10_000) > 0 ? 0 : 0; // unused
  void refMid;
  // Derive entry/stop from current tick — but we don't have a tick endpoint;
  // use spec.point × small offset around a placeholder. The actual numbers
  // here will be ignored by step 4 (we'll re-derive there).
  const fakeEntry = 1.10;
  const fakeStop = 1.10 - 50 * spec.tickSize;
  const sized = sizeOrder({ spec, riskUSD, entry: fakeEntry, stop: fakeStop });
  console.log("sized:", sized);
  if (!sized.ok) {
    console.warn("sizeOrder rejected — using min_lot for demo placement");
  }
  const lots = sized.ok ? sized.lots : spec.minLot;

  // For pending order: place 100 ticks AWAY from market (stop+limit safe distance)
  // — use a price that's far enough from current to never fill. We'll fetch a
  // reference via symbol spec only; brokers don't expose tick via this client.
  // Strategy: ask broker for a market order quickly to learn current price,
  // then derive a non-fillable pending. (Skips need for a /tick endpoint.)

  step(4, "place pending buy_limit (well below market)");
  // Use a clearly non-fillable price: 1000 ticks below 1.000.
  const entryPrice = 1.0 - 1000 * spec.tickSize;
  const stopLoss = entryPrice - 100 * spec.tickSize;
  const takeProfit = entryPrice + 200 * spec.tickSize;
  const place1 = await client.placeOrder({
    symbol, side: "buy_limit", lots, entryPrice, stopLoss, takeProfit, magic, clientOrderId: clientId,
  });
  if (!place1.ok) throw new Error(`place1 failed: ${place1.error.code} ${place1.error.message}`);
  console.log("placed order:", place1.data.order);
  const ticket = place1.data.order;

  step(4.5 as unknown as number, "place again with same clientOrderId — expect IDEMPOTENT_HIT");
  const place2 = await client.placeOrder({
    symbol, side: "buy_limit", lots, entryPrice, stopLoss, takeProfit, magic, clientOrderId: clientId,
  });
  if (place2.ok) throw new Error("expected IDEMPOTENT_HIT but order was placed again");
  if (place2.error.code !== "IDEMPOTENT_HIT") {
    throw new Error(`expected IDEMPOTENT_HIT got ${place2.error.code}`);
  }
  console.log("idempotency OK; existing ticket:", place2.error.existingTicket);

  step(5, "modify pending SL");
  const newSL = entryPrice - 80 * spec.tickSize;
  const mod = await client.modifyOrder({ ticket, stopLoss: newSL });
  if (!mod.ok) throw new Error(`modify failed: ${mod.error.code} ${mod.error.message}`);
  console.log("modified");

  step(6, "cancel pending");
  const cancel = await client.cancelOrder(ticket);
  if (!cancel.ok) throw new Error(`cancel failed: ${cancel.error.code} ${cancel.error.message}`);
  console.log("cancelled");

  step(7, "place market buy (will fill immediately)");
  const mktId = `${clientId}-mkt`;
  const mkt = await client.placeOrder({
    symbol, side: "buy_market", lots, magic, clientOrderId: mktId, deviationPoints: 30,
  });
  if (!mkt.ok) {
    if (mkt.error.code === "MARKET_CLOSED") {
      console.log("market closed — skipping steps 8+9");
      return;
    }
    throw new Error(`market place failed: ${mkt.error.code} ${mkt.error.message}`);
  }
  const positionTicket = mkt.data.position;
  console.log("position opened:", positionTicket);

  step(8, "modify position SL");
  // SL ~50 ticks below fill price.
  const modPos = await client.modifyPosition({
    ticket: positionTicket,
    stopLoss: mkt.data.price - 50 * spec.tickSize,
  });
  if (!modPos.ok) {
    console.warn(`modify position warning: ${modPos.error.code} ${modPos.error.message}`);
  } else {
    console.log("position SL set");
  }

  step(9, "close position");
  const close = await client.closePosition({ ticket: positionTicket });
  if (!close.ok) throw new Error(`close failed: ${close.error.code} ${close.error.message}`);
  console.log("closed");

  step(10, `reconcile by magic ${magic}`);
  const orders = await client.listOrdersByMagic(magic);
  const positions = await client.listPositionsByMagic(magic);
  console.log("open orders:", orders.ok ? orders.data.orders.length : orders.error);
  console.log("open positions:", positions.ok ? positions.data.positions.length : positions.error);

  console.log("\n✓ integration walkthrough complete.");
}

main().catch((e) => {
  console.error("\n✗ integration walkthrough FAILED");
  console.error(e);
  process.exit(1);
});
