/**
 * Live dashboard launcher.
 *
 *   npx tsx scripts/run-live-dashboard.ts
 *
 * Mounts the unified shell against the *real* worker + critic processes.
 * Nothing is auto-started: open the dashboard and click "Start" in the
 * Processes card on the Overview tab to spawn each backend.
 *
 * Iframes point at the ports the worker/critic self-host on:
 *
 *   operator UI    http://localhost:9102   (worker, WORKER_OPERATOR_PORT)
 *   critic triage  http://localhost:9101   (critic, CRITIC_TRIAGE_PORT)
 *
 * Override via env:
 *   LIVE_PORT             dashboard port            default 9100  /
 *                                                  (avoid clashing with critic health 9100)
 *   LIVE_DASHBOARD_PORT   dashboard port            default 9120
 *   WORKER_OPERATOR_PORT  worker operator UI port   default 9102
 *   CRITIC_TRIAGE_PORT    critic triage UI port     default 9101
 *   CRITIC_HEALTH_PORT    critic health probe port  default 9100
 */
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { startMainDashboard, stopMainDashboard } from "../src/dashboard/server.js";
import { ProcessSupervisor, defaultProcessDefs } from "../src/dashboard/processSupervisor.js";

const here = dirname(fileURLToPath(import.meta.url));
const tradingAgentRoot = dirname(here);

const DASHBOARD_PORT = Number(process.env.LIVE_DASHBOARD_PORT ?? process.env.LIVE_PORT ?? 9120);
const WORKER_OPERATOR_PORT = Number(process.env.WORKER_OPERATOR_PORT ?? 9102);
const CRITIC_TRIAGE_PORT = Number(process.env.CRITIC_TRIAGE_PORT ?? 9101);
const CRITIC_HEALTH_PORT = Number(process.env.CRITIC_HEALTH_PORT ?? 9100);

const supervisor = new ProcessSupervisor({
  defs: defaultProcessDefs({
    cwd: tradingAgentRoot,
    workerPort: WORKER_OPERATOR_PORT,
    criticTriagePort: CRITIC_TRIAGE_PORT,
    criticHealthPort: CRITIC_HEALTH_PORT,
  }),
});

async function main(): Promise<void> {
  const { url } = await startMainDashboard({
    port: DASHBOARD_PORT,
    operatorUrl: "http://localhost:" + WORKER_OPERATOR_PORT,
    criticUrl: "http://localhost:" + CRITIC_TRIAGE_PORT,
    supervisor,
    supervisorCwd: tradingAgentRoot,
  });
  // eslint-disable-next-line no-console
  console.log("\n[live] dashboard: " + url + "/");
  // eslint-disable-next-line no-console
  console.log("[live] open the Overview tab and press Start on the worker / critic cards.");
  // eslint-disable-next-line no-console
  console.log("[live] iframes will resolve once the backends are up:");
  // eslint-disable-next-line no-console
  console.log("       operator     http://localhost:" + WORKER_OPERATOR_PORT + "/");
  // eslint-disable-next-line no-console
  console.log("       critic       http://localhost:" + CRITIC_TRIAGE_PORT + "/");
}

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  // eslint-disable-next-line no-console
  console.log("\n[live] shutting down...");
  try { await supervisor.stopAll(); } catch { /* swallow */ }
  try { await stopMainDashboard(); } catch { /* swallow */ }
  process.exit(0);
}

process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("[live] failed to start", err);
  void shutdown();
});
