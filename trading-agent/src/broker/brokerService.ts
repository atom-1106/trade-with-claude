/**
 * DB-aware MT5 orchestrator — place/modify/cancel/close for setup lifecycle.
 */
import { loadConfig } from "../config/env.js";
import { getPool } from "../db/timescale.js";
import { appendSetupLineage } from "../db/setupLineage.js";
import { log } from "../utils/log.js";
import { isLiveExecutionEnabled } from "./liveExecution.js";
import { driftTranslate } from "./driftTranslate.js";
import { derivePendingSide } from "./symbolAlias.js";
import { resolveRiskUsdForSymbol } from "./brokerSymbolConfig.js";
import {
  computeRealizedR,
  inferBrokerOutcome,
  type BrokerCloseRow,
} from "./brokerCloseOutcome.js";
import { sizeOrder } from "./mt5/sizeOrder.js";
import { createMt5Client } from "./mt5ClientFactory.js";
import {
  getSetupForBroker,
  mergeSetupPayloadBroker,
  logBrokerAction,
  getActiveBrokerSession,
} from "./brokerExecQueries.js";
import { isCapBreached, checkSessionLossCap } from "./sessionLossGuard.js";
import type { SetupBrokerState } from "./brokerTypes.js";

function clientOrderId(setupId: number): string {
  return String(setupId);
}

function effectiveLevels(row: {
  direction: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  payload: Record<string, unknown>;
}): { entry: number; stop: number; target: number; direction: "long" | "short" } | null {
  const payload = row.payload;
  const lastMutation = (payload.lastMutation as Record<string, unknown> | undefined) ?? {};
  const patch = (lastMutation.patch as Record<string, unknown> | undefined) ?? {};
  const entry = typeof patch.entry === "number" ? patch.entry : row.entry;
  const stop = typeof patch.stop === "number" ? patch.stop : row.stop;
  const target = typeof patch.target === "number" ? patch.target : row.target;
  const dirRaw = String(row.direction ?? payload.direction ?? "").toLowerCase();
  const direction: "long" | "short" = dirRaw === "short" ? "short" : "long";
  if (
    typeof entry !== "number" ||
    typeof stop !== "number" ||
    typeof target !== "number" ||
    !Number.isFinite(entry)
  ) {
    return null;
  }
  return { entry, stop, target, direction };
}

async function guardChain(): Promise<{ ok: true; client: ReturnType<typeof createMt5Client> } | { ok: false }> {
  if (!isLiveExecutionEnabled()) return { ok: false };
  if (isCapBreached()) return { ok: false };
  if (await checkSessionLossCap()) return { ok: false };

  const client = createMt5Client();
  const health = await client.getHealth();
  if (!health.ok || !health.data.mt5Connected) {
    return { ok: false };
  }
  return { ok: true, client };
}

async function stampError(
  setupId: number,
  code: string,
  message: string,
): Promise<void> {
  await mergeSetupPayloadBroker(setupId, {
    lastError: { code, message, ts: new Date().toISOString() },
    lastSyncTs: new Date().toISOString(),
  });
}

async function persistBrokerState(
  setupId: number,
  patch: Partial<SetupBrokerState>,
): Promise<void> {
  const cfg = loadConfig();
  await mergeSetupPayloadBroker(setupId, {
    magic: cfg.MT5_BROKER_MAGIC,
    comment: `atlas:${setupId}`,
    lastSyncTs: new Date().toISOString(),
    ...patch,
  });
}

