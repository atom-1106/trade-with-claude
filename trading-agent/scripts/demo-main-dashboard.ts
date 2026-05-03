/**
 * Demo for the unified main dashboard. Spawns the existing critic-triage and
 * operator demo scripts as child processes and mounts the shell server on a
 * separate port wired against them.
 *
 *   npx tsx scripts/demo-main-dashboard.ts
 *
 * Then open http://localhost:9110/
 *
 * Ports (override via env):
 *   MAIN_DEMO_PORT      shell           default 9110
 *   CRITIC_DEMO_PORT    critic triage   default 9111
 *   OP_DEMO_PORT        operator        default 9112
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { startMainDashboard, stopMainDashboard } from "../src/dashboard/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const tradingAgentRoot = dirname(here);

const MAIN_PORT = Number(process.env.MAIN_DEMO_PORT ?? 9110);
const CRITIC_PORT = Number(process.env.CRITIC_DEMO_PORT ?? 9111);
const OP_PORT = Number(process.env.OP_DEMO_PORT ?? 9112);

const children: ChildProcess[] = [];

function spawnDemo(name: string, script: string, port: number, envVar: string): ChildProcess {
  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const child = spawn(
    npxCmd,
    ["tsx", join(here, script)],
    {
      cwd: tradingAgentRoot,
      env: { ...process.env, [envVar]: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    },
  );
  child.stdout?.on("data", (b) => process.stdout.write("[" + name + "] " + b.toString()));
  child.stderr?.on("data", (b) => process.stderr.write("[" + name + "] " + b.toString()));
  child.on("exit", (code) => {
    // eslint-disable-next-line no-console
    console.log("[" + name + "] exited code=" + code);
  });
  children.push(child);
  return child;
}

async function waitFor(url: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("timed out waiting for " + url);
}

async function main(): Promise<void> {
  spawnDemo("critic", "demo-triage-ui.ts", CRITIC_PORT, "PORT");
  spawnDemo("operator", "demo-operator-ui.ts", OP_PORT, "OP_DEMO_PORT");

  await waitFor("http://127.0.0.1:" + CRITIC_PORT + "/");
  await waitFor("http://localhost:" + OP_PORT + "/");

  const { url } = await startMainDashboard({
    port: MAIN_PORT,
    criticUrl: "http://127.0.0.1:" + CRITIC_PORT,
    operatorUrl: "http://localhost:" + OP_PORT,
  });
  // eslint-disable-next-line no-console
  console.log("\nmain dashboard demo: " + url + "/");
  // eslint-disable-next-line no-console
  console.log("  · operator panel  http://localhost:" + OP_PORT + "/");
  // eslint-disable-next-line no-console
  console.log("  · critic  panel  http://127.0.0.1:" + CRITIC_PORT + "/");
}

async function shutdown(): Promise<void> {
  await stopMainDashboard().catch(() => undefined);
  for (const c of children) try { c.kill(); } catch { /* swallow */ }
  process.exit(0);
}

process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("main dashboard demo failed", err);
  void shutdown();
});
