/**
 * Headless screenshot helper for the unified main dashboard. Captures:
 *   1. Overview view (both subsystem KPIs aggregated)
 *   2. Trading Worker panel (operator iframe)
 *   3. Critic Triage panel (critic iframe)
 *
 * Usage: npx tsx scripts/shoot-main-dashboard.ts
 * Requires demo running on http://127.0.0.1:9110
 */
import puppeteer from "puppeteer-core";
import { resolve } from "node:path";

const EDGE_PATHS = [
  `${process.env["ProgramFiles(x86)"]}\\Microsoft\\Edge\\Application\\msedge.exe`,
  `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
];

const BASE = process.env.MAIN_DEMO_URL ?? "http://127.0.0.1:9110/";

async function main(): Promise<void> {
  const exe = EDGE_PATHS.find(Boolean) ?? "";
  const browser = await puppeteer.launch({
    executablePath: exe,
    headless: true,
    defaultViewport: { width: 1500, height: 950 },
    args: ["--disable-gpu", "--no-sandbox"],
  });
  try {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.log("[pageerror]", e.message));
    page.on("console", (m) => console.log("[page]", m.type(), m.text()));

    // 1) Overview
    await page.goto(BASE + "#overview", { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".ovcard", { timeout: 8_000 });
    // give the parallel fetches time to land
    await new Promise((r) => setTimeout(r, 1500));
    await page.screenshot({ path: resolve(".critic/main-overview.png") });
    console.log("wrote main-overview.png");

    // 2) Operator panel
    await page.goto(BASE + "#operator", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('iframe[data-view="operator"]', { timeout: 8_000 });
    // Wait for iframe to load and render rows.
    await new Promise((r) => setTimeout(r, 2000));
    await page.screenshot({ path: resolve(".critic/main-operator.png") });
    console.log("wrote main-operator.png");

    // 3) Critic panel
    await page.goto(BASE + "#critic", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('iframe[data-view="critic"]', { timeout: 8_000 });
    await new Promise((r) => setTimeout(r, 2000));
    await page.screenshot({ path: resolve(".critic/main-critic.png") });
    console.log("wrote main-critic.png");
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
