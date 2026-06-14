/**
 * Dashboard handlers for MT5 live execution toggle + execution panel.
 */
import { loadConfig } from "../config/env.js";
import { writeOverlay } from "../config/dbStore.js";
import { Mt5Client } from "../broker/mt5/client.js";
import { createMt5Client } from "../broker/mt5ClientFactory.js";
import {
  endBrokerSession,
  getActiveBrokerSession,
  startBrokerSession,
} from "../broker/brokerExecQueries.js";
import { cancelAllPendingOnToggleOff } from "../broker/brokerService.js";
import { resetCapBreachedFlag } from "../broker/sessionLossGuard.js";
import { getLastReconcileReport } from "../broker/brokerReconciler.js";
import { listMissingBrokerAliases } from "../broker/brokerSymbolConfig.js";
import { resolveBrokerSymbol } from "../broker/symbolAlias.js";

export async function handleLiveExecutionToggle(
  enabled: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const cfg = loadConfig();

  if (enabled) {
    const client = createMt5Client();
    const health = await client.getHealth();
    if (!health.ok || !health.data.mt5Connected) {
      return { ok: false, error: "sidecar_not_connected" };
    }
    const missing = listMissingBrokerAliases(cfg.symbolList);
    if (missing.length) {
      return { ok: false, error: `missing_broker_alias:${missing.join(",")}` };
    }
    const active = await getActiveBrokerSession();
    if (active) {
      await endBrokerSession(active.id, "superseded");
    }
    await startBrokerSession(cfg.MT5_SESSION_LOSS_CAP_USD, "dashboard");
    resetCapBreachedFlag();
    await writeOverlay("MT5_LIVE_EXECUTION_ENABLED", "true", "dashboard");
    return { ok: true };
  }

  await cancelAllPendingOnToggleOff("manual_off");
  const active = await getActiveBrokerSession();
  if (active) {
    await endBrokerSession(active.id, "manual_off");
  }
  await writeOverlay("MT5_LIVE_EXECUTION_ENABLED", "false", "dashboard");
  return { ok: true };
}

export async function getExecutionPanelPayload(): Promise<Record<string, unknown>> {
  const cfg = loadConfig();
  if (!cfg.MT5_LIVE_EXECUTION_ENABLED) {
    return { enabled: false };
  }

  const client = createMt5Client();
  const session = await getActiveBrokerSession();
  const [health, pnl] = await Promise.all([
    client.getHealth(),
    client.getPnlSummary(cfg.MT5_BROKER_MAGIC, session?.startedAt?.toISOString()),
  ]);

  let marketProbe: Record<string, unknown> | null = null;
  const probeSymbol = cfg.symbolList[0];
  const brokerSym = probeSymbol ? resolveBrokerSymbol(probeSymbol) : null;
  if (brokerSym) {
    const tick = await client.getSymbolTick(brokerSym);
    if (tick.ok) {
      const tickMs = Date.parse(tick.data.time);
      const tickAgeMs = Number.isFinite(tickMs) ? Date.now() - tickMs : null;
      marketProbe = {
        symbol: probeSymbol,
        brokerSymbol: brokerSym,
        tickTime: tick.data.time,
        tickAgeMs,
        staleTick: typeof tickAgeMs === "number" && tickAgeMs > 300_000,
      };
    } else {
      marketProbe = { symbol: probeSymbol, error: tick.error.code };
    }
  }

  return {
    enabled: true,
    session: session
      ? {
          id: session.id,
          startedAt: session.startedAt.toISOString(),
          lossCapUsd: session.lossCapUsd,
          peakLossUsd: session.peakLossUsd,
        }
      : null,
    health: health.ok ? health.data : null,
    pnl: pnl.ok ? pnl.data : null,
    reconcile: getLastReconcileReport(),
    lossCapUsd: cfg.MT5_SESSION_LOSS_CAP_USD,
    marketProbe,
  };
}

export async function handleMt5Test(body: {
  url?: string;
  timeoutMs?: string;
}): Promise<{ ok: boolean; message?: string; error?: string }> {
  const url = body.url || loadConfig().MT5_BROKER_URL;
  const timeoutMs = Number(body.timeoutMs || loadConfig().MT5_BROKER_TIMEOUT_MS);
  const patched = new Mt5Client({
    baseUrl: url,
    timeoutMs,
  });
  const health = await patched.getHealth();
  if (!health.ok) {
    return { ok: false, error: health.error.message };
  }
  if (!health.data.mt5Connected) {
    return { ok: false, error: "MT5 terminal not connected" };
  }
  return {
    ok: true,
    message: `Connected login=${health.data.account?.login} server=${health.data.account?.server}`,
  };
}
