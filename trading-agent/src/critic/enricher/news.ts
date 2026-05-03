/**
 * M5: News enricher.
 *
 * For findings that relate to a trade window, look up high-impact news
 * events overlapping that window and attach them to the IssueReport as
 * `newsDuringWindow`. Explains slippage / spread blow-ups / whipsaws that
 * would otherwise look like system bugs.
 *
 * Design:
 *   - Provider-agnostic: `NewsProvider` interface with a single
 *     `getEventsBetween(fromISO, toISO, symbol)` method. Default is an
 *     in-memory / file-backed provider for tests and offline use.
 *   - Severity-gated at the caller: only call `enrichFinding()` on parents
 *     whose severity is >= "high" (keeps API/cost low).
 *   - Pure over provider output: all tests target `enrichFinding()` with a
 *     mocked provider.
 *
 * The real HTTP provider (ForexFactory / similar) lives in a follow-up
 * module so this file stays framework-free + trivially testable.
 */
import { promises as fsp } from "node:fs";
import type { IssueReport, NewsDuringWindow } from "../store/issueReport.js";

export interface NewsEvent {
  ts: string; // ISO-8601
  impact: "high" | "medium" | "low";
  title: string;
  currency?: string;
}

export interface NewsProvider {
  name: string;
  getEventsBetween(fromISO: string, toISO: string, symbol?: string): Promise<NewsEvent[]>;
}

/** In-memory provider for tests. Supply events at construction. */
export function inMemoryNewsProvider(events: NewsEvent[]): NewsProvider {
  return {
    name: "inmemory",
    async getEventsBetween(fromISO, toISO, symbol) {
      const from = Date.parse(fromISO);
      const to = Date.parse(toISO);
      return events.filter((e) => {
        const ts = Date.parse(e.ts);
        if (ts < from || ts > to) return false;
        if (symbol && e.currency && !symbol.toUpperCase().includes(e.currency.toUpperCase())) return false;
        return true;
      });
    },
  };
}

/**
 * File-backed provider (JSONL). Each line is a `NewsEvent`. Useful for
 * offline replay. Not cached — re-reads per call (news files are small).
 */
export function fileNewsProvider(path: string): NewsProvider {
  return {
    name: `file:${path}`,
    async getEventsBetween(fromISO, toISO, symbol) {
      let text = "";
      try { text = await fsp.readFile(path, "utf8"); }
      catch { return []; }
      const all = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as NewsEvent);
      return inMemoryNewsProvider(all).getEventsBetween(fromISO, toISO, symbol);
    },
  };
}

export interface EnrichInput {
  /** The ISO timestamp range to search. Usually the trade window. */
  fromISO: string;
  toISO: string;
  /** Symbol (optional) to filter currency-specific events. */
  symbol?: string;
  /** Only attach events at this impact or higher. */
  minImpact?: "high" | "medium" | "low";
}

export interface EnrichResult {
  /** The augmented report (new object; input not mutated). */
  report: IssueReport;
  /** Events that actually matched (possibly empty). */
  matched: NewsEvent[];
  /** Provider name used. */
  providerName: string;
}

const IMPACT_ORDER: Record<NewsEvent["impact"], number> = { low: 0, medium: 1, high: 2 };

/**
 * Pure enricher: returns a new IssueReport with `newsDuringWindow` filled
 * if any matching events are found. Otherwise the report is returned
 * unchanged (same object reference).
 */
export async function enrichFinding(
  report: IssueReport,
  input: EnrichInput,
  provider: NewsProvider,
): Promise<EnrichResult> {
  const minIx = IMPACT_ORDER[input.minImpact ?? "medium"];
  const all = await provider.getEventsBetween(input.fromISO, input.toISO, input.symbol);
  const matched = all
    .filter((e) => IMPACT_ORDER[e.impact] >= minIx)
    .sort((a, b) => a.ts.localeCompare(b.ts));

  if (matched.length === 0) {
    return { report, matched, providerName: provider.name };
  }

  const newsDuringWindow: NewsDuringWindow = {
    events: matched.map((e) => ({
      ts: e.ts,
      impact: e.impact,
      title: e.title,
      currency: e.currency,
    })),
    source: provider.name,
  };
  const enriched: IssueReport = { ...report, newsDuringWindow };
  return { report: enriched, matched, providerName: provider.name };
}
