/**
 * Repro for the "text/number fields go blank after save" bug.
 * Targets REASONER_DAILY_USD_CAP (number input). Changes value, saves,
 * then checks the input value at multiple points -- particularly after
 * the post-save loadConfig() rebuild.
 */
import puppeteer from "puppeteer-core";

function chromePath(): string {
  return process.env.CHROME_PATH ||
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
}

const KEY = "REASONER_DAILY_USD_CAP";
const NEW_VALUE = "3.5";

async function main() {
  const browser = await puppeteer.launch({
    executablePath: chromePath(),
    headless: true,
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.error("PAGEERR", e.message));
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().includes("502") && !m.text().includes("404"))
      console.error("CONS-ERR", m.text());
  });

  await page.goto("http://localhost:9120/", { waitUntil: "networkidle2" });
  await page.evaluate(() => {
    const tab = document.querySelector('[data-view="config"]') as HTMLElement | null;
    if (tab) tab.click();
  });
  await new Promise((r) => setTimeout(r, 2500));

  const sel = `[data-cf="${KEY}"]`;
  const before = await page.evaluate((s: string) => {
    const i = document.querySelector(s) as HTMLInputElement | null;
    return i ? { exists: true, value: i.value, type: i.type } : { exists: false };
  }, sel);
  console.log("BEFORE:", JSON.stringify(before));

  await page.evaluate((s: string, v: string) => {
    const i = document.querySelector(s) as HTMLInputElement | null;
    if (!i) return;
    i.value = v;
    i.dispatchEvent(new Event("input", { bubbles: true }));
    i.dispatchEvent(new Event("change", { bubbles: true }));
  }, sel, NEW_VALUE);

  const afterChange = await page.evaluate((s: string) => {
    const i = document.querySelector(s) as HTMLInputElement | null;
    return i?.value;
  }, sel);
  console.log("AFTER USER CHANGE:", afterChange);

  await page.evaluate((k: string) => {
    const b = document.querySelector(`[data-cf-save="${k}"]`) as HTMLButtonElement | null;
    if (b) b.click();
  }, KEY);

  await new Promise((r) => setTimeout(r, 100));
  const t100 = await page.evaluate((s: string) => {
    const i = document.querySelector(s) as HTMLInputElement | null;
    return i?.value;
  }, sel);
  console.log("100ms AFTER SAVE:", t100);

  await new Promise((r) => setTimeout(r, 1500));
  const t1500 = await page.evaluate((s: string) => {
    const i = document.querySelector(s) as HTMLInputElement | null;
    return i?.value;
  }, sel);
  console.log("1500ms AFTER SAVE (post auto-refresh):", t1500);

  const snap = await page.evaluate(async (k: string) => {
    const r = await fetch("/api/config/all");
    const j = await r.json();
    for (const g of j.groups) for (const f of g.fields)
      if (f.key === k) return { value: f.value, origin: f.origin };
    return null;
  }, KEY);
  console.log("SNAPSHOT:", JSON.stringify(snap));

  const ok = t1500 === NEW_VALUE;
  console.log(ok ? "PASS: text input retained value after save" : "FAIL: text input went blank or wrong value");
  await browser.close();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});
