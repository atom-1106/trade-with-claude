/**
 * 30s reconciliation loop — broker-primary fill/close when live execution ON.
 */
import { loadConfig } from "../config/env.js";
import { log } from "../utils/log.js";
import { isLiveExecutionEnabled } from "./liveExecution.js";
import { createMt5Client } from "./mt5ClientFactory.js";
import {
  listBrokerActiveSetups,
  logBrokerAction,
  getActiveBrokerSession,
} from "./brokerExecQueries.js";
import {
  brokerService,
} from "./brokerService.js";
import { checkSessionLossCap } from "./sessionLossGuard.js";
import type { SetupBrokerState } from "./brokerTypes.js";

export interface ReconcileReport {
  scanned: number;
  fills: number;
  closes: number;
  orphanCancels: number;
  lastSyncTs: string;
}

let lastReport: ReconcileReport = {
  scanned: 0,
  fills: 0,
  closes: 0,
  orphanCancels: 0,
  lastSyncTs: new Date(0).toISOString(),
};

export function getLastReconcileReport(): ReconcileReport {
  return lastReport;
}

export async function reconcileOpenSetups(): Promise<ReconcileReport> {
  const report: ReconcileReport = {
    scanned: 0,
    fills: 0,
    closes: 0,
    orphanCancels: 0,
    lastSyncTs: new Date().toISOString(),
  };

  if (!isLiveExecutionEnabled()) {
    lastReport = report;
    return report;
  }

  await checkSessionLossCap();
  if (!isLiveExecutionEnabled()) {
    lastReport = report;
    return report;
  }

  const cfg = loadConfig();
  const client = createMt5Client();
  const session = await getActiveBrokerSession();

  const [ordersRes, positionsRes, setups] = await Promise.all([
    client.listOrdersByMagic(cfg.MT5_BROKER_MAGIC),
    client.listPositionsByMagic(cfg.MT5_BROKER_MAGIC),
    listBrokerActiveSetups(),
  ]);

  if (!ordersRes.ok || !positionsRes.ok) {
    log.warn("brokerReconciler.list_failed", {
      orders: ordersRes.ok ? "ok" : ordersRes.error.message,
      positions: positionsRes.ok ? "ok" : positionsRes.error.message,
    });
    lastReport = report;
    return report;
  }

  report.scanned = setups.length;

  const ordersByCid = new Map<string, (typeof ordersRes.data.orders)[0]>();
  for (const o of ordersRes.data.orders) {
    if (o.clientOrderId) ordersByCid.set(o.clientOrderId, o);
  }
  const positionsByCid = new Map<string, (typeof positionsRes.data.positions)[0]>();
  for (const p of positionsRes.data.positions) {
    if (p.clientOrderId) positionsByCid.set(p.clientOrderId, p);
  }

  const activeSetupIds = new Set(setups.map((s) => String(s.id)));

  for (const setup of setups) {
    const cid = String(setup.id);
    const broker = (setup.payload.broker ?? {}) as SetupBrokerState;

    if (setup.status === "armed") {
      const pending = ordersByCid.get(cid);
      const openPos = positionsByCid.get(cid);
      if (openPos) {
        await brokerService.onBrokerFill(setup.id, {
          price: openPos.entryPrice,
          ticket: openPos.ticket,
          positionTicket: openPos.ticket,
        });
        report.fills++;
        continue;
      }
      if (!pending && !broker.ticket && !broker.lastError) {
        void brokerService.placeForSetup(setup.id);
      }
    }

    if (setup.status === "triggered_open") {
      const openPos = positionsByCid.get(cid);
      if (!openPos && broker.ticket) {
        const closeDeal = await client.getPositionCloseDeal(
          broker.ticket,
          cfg.MT5_BROKER_MAGIC,
        );
        if (!closeDeal.ok) {
          log.warn("brokerReconciler.close_deal_pending", {
            setupId: setup.id,
            ticket: broker.ticket,
            code: closeDeal.error.code,
            message: closeDeal.error.message,
          });
          continue;
        }
        const exitTs = closeDeal.data.time ? new Date(closeDeal.data.time) : undefined;
        await brokerService.onBrokerClose(setup.id, {
          exitPrice: closeDeal.data.price,
          exitTs,
          realisedUsd: closeDeal.data.realizedUsd,
        });
        report.closes++;
      }
    }
  }

  for (const o of ordersRes.data.orders) {
    const cid = o.clientOrderId;
    if (!cid || activeSetupIds.has(cid)) continue;
    await client.cancelOrder(o.ticket);
    report.orphanCancels++;
  }

  await logBrokerAction({
    sessionId: session?.id,
    action: "reconcile",
    result: "ok",
    payload: report as unknown as Record<string, unknown>,
  });

  lastReport = report;
  return report;
}

let reconcilerTimer: NodeJS.Timeout | null = null;

export function startBrokerReconciler(): void {
  if (reconcilerTimer) return;
  reconcilerTimer = setInterval(() => {
    void reconcileOpenSetups().catch((err) => {
      log.warn("brokerReconciler.tick_failed", { msg: (err as Error).message });
    });
  }, 30_000);
  reconcilerTimer.unref?.();
  void reconcileOpenSetups();
}

export function stopBrokerReconciler(): void {
  if (reconcilerTimer) {
    clearInterval(reconcilerTimer);
    reconcilerTimer = null;
  }
}
