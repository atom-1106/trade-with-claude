/**
 * Headless screenshot helper for the new Config tab in the main dashboard.
 *
 * Pre-requisite:
 *   npx tsx scripts/demo-main-dashboard.ts   (must be running on 9110)
 *
 * Usage:
 *   npx tsx scripts/shoot-config-tab.ts
 *
 * Output:
 *   .critic/main-config-tab.png            (viewport)
 *   .critic/main-config-tab-fullpage.png   (full page, all groups)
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
    defaultViewport: { width: 1500, height: 1000 },
    args: ["--disable-gpu", "--no-sandbox"],
  });
  try {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.log("[pageerror]", e.message));
    page.on("console", (m) => {
      const t = m.type();
      if (t === "error" || t === "warning") console.log("[page]", t, m.text());
    });

    await page.goto(BASE + "#config", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('a[data-view="config"]', { timeout: 8_000 });
    await page.click('a[data-view="config"]');
    await page.waitForFunction(
      () => !!document.querySelector("#cfg-groups .cfggroup .cfgrow"),
      { timeout: 10_000 },
    );
    await new Promise((r) => setTimeout(r, 600));

    await page.screenshot({ path: resolve(".critic/main-config-tab.png") });
    console.log("wrote .critic/main-config-tab.png");

    await page.setViewport({ width: 1500, height: 2400 });
    await page.screenshot({
      path: resolve(".critic/main-config-tab-fullpage.png"),
      fullPage: true,
    });
    console.log("wrote .critic/main-config-tab-fullpage.png");
  } finally {
    await browser.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