export async function placeForSetup(setupId: number): Promise<void> {
  const g = await guardChain();
  if (!g.ok) return;

  const row = await getSetupForBroker(setupId);
  if (!row || row.status !== "armed") return;

  const levels = effectiveLevels(row);
  if (!levels) {
    await stampError(setupId, "INVALID_SETUP", "missing entry/stop/target");
    return;
  }

  const drift = await driftTranslate(
    { symbol: row.symbol, ...levels },
    g.client,
  );
  if (!drift.ok) {
    await stampError(setupId, drift.reason, drift.message);
    return;
  }

  const specRes = await g.client.getSymbolSpec(drift.brokerSymbol);
  if (!specRes.ok) {
    await stampError(setupId, specRes.error.code, specRes.error.message);
    return;
  }

  const sized = sizeOrder({
    spec: specRes.data,
    riskUSD: resolveRiskUsdForSymbol(row.symbol),
    entry: drift.brokerEntry,
    stop: drift.brokerStop,
  });
  if (!sized.ok) {
    await stampError(setupId, sized.reason, sized.message);
    return;
  }
  if (sized.cappedAtMaxLot) {
    log.warn("placeForSetup.lots_capped_at_max", {
      setupId,
      symbol: row.symbol,
      lots: sized.lots,
      maxLot: specRes.data.maxLot,
      riskActualUSD: sized.riskActualUSD,
    });
  }

  const side = derivePendingSide(levels.direction, drift.brokerEntry, drift.mt5Mid);
  const session = await getActiveBrokerSession();
  const placeRes = await g.client.placeOrder({
    symbol: drift.brokerSymbol,
    side,
    lots: sized.lots,
    entryPrice: drift.brokerEntry,
    stopLoss: drift.brokerStop,
    takeProfit: drift.brokerTarget,
    magic: loadConfig().MT5_BROKER_MAGIC,
    clientOrderId: clientOrderId(setupId),
  });

  if (!placeRes.ok) {
    if (placeRes.error.code === "IDEMPOTENT_HIT" && placeRes.error.existingTicket) {
      await persistBrokerState(setupId, {
        ticket: placeRes.error.existingTicket,
        kind: placeRes.error.existingKind ?? "order",
        lots: sized.lots,
        atlasEntry: levels.entry,
        brokerEntry: drift.brokerEntry,
        brokerStop: drift.brokerStop,
        brokerTarget: drift.brokerTarget,
        driftPips: drift.driftPips,
        atlasRefMid: drift.atlasRefMid,
        mt5MidAtAction: drift.mt5Mid,
      });
      await logBrokerAction({
        setupId,
        sessionId: session?.id,
        action: "place",
        ticket: placeRes.error.existingTicket,
        result: "idempotent_hit",
      });
      return;
    }
    await stampError(setupId, placeRes.error.code, placeRes.error.message);
    await logBrokerAction({
      setupId,
      sessionId: session?.id,
      action: "place",
      result: "error",
      errorCode: placeRes.error.code,
    });
    if (
      placeRes.error.code === "INVALID_STOPS" ||
      placeRes.error.code === "INSUFFICIENT_MARGIN"
    ) {
      await appendSetupLineage({
        setupId,
        eventKind: "cancelled",
        source: "reevaluator",
        payload: { cancelReason: "broker_rejected", brokerError: placeRes.error.code },
      });
    }
    return;
  }

  const ticket = placeRes.data.order || placeRes.data.position;
  await persistBrokerState(setupId, {
    ticket,
    kind: placeRes.data.order ? "order" : "position",
    lots: sized.lots,
    atlasEntry: levels.entry,
    brokerEntry: drift.brokerEntry,
    brokerStop: drift.brokerStop,
    brokerTarget: drift.brokerTarget,
    driftPips: drift.driftPips,
    atlasRefMid: drift.atlasRefMid,
    mt5MidAtAction: drift.mt5Mid,
    lastError: undefined,
  });
  await logBrokerAction({
    setupId,
    sessionId: session?.id,
    action: "place",
    ticket,
    result: "ok",
  });
}

export async function modifyForSetup(
  setupId: number,
  _patch?: { stop?: number; target?: number },
): Promise<void> {
  const g = await guardChain();
  if (!g.ok) return;

  const row = await getSetupForBroker(setupId);
  if (!row || (row.status !== "armed" && row.status !== "triggered_open")) return;

  const levels = effectiveLevels(row);
  if (!levels) return;

  const broker = (row.payload.broker ?? {}) as SetupBrokerState;
  const ticket = broker.ticket;
  if (!ticket) {
    await placeForSetup(setupId);
    return;
  }

  const drift = await driftTranslate(
    { symbol: row.symbol, ...levels },
    g.client,
  );
  if (!drift.ok) {
    await stampError(setupId, drift.reason, drift.message);
    return;
  }

  const session = await getActiveBrokerSession();
  if (row.status === "armed") {
    const modRes = await g.client.modifyOrder({
      ticket,
      entryPrice: drift.brokerEntry,
      stopLoss: drift.brokerStop,
      takeProfit: drift.brokerTarget,
    });
    if (!modRes.ok) {
      await stampError(setupId, modRes.error.code, modRes.error.message);
      return;
    }
  } else {
    const modRes = await g.client.modifyPosition({
      ticket,
      stopLoss: drift.brokerStop,
      takeProfit: drift.brokerTarget,
    });
    if (!modRes.ok) {
      await stampError(setupId, modRes.error.code, modRes.error.message);
      return;
    }
  }

  await persistBrokerState(setupId, {
    brokerEntry: drift.brokerEntry,
    brokerStop: drift.brokerStop,
    brokerTarget: drift.brokerTarget,
    driftPips: drift.driftPips,
    atlasRefMid: drift.atlasRefMid,
    mt5MidAtAction: drift.mt5Mid,
  });
  await logBrokerAction({
    setupId,
    sessionId: session?.id,
    action: "modify",
    ticket,
    result: "ok",
  });
}

export async function cancelForSetup(setupId: number, reason: string): Promise<void> {
  if (!isLiveExecutionEnabled()) return;
  const g = await guardChain();
  if (!g.ok) {
    const client = createMt5Client();
    await cancelBrokerForSetup(setupId, client, reason);
    return;
  }
  await cancelBrokerForSetup(setupId, g.client, reason);
}

