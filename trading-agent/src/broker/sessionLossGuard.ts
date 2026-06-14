/**
 * Session loss cap — magic-filtered P/L while live execution is ON.
 */
import { loadConfig } from "../config/env.js";
import {
  endBrokerSession,
  getActiveBrokerSession,
  updateSessionPeakLoss,
  logBrokerAction,
} from "./brokerExecQueries.js";
import { createMt5Client } from "./mt5ClientFactory.js";
import { writeOverlay } from "../config/dbStore.js";
import { log } from "../utils/log.js";

let capBreached = false;

export function resetCapBreachedFlag(): void {
  capBreached = false;
}

export function isCapBreached(): boolean {
  return capBreached;
}

export async function getSessionPnlUsd(): Promise<{
  realized: number;
  unrealized: number;
  total: number;
}> {
  const cfg = loadConfig();
  const session = await getActiveBrokerSession();
  const client = createMt5Client();
  const sessionFrom = session?.startedAt?.toISOString();
  const res = await client.getPnlSummary(cfg.MT5_BROKER_MAGIC, sessionFrom);
  if (!res.ok) {
    return { realized: 0, unrealized: 0, total: 0 };
  }
  const bucket = res.data.byPeriod.session;
  return {
    realized: bucket.realized,
    unrealized: bucket.unrealized,
    total: bucket.total,
  };
}

/** Returns true if cap was breached and auto-OFF was applied. */
export async function checkSessionLossCap(): Promise<boolean> {
  if (capBreached) return true;
  const cfg = loadConfig();
  if (!cfg.MT5_LIVE_EXECUTION_ENABLED) return false;

  const session = await getActiveBrokerSession();
  if (!session) return false;

  const pnl = await getSessionPnlUsd();
  const loss = pnl.total < 0 ? -pnl.total : 0;
  if (loss > 0) {
    await updateSessionPeakLoss(session.id, loss);
  }

  if (pnl.total <= -cfg.MT5_SESSION_LOSS_CAP_USD) {
    await applyCapAutoOff(session.id, pnl.total);
    return true;
  }
  return false;
}

async function applyCapAutoOff(sessionId: number, sessionPnl: number): Promise<void> {
  capBreached = true;
  const { cancelAllPendingOnToggleOff } = await import("./brokerService.js");
  await cancelAllPendingOnToggleOff("loss_cap");
  await endBrokerSession(sessionId, "loss_cap");
  await writeOverlay("MT5_LIVE_EXECUTION_ENABLED", "false", "session_loss_cap");
  await logBrokerAction({
    sessionId,
    action: "toggle_off",
    result: "ok",
    payload: { reason: "loss_cap", sessionPnl },
  });
  log.warn("mt5.session_loss_cap_breached", { sessionId, sessionPnl });
}
