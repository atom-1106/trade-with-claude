/**
 * Headless screenshot helper for the demo triage UI. Takes shots of:
 *   1. The list view (post-fetch)
 *   2. The detail view of finding 303 (Layer-C drift→sweep with chain + chart)
 *
 * Usage: npx tsx scripts/shoot-triage-ui.ts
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
    await page.goto("http://127.0.0.1:9111/", { waitUntil: "domcontentloaded" });
    // Wait until the first finding row is rendered.
    await page.waitForSelector(".row", { timeout: 8_000 });
    await page.screenshot({ path: resolve(".critic/triage-list.png") });
    // eslint-disable-next-line no-console
    console.log("wrote triage-list.png");

    // Click the Layer-C drift→sweep finding to open the detail view.
    await page.evaluate(() => {
      const row = document.querySelector('.row[data-id="303"]') as HTMLElement | null;
      row?.click();
    });
    await page.waitForSelector(".chart", { timeout: 8_000 });
    await page.waitForSelector(".chain", { timeout: 8_000 });
    await page.screenshot({ path: resolve(".critic/triage-detail.png") });
    // eslint-disable-next-line no-console
    console.log("wrote triage-detail.png");

    // Switch to the Sweep tab and snapshot the redesigned chart.
    await page.evaluate(() => {
      const t = document.querySelector('.tab[data-tab="sweep"]') as HTMLElement | null;
      t?.click();
    });
    await new Promise((r) => setTimeout(r, 250));
    await page.screenshot({ path: resolve(".critic/triage-sweep.png") });
    // eslint-disable-next-line no-console
    console.log("wrote triage-sweep.png");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
