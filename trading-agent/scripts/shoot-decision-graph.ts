/**
 * Headless screenshot helper for the new "Decision Graph" tab.
 *
 * Captures three shots:
 *   1. EUR/USD (TRADE A+) — full 14-step graph + scoring trail
 *   2. AUD/USD (gate_blocked) — abort edge + failed gate
 *   3. XAU/USD (error) — single-step failure
 *
 * Usage: npx tsx scripts/shoot-decision-graph.ts
 * Requires demo running on http://127.0.0.1:9112
 */
import puppeteer from "puppeteer-core";
import { resolve } from "node:path";

const EDGE_PATHS = [
  `${process.env["ProgramFiles(x86)"]}\\Microsoft\\Edge\\Application\\msedge.exe`,
  `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
];

async function captureSymbol(page: import("puppeteer-core").Page, sym: string, outPath: string): Promise<void> {
  await page.evaluate((s) => {
    const row = document.querySelector('.row[data-sym="' + s + '"]') as HTMLElement | null;
    row?.click();
  }, sym);
  await page.waitForSelector(".tabs .tab", { timeout: 8_000 });
  await new Promise((r) => setTimeout(r, 250));
  await page.evaluate(() => {
    const t = document.querySelector('.tab[data-tab="graph"]') as HTMLElement | null;
    t?.click();
  });
  // Allow graph fetch + render.
  await new Promise((r) => setTimeout(r, 600));
  await page.screenshot({ path: resolve(outPath) });
  // eslint-disable-next-line no-console
  console.log("wrote", outPath);
}

async function main(): Promise<void> {
  const exe = EDGE_PATHS.find(Boolean) ?? "";
  const browser = await puppeteer.launch({
    executablePath: exe,
    headless: true,
    defaultViewport: { width: 1400, height: 1100 },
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

    await captureSymbol(page, "EUR/USD", ".critic/operator-decision-graph-trade.png");
    await captureSymbol(page, "AUD/USD", ".critic/operator-decision-graph-blocked.png");
    await captureSymbol(page, "XAU/USD", ".critic/operator-decision-graph-error.png");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