async function cancelBrokerForSetup(
  setupId: number,
  client: ReturnType<typeof createMt5Client>,
  reason: string,
): Promise<void> {
  const row = await getSetupForBroker(setupId);
  if (!row) return;
  const broker = (row.payload.broker ?? {}) as SetupBrokerState;
  const session = await getActiveBrokerSession();
  const magic = loadConfig().MT5_BROKER_MAGIC;
  const cid = clientOrderId(setupId);

  let ticket = broker.ticket;
  if (!ticket) {
    const lookup = await client.getOrderByClientId(magic, cid);
    if (lookup.ok && lookup.data) ticket = lookup.data.ticket;
  }

  if (row.status === "armed" && ticket) {
    const res = await client.cancelOrder(ticket);
    await logBrokerAction({
      setupId,
      sessionId: session?.id,
      action: "cancel",
      ticket,
      result: res.ok ? "ok" : "error",
      errorCode: res.ok ? undefined : res.error.code,
      payload: { reason },
    });
  }
}

export async function closeForSetup(setupId: number, reason: string): Promise<number | null> {
  if (!isLiveExecutionEnabled()) return null;
  const client = createMt5Client();
  const row = await getSetupForBroker(setupId);
  if (!row || row.status !== "triggered_open") return null;

  const broker = (row.payload.broker ?? {}) as SetupBrokerState;
  const magic = loadConfig().MT5_BROKER_MAGIC;
  let ticket = broker.ticket;
  if (!ticket) {
    const lookup = await client.getPositionByClientId(magic, clientOrderId(setupId));
    if (lookup.ok && lookup.data) ticket = lookup.data.ticket;
  }
  if (!ticket) return null;

  const res = await client.closePosition({ ticket });
  const session = await getActiveBrokerSession();
  await logBrokerAction({
    setupId,
    sessionId: session?.id,
    action: "close",
    ticket,
    result: res.ok ? "ok" : "error",
    errorCode: res.ok ? undefined : res.error.code,
    payload: { reason },
  });
  return res.ok ? res.data.price : null;
}

export async function cancelAllPendingOnToggleOff(
  reason: string,
): Promise<number> {
  const cfg = loadConfig();
  const client = createMt5Client();
  const res = await client.cancelAllPendingByMagic(cfg.MT5_BROKER_MAGIC);
  const session = await getActiveBrokerSession();
  await logBrokerAction({
    sessionId: session?.id,
    action: "cancel_all_pending",
    result: "ok",
    payload: { reason, count: res.cancelled },
  });
  return res.cancelled;
}

export async function onBrokerFill(
  setupId: number,
  fill: { price: number; ticket: number; positionTicket?: number },
): Promise<void> {
  const row = await getSetupForBroker(setupId);
  if (!row || row.status !== "armed") return;

  await appendSetupLineage({
    setupId,
    eventKind: "triggered",
    source: "reevaluator",
    payload: {
      triggerPrice: fill.price,
      fillSource: "broker",
      triggeredAt: new Date().toISOString(),
    },
  });

  await persistBrokerState(setupId, {
    ticket: fill.positionTicket ?? fill.ticket,
    kind: "position",
  });
}

export async function onBrokerClose(
  setupId: number,
  close: { exitPrice: number; exitTs?: Date; realisedUsd?: number },
): Promise<void> {
  const row = await getSetupForBroker(setupId);
  if (!row || row.status !== "triggered_open") return;

  const broker = (row.payload.broker ?? {}) as SetupBrokerState;
  const closeRow: BrokerCloseRow = row;
  const exitTs = close.exitTs ?? new Date();
  const outcome = inferBrokerOutcome(closeRow, close.exitPrice, broker);
  const realizedR = computeRealizedR(closeRow, close.exitPrice);

  await getPool().query(
    `UPDATE setups
        SET outcome      = $2,
            exit_price   = $3,
            exit_ts      = $4,
            realized_r   = $5,
            close_source = NULL
      WHERE id = $1`,
    [setupId, outcome, close.exitPrice, exitTs, realizedR],
  );

  await appendSetupLineage({
    setupId,
    eventKind: "closed",
    source: "outcome_job",
    at: exitTs,
    payload: {
      outcome,
      exitPrice: close.exitPrice,
      exitTs: exitTs.toISOString(),
      closeSource: "broker",
      realizedR,
      realisedUSD: close.realisedUsd,
      brokerExitPrice: close.exitPrice,
    },
  });

  if (close.realisedUsd != null) {
    await persistBrokerState(setupId, { realisedUSD: close.realisedUsd });
  }
}

export const brokerService = {
  placeForSetup,
  modifyForSetup,
  cancelForSetup,
  closeForSetup,
  cancelAllPendingOnToggleOff,
  onBrokerFill,
  onBrokerClose,
};
