/**
 * Headless screenshot helper for the demo operator UI. Takes shots of:
 *   1. List view (symbols grid)
 *   2. Detail Overview tab (TRADE verdict)
 *   3. Detail Pipeline tab (17-step gate trace)
 *   4. Detail of a gate-blocked symbol (showing failed step)
 *
 * Usage: npx tsx scripts/shoot-operator-ui.ts
 * Requires demo running on http://127.0.0.1:9112
 */
import puppeteer from "puppeteer-core";
import { resolve } from "node:path";

const EDGE_PATHS = [
  `${process.env["ProgramFiles(x86)"]}\\Microsoft\\Edge\\Application\\msedge.exe`,
  `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
];

async function main(): Promise<void> {
  const exe = EDGE_PATHS.find(Boolean) ?? "";
  const browser = await puppeteer.launch({
    executablePath: exe,
    headless: true,
    defaultViewport: { width: 1400, height: 900 },
    args: ["--disable-gpu", "--no-sandbox"],
  });
  try {
    const page = await browser.newPage();
    page.on("console", (msg) => {
      // eslint-disable-next-line no-console
      console.log("[page]", msg.type(), msg.text());
    });
    await page.goto("http://127.0.0.1:9112/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".row", { timeout: 8_000 });
    await new Promise((r) => setTimeout(r, 300));
    await page.screenshot({ path: resolve(".critic/operator-list.png") });
    // eslint-disable-next-line no-console
    console.log("wrote operator-list.png");

    // Open EUR/USD (TRADE A+) → Overview.
    await page.evaluate(() => {
      const row = document.querySelector('.row[data-sym="EUR/USD"]') as HTMLElement | null;
      row?.click();
    });
    await page.waitForSelector(".tabs .tab", { timeout: 8_000 });
    await new Promise((r) => setTimeout(r, 350));
    await page.screenshot({ path: resolve(".critic/operator-detail.png") });
    // eslint-disable-next-line no-console
    console.log("wrote operator-detail.png");

    // Switch to Pipeline tab.
    await page.evaluate(() => {
      const t = document.querySelector('.tab[data-tab="pipeline"]') as HTMLElement | null;
      t?.click();
    });
    await new Promise((r) => setTimeout(r, 250));
    await page.screenshot({ path: resolve(".critic/operator-pipeline.png") });
    // eslint-disable-next-line no-console
    console.log("wrote operator-pipeline.png");

    // Open AUD/USD (gate_blocked) → Pipeline tab to show failed gate.
    await page.evaluate(() => {
      const row = document.querySelector('.row[data-sym="AUD/USD"]') as HTMLElement | null;
      row?.click();
    });
    await page.waitForSelector(".tabs .tab", { timeout: 8_000 });
    await new Promise((r) => setTimeout(r, 250));
    await page.evaluate(() => {
      const t = document.querySelector('.tab[data-tab="pipeline"]') as HTMLElement | null;
      t?.click();
    });
    await new Promise((r) => setTimeout(r, 250));
    await page.screenshot({ path: resolve(".critic/operator-blocked.png") });
    // eslint-disable-next-line no-console
    console.log("wrote operator-blocked.png");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
