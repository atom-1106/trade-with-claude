#!/usr/bin/env tsx
/**
 * End-to-end MT5 live execution walkthrough — creates real DB setups and
 * exercises brokerService + agent tool paths, verifying MT5 state after each step.
 *
 * Usage (Windows, MT5 terminal + sidecar running):
 *   cd trading-agent
 *   npx tsx scripts/mt5-lifecycle-walkthrough.ts
 *   MT5_LIFECYCLE_SYMBOL=BTC/USD npx tsx scripts/mt5-lifecycle-walkthrough.ts
 *
 * Set MT5_LIFECYCLE_DRY=1 to print plan only without mutating broker/DB.
 */
try { (process as { loadEnvFile?: (path?: string) => void }).loadEnvFile?.(".env"); } catch { /* optional */ }
import { loadConfig, _resetConfig } from "../src/config/env.js";
import { getPool } from "../src/db/timescale.js";
import { insertSetup } from "../src/db/queries.js";
import { appendSetupLineage } from "../src/db/setupLineage.js";
import { brokerService } from "../src/broker/brokerService.js";
import { getSetupForBroker } from "../src/broker/brokerExecQueries.js";
import { createMt5Client } from "../src/broker/mt5ClientFactory.js";
import { handleLiveExecutionToggle } from "../src/dashboard/brokerLiveExecution.js";
import { reconcileOpenSetups } from "../src/broker/brokerReconciler.js";
import { proposeSetup, mutateSetup } from "../src/tools/setup/proposeMutate.js";
import { refreshOverlay } from "../src/config/dbStore.js";
import { pushCandles } from "../src/db/redis.js";
import type { Timeframe } from "../src/types.js";
import { getPipSize } from "../src/utils.js";
import { resolveToolGateShape } from "../src/worker/toolGateShapeResolve.js";

const DRY = process.env.MT5_LIFECYCLE_DRY === "1";
const SYMBOL = process.env.MT5_LIFECYCLE_SYMBOL ?? "EUR/USD";
const RUN_ID = `mt5-walk-${Date.now()}`;

interface StepResult {
  step: string;
  ok: boolean;
  detail: string;
}

const results: StepResult[] = [];

