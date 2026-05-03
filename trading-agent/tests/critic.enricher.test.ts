import { describe, it, expect } from "vitest";
import { promises as fsp } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  inMemoryNewsProvider,
  fileNewsProvider,
  enrichFinding,
  type NewsEvent,
} from "../src/critic/enricher/news.js";
import type { IssueReport } from "../src/critic/store/issueReport.js";

function mkReport(): IssueReport {
  return {
    oneLineDescription: "test finding",
    detailed: "detail",
    rule: { id: "r", name: "r", category: "c", baseSeverity: "high", escalates: true },
    layer: "A",
    severity: "high",
    codePointers: [{ file: "x.ts", symbol_name: "f", line_start: 1, line_end: 1 }],
    relatedRunIds: ["run-1"],
    acceptanceCriteria: [],
  };
}

const EVENTS: NewsEvent[] = [
  { ts: "2025-01-01T08:00:00Z", impact: "low", title: "Low noise", currency: "USD" },
  { ts: "2025-01-01T09:00:00Z", impact: "medium", title: "CPI", currency: "USD" },
  { ts: "2025-01-01T10:00:00Z", impact: "high", title: "NFP", currency: "USD" },
  { ts: "2025-01-01T10:30:00Z", impact: "high", title: "ECB", currency: "EUR" },
  { ts: "2025-01-01T12:00:00Z", impact: "high", title: "Out of range", currency: "USD" },
];

describe("critic/enricher/news — inMemoryNewsProvider", () => {
  it("filters by time range", async () => {
    const p = inMemoryNewsProvider(EVENTS);
    const out = await p.getEventsBetween("2025-01-01T09:00:00Z", "2025-01-01T11:00:00Z");
    expect(out.map((e) => e.title)).toEqual(["CPI", "NFP", "ECB"]);
  });

  it("filters currency against symbol substring", async () => {
    const p = inMemoryNewsProvider(EVENTS);
    const eur = await p.getEventsBetween("2025-01-01T00:00:00Z", "2025-01-01T23:00:00Z", "EURUSD");
    // EURUSD contains both EUR and USD → all included
    expect(eur.length).toBe(5);
    const jpy = await p.getEventsBetween("2025-01-01T00:00:00Z", "2025-01-01T23:00:00Z", "USDJPY");
    // Only USD-tagged events match (no JPY events, no events without currency)
    expect(jpy.every((e) => e.currency === "USD")).toBe(true);
  });
});

describe("critic/enricher/news — enrichFinding", () => {
  const report = mkReport();

  it("returns same report reference when no matches", async () => {
    const p = inMemoryNewsProvider([]);
    const r = await enrichFinding(report, {
      fromISO: "2025-01-01T00:00:00Z", toISO: "2025-01-01T23:00:00Z",
    }, p);
    expect(r.matched).toEqual([]);
    expect(r.report).toBe(report);
    expect(r.providerName).toBe("inmemory");
  });

  it("attaches newsDuringWindow on a new report object", async () => {
    const p = inMemoryNewsProvider(EVENTS);
    const r = await enrichFinding(report, {
      fromISO: "2025-01-01T09:00:00Z", toISO: "2025-01-01T11:00:00Z",
      symbol: "EURUSD", minImpact: "high",
    }, p);
    expect(r.report).not.toBe(report);           // new object
    expect(report.newsDuringWindow).toBeUndefined(); // input untouched
    expect(r.report.newsDuringWindow?.source).toBe("inmemory");
    expect(r.report.newsDuringWindow?.events.map((e) => e.title)).toEqual(["NFP", "ECB"]);
  });

  it("minImpact defaults to medium", async () => {
    const p = inMemoryNewsProvider(EVENTS);
    const r = await enrichFinding(report, {
      fromISO: "2025-01-01T07:00:00Z", toISO: "2025-01-01T11:00:00Z",
    }, p);
    // Low noise at 08:00 should be filtered out
    const titles = r.report.newsDuringWindow?.events.map((e) => e.title);
    expect(titles).toEqual(["CPI", "NFP", "ECB"]);
  });

  it("sorts events chronologically", async () => {
    const shuffled: NewsEvent[] = [
      { ts: "2025-01-01T10:30:00Z", impact: "high", title: "C" },
      { ts: "2025-01-01T09:00:00Z", impact: "high", title: "A" },
      { ts: "2025-01-01T10:00:00Z", impact: "high", title: "B" },
    ];
    const p = inMemoryNewsProvider(shuffled);
    const r = await enrichFinding(report, {
      fromISO: "2025-01-01T00:00:00Z", toISO: "2025-01-01T23:00:00Z",
    }, p);
    expect(r.report.newsDuringWindow?.events.map((e) => e.title)).toEqual(["A", "B", "C"]);
  });
});

describe("critic/enricher/news — fileNewsProvider", () => {
  it("reads JSONL and applies filters", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "critic-news-"));
    const file = path.join(dir, "news.jsonl");
    const lines = EVENTS.map((e) => JSON.stringify(e)).join("\n");
    await fsp.writeFile(file, lines, "utf8");

    const p = fileNewsProvider(file);
    expect(p.name).toBe(`file:${file}`);
    const out = await p.getEventsBetween("2025-01-01T09:00:00Z", "2025-01-01T11:00:00Z");
    expect(out.map((e) => e.title)).toEqual(["CPI", "NFP", "ECB"]);

    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("returns empty when file missing", async () => {
    const p = fileNewsProvider(path.join(os.tmpdir(), "nope-does-not-exist.jsonl"));
    const out = await p.getEventsBetween("2025-01-01T00:00:00Z", "2025-01-01T23:00:00Z");
    expect(out).toEqual([]);
  });
});
