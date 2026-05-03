/**
 * Repro for the "Reasoner Provider dropdown resets after save" bug.
 * Launches headless Chrome against the live dashboard, switches the
 * dropdown to "vertex", clicks Save, and reports what the dropdown
 * shows immediately after and 1.5 s later (after the auto-refresh).
 */
import puppeteer from "puppeteer-core";

function chromePath(): string {
  // Reuse the launcher used by other dashboard scripts. Falls back to a
  // sane Windows default.
  return process.env.CHROME_PATH ||
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
}

async function main() {
  const browser = await puppeteer.launch({
    executablePath: chromePath(),
    headless: true,
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.error("PAGEERR", e.message));
  page.on("console", (m) => {
    if (m.type() === "error") console.error("CONS-ERR", m.text());
  });

  await page.goto("http://localhost:9120/", { waitUntil: "networkidle2" });

  // Click the "config" tab
  await page.evaluate(() => {
    const tab = document.querySelector('[data-view="config"]') as HTMLElement | null;
    if (tab) tab.click();
  });
  await new Promise((r) => setTimeout(r, 2500));

  // Dump current state
  const before = await page.evaluate(() => {
    const sel = document.querySelector('[data-cf="REASONER_PROVIDER"]') as HTMLSelectElement | null;
    return sel ? { exists: true, value: sel.value, options: Array.from(sel.options).map(o => o.value) } : { exists: false };
  });
  console.log("BEFORE:", JSON.stringify(before));

  // Change dropdown to "vertex"
  await page.evaluate(() => {
    const sel = document.querySelector('[data-cf="REASONER_PROVIDER"]') as HTMLSelectElement | null;
    if (!sel) return;
    sel.value = "vertex";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    sel.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 200));
  const afterChange = await page.evaluate(() => {
    const sel = document.querySelector('[data-cf="REASONER_PROVIDER"]') as HTMLSelectElement | null;
    return sel?.value;
  });
  console.log("AFTER USER CHANGE (pre-save):", afterChange);

  // Click save
  await page.evaluate(() => {
    const btn = document.querySelector('[data-cf-save="REASONER_PROVIDER"]') as HTMLButtonElement | null;
    if (btn) btn.click();
  });

  // Immediate post-save (before the 250ms refresh)
  await new Promise((r) => setTimeout(r, 100));
  const immediatelyAfterSave = await page.evaluate(() => {
    const sel = document.querySelector('[data-cf="REASONER_PROVIDER"]') as HTMLSelectElement | null;
    return sel?.value;
  });
  console.log("100ms AFTER SAVE:", immediatelyAfterSave);

  // After the auto-refresh (250ms scheduled + buffer)
  await new Promise((r) => setTimeout(r, 1500));
  const afterRefresh = await page.evaluate(() => {
    const sel = document.querySelector('[data-cf="REASONER_PROVIDER"]') as HTMLSelectElement | null;
    return sel?.value;
  });
  console.log("1500ms AFTER SAVE (post auto-refresh):", afterRefresh);

  // Inspect what the snapshot says now
  const snap = await page.evaluate(async () => {
    const r = await fetch("/api/config/all");
    const j = await r.json();
    const llm = j.groups.find((g: any) => g.group === "LLM / AI");
    const f = llm?.fields.find((x: any) => x.key === "REASONER_PROVIDER");
    return { value: f?.value, origin: f?.origin };
  });
  console.log("SNAPSHOT:", JSON.stringify(snap));

  await browser.close();
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});