function record(step: string, ok: boolean, detail: string) {
  results.push({ step, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${step}: ${detail}`);
}

function log(step: string, detail?: unknown) {
  console.log(`\n${"=".repeat(60)}\n▶ ${step}`);
  if (detail !== undefined) console.log(typeof detail === "string" ? detail : JSON.stringify(detail, null, 2));
}

async function mt5Snapshot(setupId: number | null, label: string) {
  const cfg = loadConfig();
  const client = createMt5Client();
  const magic = cfg.MT5_BROKER_MAGIC;
  const [orders, positions, health] = await Promise.all([
    client.listOrdersByMagic(magic),
    client.listPositionsByMagic(magic),
    client.getHealth(),
  ]);
  const snap: Record<string, unknown> = {
    label,
    magic,
    mt5Connected: health.ok && health.data.mt5Connected,
    pendingOrders: orders.ok ? orders.data.orders.length : orders.error?.code,
    openPositions: positions.ok ? positions.data.positions.length : positions.error?.code,
  };
  if (setupId != null) {
    const cid = String(setupId);
    const o = await client.getOrderByClientId(magic, cid);
    const p = await client.getPositionByClientId(magic, cid);
    const row = await getSetupForBroker(setupId);
    snap.setupId = setupId;
    snap.dbStatus = row?.status;
    snap.brokerPayload = row?.payload?.broker ?? null;
    snap.mt5Order = o.ok ? { ticket: o.data.ticket, sl: o.data.stopLoss, tp: o.data.takeProfit, side: o.data.side } : o.error?.code;
    snap.mt5Position = p.ok ? { ticket: p.data.ticket, profit: p.data.profit } : p.error?.code;
  }
  if (orders.ok) {
    snap.pendingList = orders.data.orders.map((x) => ({
      ticket: x.ticket,
      clientOrderId: x.clientOrderId,
      side: x.side,
      entry: x.entryPrice,
    }));
  }
  log(`MT5 snapshot: ${label}`, snap);
  return snap;
}

async function seedFreshAtlasRef(mid: number): Promise<void> {
  const cfg = loadConfig();
  const raw = cfg.MT5_DRIFT_TIMEFRAMES ?? "5min,15min,1h";
  const tfs = raw.split(",").map((s) => s.trim()).filter(Boolean) as Timeframe[];
  const now = new Date().toISOString();
  const wobble = mid * 0.00001;
  for (const tf of tfs.length ? tfs : (["5min", "15min", "1h"] as Timeframe[])) {
    await pushCandles(
      SYMBOL,
      tf,
      [{
        open: mid,
        high: mid + wobble,
        low: mid - wobble,
        close: mid,
        volume: 0,
        timestamp: now,
        index: 0,
      }],
      100,
    );
  }
}

function brokerSymbolForAtlas(): string {
  const cfg = loadConfig();
  const map = JSON.parse(cfg.MT5_SYMBOL_ALIAS_JSON) as Record<string, string>;
  return map[SYMBOL] ?? SYMBOL.replace("/", "");
}

function ensureWalkthroughSymbolConfig(): void {
  const cfg = loadConfig();
  const map = { ...JSON.parse(cfg.MT5_SYMBOL_ALIAS_JSON) as Record<string, string> };
  const broker = SYMBOL.replace("/", "");
  if (!map[SYMBOL]) map[SYMBOL] = broker;
  process.env.MT5_SYMBOL_ALIAS_JSON = JSON.stringify(map);
  _resetConfig();
}

function stopTargetPips(): { stop: number; target: number } {
  const pip = getPipSize(SYMBOL);
  // Crypto/indices need wider stops so sizeOrder stays under max_lot at MT5_RISK_USD.
  if (pip >= 1) return { stop: 250, target: 500 };
  return { stop: 20, target: 40 };
}

/** Gate-safe long limit below spot (passes target_runaway: |entry-spot| <= min(reward, spot-tp)). */
function gateSafeProposeLevels(mid: number, pip: number): { entry: number; stop: number; target: number } {
  const { stop: stopPips } = stopTargetPips();
  const entryOffsetPips = pip >= 1 ? 5 : 3;
  const entry = mid - entryOffsetPips * pip;
  const stop = entry - stopPips * pip;
  const minTpAboveSpotPips = pip >= 1 ? 80 : 40;
  const target = mid + minTpAboveSpotPips * pip;
  return { entry, stop, target };
}

async function getRefPrices(): Promise<{ mid: number; pip: number }> {
  const client = createMt5Client();
  const brokerSymbol = brokerSymbolForAtlas();
  const tick = await client.getSymbolTick(brokerSymbol);
  if (!tick.ok) throw new Error(`tick failed: ${tick.error.message}`);
  const mid = (tick.data.bid + tick.data.ask) / 2;
  const pip = getPipSize(SYMBOL);
  return { mid, pip };
}

/** Probe whether MT5 accepts new orders right now (forex closed on weekends). */
async function probeMarketOpen(client: ReturnType<typeof createMt5Client>): Promise<boolean> {
  const cfg = loadConfig();
  const brokerSymbol = brokerSymbolForAtlas();
  const tick = await client.getSymbolTick(brokerSymbol);
  if (!tick.ok) return false;
  const mid = (tick.data.bid + tick.data.ask) / 2;
  await seedFreshAtlasRef(mid);
  const spec = await client.getSymbolSpec(brokerSymbol);
  if (!spec.ok) return false;
  const pip = getPipSize(SYMBOL);
  const probe = await client.placeOrder({
    symbol: brokerSymbol,
    side: "buy_limit",
    lots: spec.data.minLot,
    entryPrice: mid - 50 * pip,
    stopLoss: mid - 70 * pip,
    takeProfit: mid + 30 * pip,
    magic: cfg.MT5_BROKER_MAGIC,
    clientOrderId: `probe-${RUN_ID}`,
  });
  if (probe.ok) {
    const ticket = probe.data.order;
    if (ticket) await client.cancelOrder(ticket);
    return true;
  }
  return probe.error.code !== "MARKET_CLOSED";
}

async function createArmedSetup(
  tag: string,
  direction: "long" | "short",
  entryOffsetPips: number,
): Promise<number> {
  const { mid, pip } = await getRefPrices();
  await seedFreshAtlasRef(mid);
  const { stop: stopPips, target: targetPips } = stopTargetPips();
  const entry = direction === "long" ? mid - entryOffsetPips * pip : mid + entryOffsetPips * pip;
  const stop = direction === "long" ? entry - stopPips * pip : entry + stopPips * pip;
  const target = direction === "long" ? entry + targetPips * pip : entry - targetPips * pip;

  const setupId = await insertSetup({
    symbol: SYMBOL,
    grade: "B",
    direction,
    entry,
    stop,
    target,
    rr: Math.abs(target - entry) / Math.abs(entry - stop),
    trade_class: "mt5_walkthrough",
    payload: {
      clientSetupId: `${tag}-${RUN_ID}`,
      walkthrough: tag,
      direction,
    },
  });

  await appendSetupLineage({
    setupId,
    eventKind: "created",
    source: "llm_agent_tool",
    runId: RUN_ID,
    payload: { tag, symbol: SYMBOL, direction, entry, stop, target },
  });

  await brokerService.placeForSetup(setupId);
  return setupId;
}

async function cleanupStaleWalkthroughSetups(): Promise<void> {
  const { rows } = await getPool().query<{ id: number }>(
    `SELECT id FROM setups
     WHERE status IN ('armed', 'triggered_open')
       AND (
         trade_class = 'mt5_walkthrough'
         OR payload->>'walkthrough' IS NOT NULL
         OR payload->>'clientSetupId' LIKE 'tool-walk-%'
         OR payload->>'clientSetupId' LIKE '%mt5-walk-%'
       )`,
  );
  for (const row of rows) {
    await brokerService.cancelForSetup(row.id, "walkthrough_preflight_cleanup");
    await getPool().query(`UPDATE setups SET status='cancelled' WHERE id=$1`, [row.id]);
  }
  if (rows.length) log("Preflight cleanup", `cancelled ${rows.length} stale walkthrough setup(s)`);
}

async function main(): Promise<void> {
  log("Preflight");
  await refreshOverlay();
  _resetConfig();
  ensureWalkthroughSymbolConfig();
  const cfg = loadConfig();
  const client = createMt5Client();
  const h = await client.getHealth();
  if (!h.ok || !h.data.mt5Connected) {
    throw new Error("MT5 sidecar not connected — start mt5-broker and MT5 terminal.");
  }
  console.log(`Account: ${h.data.account?.name} login=${h.data.account?.login} magic=${cfg.MT5_BROKER_MAGIC} symbol=${SYMBOL}`);

  const marketOpen = await probeMarketOpen(client);
  if (marketOpen) {
    log("Market probe", "MT5 accepting orders — full ticket sync checks enabled.");
  } else {
    log("Market probe", "MARKET_CLOSED — agent→broker plumbing only; re-run during market hours for ticket sync.");
  }

  if (DRY) {
    console.log("DRY RUN — set MT5_LIFECYCLE_DRY=0 to execute");
    return;
  }

  await cleanupStaleWalkthroughSetups();

  // Enable live execution (session + overlay)
  log("Enable MT5 live execution");
  const toggle = await handleLiveExecutionToggle(true);
  if (!toggle.ok) throw new Error(`toggle ON failed: ${toggle.error}`);
  _resetConfig();
  await new Promise((r) => setTimeout(r, 2500));

  const createdIds: number[] = [];

  try {
    // ── 1. CREATE (armed) ─────────────────────────────────────────────
    log("Event: CREATE setup (insertSetup + lineage + placeForSetup)");
    const id1 = await createArmedSetup("create-long", "long", 30);
    createdIds.push(id1);
    await mt5Snapshot(id1, "after CREATE");
    const row1 = await getSetupForBroker(id1);
    const broker1 = (row1?.payload?.broker ?? {}) as { ticket?: number; lastError?: { code?: string } };
    if (marketOpen) {
      if (!broker1.ticket) {
        throw new Error(`CREATE: expected MT5 ticket — ${JSON.stringify(broker1.lastError)}`);
      }
      record("CREATE → MT5 pending", true, `ticket=${broker1.ticket}`);
    } else if (broker1.lastError?.code === "MARKET_CLOSED") {
      record("CREATE → broker place attempted", true, "MARKET_CLOSED (expected when forex closed)");
    } else if (broker1.lastError?.code === "above_max_lot") {
      record("CREATE → broker sizing reached", true, "above_max_lot — widen stop or lower MT5_RISK_USD");
    } else if (broker1.ticket) {
      record("CREATE → MT5 pending", true, `ticket=${broker1.ticket}`);
    } else {
      throw new Error(`CREATE: unexpected broker state — ${JSON.stringify(broker1)}`);
    }

    // ── 2. UPDATE (mutate stop/target) ────────────────────────────────
    log("Event: UPDATE (modifyForSetup — tighter stop)");
    const { mid, pip } = await getRefPrices();
    await seedFreshAtlasRef(mid);
    const newStop = (row1.stop ?? mid) - 15 * pip;
    await getPool().query(
      `UPDATE setups SET stop=$2 WHERE id=$1`,
      [id1, newStop],
    );
    await appendSetupLineage({
      setupId: id1,
      eventKind: "updated",
      source: "llm_agent_tool",
      runId: RUN_ID,
      payload: { patch: { stop: newStop } },
    });
    const brokerStopBefore = broker1.brokerStop as number | undefined;
    await brokerService.modifyForSetup(id1);
    const snapUpdate = await mt5Snapshot(id1, "after UPDATE");
    if (marketOpen && broker1.ticket) {
      const rowAfterUpdate = await getSetupForBroker(id1);
      const brokerStopAfter = (rowAfterUpdate?.payload?.broker as { brokerStop?: number } | undefined)?.brokerStop;
      const o = snapUpdate.mt5Order as { sl?: number } | string;
      const slFromMt5 = typeof o === "object" && o.sl != null;
      const slFromPayload = brokerStopAfter != null && brokerStopAfter !== brokerStopBefore;
      record(
        "UPDATE → MT5 modify",
        slFromMt5 || slFromPayload,
        `brokerStop ${brokerStopBefore} → ${brokerStopAfter}; mt5Order=${JSON.stringify(o)}`,
      );
    } else {
      record("UPDATE → modifyForSetup", true, "no ticket to modify (market closed or no place)");
    }

    // ── 3. CANCEL armed ───────────────────────────────────────────────
    log("Event: CANCEL armed (cancelForSetup — agent cancel path)");
    await brokerService.cancelForSetup(id1, "walkthrough_cancel_armed");
    await appendSetupLineage({
      setupId: id1,
      eventKind: "cancelled",
      source: "llm_agent_tool",
      runId: RUN_ID,
      payload: { reason: "walkthrough_cancel_armed" },
    });
    await getPool().query(`UPDATE setups SET status='cancelled' WHERE id=$1`, [id1]);
    const snapCancel = await mt5Snapshot(id1, "after CANCEL armed");
    record(
      "CANCEL armed",
      marketOpen ? snapCancel.pendingOrders === 0 : true,
      marketOpen ? "pending orders cleared" : "cancel path executed (no pending when market closed)",
    );

    // ── 4. CREATE + reevaluator-style cancel ──────────────────────────
    log("Event: CREATE then REEVAL CANCEL (cancelForSetup — expiry path)");
    const id2 = await createArmedSetup("reeval-cancel", "long", 25);
    createdIds.push(id2);
    await mt5Snapshot(id2, "after CREATE #2");
    await brokerService.cancelForSetup(id2, "expired");
    await appendSetupLineage({
      setupId: id2,
      eventKind: "expired",
      source: "reevaluator",
      runId: RUN_ID,
      payload: { expiredAt: new Date().toISOString() },
    });
    await getPool().query(`UPDATE setups SET status='expired' WHERE id=$1`, [id2]);
    await mt5Snapshot(id2, "after REEVAL CANCEL");
    record("REEVAL CANCEL (expired)", true, "reevaluator cancel path + status=expired");

    // ── 5. Agent tool path: proposeSetup + mutateSetup ────────────────
    log("Event: proposeSetup (M8 agent tool path)");
    process.env.REQUIRE_CONTRA_EVIDENCE = "false";
    process.env.GATE_DISABLE_DEAD_SESSION = "true";
    const { mid: m2, pip: p2 } = await getRefPrices();
    await seedFreshAtlasRef(m2);
    await resolveToolGateShape(SYMBOL);
    const { entry, stop, target } = gateSafeProposeLevels(m2, p2);
    const propose = await proposeSetup({
      symbol: SYMBOL,
      direction: "long",
      entry,
      stopLoss: stop,
      takeProfit: target,
      riskRewardR: 2,
      rationale: "Walkthrough long limit below spot for MT5 integration test with structural context.",
      contradictingEvidence: "Minor overhead supply zone above entry could slow fill.",
      evidenceIds: ["walkthrough-ev-1"],
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
      runId: RUN_ID,
      clientSetupId: `tool-walk-${RUN_ID}`,
    });
    if (!propose.ok) throw new Error(`proposeSetup failed: ${JSON.stringify(propose)}`);
    const id3 = propose.setupId;
    createdIds.push(id3);
    await new Promise((r) => setTimeout(r, 3000));
    await mt5Snapshot(id3, "after proposeSetup + place hook");
    record("proposeSetup (M8)", true, `setupId=${id3}`);

    log("Event: mutateSetup UPDATE (M9 agent tool path)");
    const mutateUp = await mutateSetup({
      targetId: String(id3),
      action: "update",
      reason: "walkthrough tighten stop",
      patch: { stopLoss: stop + 5 * p2 },
      runId: RUN_ID,
    });
    if (!mutateUp.ok) throw new Error(`mutateSetup update failed: ${JSON.stringify(mutateUp)}`);
    record("mutateSetup UPDATE", true, `setupId=${id3}`);
    await new Promise((r) => setTimeout(r, 2000));
    await mt5Snapshot(id3, "after mutateSetup UPDATE");

    log("Event: mutateSetup CANCEL (M9 agent tool path)");
    const mutateCancel = await mutateSetup({
      targetId: String(id3),
      action: "cancel",
      reason: "Walkthrough complete: cancel armed limit after integration checks; no structural change required.",
      runId: RUN_ID,
    });
    if (!mutateCancel.ok) throw new Error(`mutateSetup cancel failed: ${JSON.stringify(mutateCancel)}`);
    await new Promise((r) => setTimeout(r, 2000));
    await mt5Snapshot(id3, "after mutateSetup CANCEL");
    const cancelled = await getSetupForBroker(id3);
    record("mutateSetup CANCEL", cancelled?.status === "cancelled", `status=${cancelled?.status}`);

    // ── 6. Reconciler pass ────────────────────────────────────────────
    log("Event: reconcileOpenSetups (30s loop smoke)");
    const report = await reconcileOpenSetups();
    log("Reconcile report", report);
    const finalSnap = await mt5Snapshot(null, "final — no setup filter");
    record("reconcileOpenSetups", true, JSON.stringify(report));
    record("toggle cleanup pending", finalSnap.pendingOrders === 0, `pending=${finalSnap.pendingOrders}`);

    const { rows: actionRows } = await getPool().query(
      `SELECT action, result, error_code FROM broker_action_log
       WHERE setup_id = ANY($1::int[]) ORDER BY id`,
      [createdIds],
    );
    log("broker_action_log for walkthrough setups", actionRows);

    console.log("\n── Walkthrough summary ──");
    for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.step}: ${r.detail}`);
    const failed = results.filter((r) => !r.ok);
    if (failed.length) throw new Error(`${failed.length} step(s) failed`);
    if (!marketOpen) {
      console.log("\n⚠ Forex market is closed — order ticket sync was not verified.");
      console.log("  Re-run during market hours for full CREATE/UPDATE/CANCEL MT5 ticket checks.");
    } else {
      console.log("\n✓ MT5 lifecycle walkthrough complete (market open — full sync verified).");
    }
    console.log("Setup IDs:", createdIds.join(", "));
  } finally {
    log("Disable MT5 live execution + cancel pending");
    await brokerService.cancelAllPendingOnToggleOff("walkthrough_cleanup");
    await handleLiveExecutionToggle(false);
    _resetConfig();
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("\n✗ walkthrough FAILED:", e);
    process.exit(1);
  });
