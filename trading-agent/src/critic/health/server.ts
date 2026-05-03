/**
 * Critic health endpoint (P4).
 *
 * Exposes:
 *   GET /health   → { status, walQueueDepth, droppedTotal, dbConnected,
 *                     lastWalEventAge, criticDbOk }
 *
 * Used by:
 *   - docker healthcheck
 *   - operator dashboards
 *   - the trading agent web UI (linked from /critic/health)
 *
 * Zero-dep: native http server.
 */
import { createServer, type Server } from "node:http";
import { loadCriticConfig } from "../config.js";
import { getWalStats } from "../wal/writer.js";
import { getCriticPool } from "../store/db.js";
import { log } from "../../utils/log.js";

let server: Server | null = null;

export async function startHealthServer(): Promise<void> {
  if (server) return;
  const cfg = loadCriticConfig();
  server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/health") {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    void getHealthSnapshot()
      .then((snap) => {
        res.statusCode = snap.status === "ok" ? 200 : 503;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(snap));
      })
      .catch((err) => {
        res.statusCode = 500;
        res.end(JSON.stringify({ status: "error", error: (err as Error).message }));
      });
  });
  await new Promise<void>((resolve) => {
    server!.listen(cfg.CRITIC_HEALTH_PORT, () => resolve());
  });
  log.info("critic health endpoint up", { port: cfg.CRITIC_HEALTH_PORT });
}

export async function stopHealthServer(): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
}

interface HealthSnapshot {
  status: "ok" | "degraded" | "error";
  walQueueDepth: number;
  walDroppedTotal: number;
  walReady: boolean;
  criticDbOk: boolean;
  uptimeSec: number;
  ts: string;
}

const startedAt = Date.now();

async function getHealthSnapshot(): Promise<HealthSnapshot> {
  const wal = getWalStats();
  let dbOk = false;
  try {
    await getCriticPool().query("SELECT 1");
    dbOk = true;
  } catch { dbOk = false; }
  const status: HealthSnapshot["status"] =
    !wal.ready || !dbOk ? "error"
    : wal.droppedTotal > 0 ? "degraded"
    : "ok";
  return {
    status,
    walQueueDepth: wal.queueDepth,
    walDroppedTotal: wal.droppedTotal,
    walReady: wal.ready,
    criticDbOk: dbOk,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    ts: new Date().toISOString(),
  };
}
