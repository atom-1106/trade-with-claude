/**
 * Demo server for the Critic Triage UI.
 *
 * Spins up the actual `TRIAGE_DASHBOARD_HTML` against a small in-memory
 * mock API so you can preview the UI without a real Postgres. Run with:
 *
 *   npx tsx scripts/demo-triage-ui.ts
 *
 * Then open http://127.0.0.1:9111
 */
import { createServer } from "node:http";
import { TRIAGE_DASHBOARD_HTML } from "../src/critic/triage/dashboard.js";

type Sev = "critical" | "high" | "medium" | "low" | "info";
type Status = "open" | "wontfix" | "resolved";

interface Finding {
  finding_id: number;
  cluster_id: string;
  parent_finding_id: number | null;
  is_parent: boolean;
  layer: string;
  category: string;
  rule_id: string;
  severity: Sev;
  status: Status;
  title: string;
  occurrence_count: number;
  last_seen_at: string;
  created_at: string;
  enrichment_status?: string;
  enrichment_attempts?: number;
  enrichment_cost_usd?: number;
  related_run_ids: string[];
  body: any;
}

const NOW = Date.now();
const iso = (offsetMs: number): string => new Date(NOW - offsetMs).toISOString();

const F: Finding[] = [
  {
    finding_id: 101, cluster_id: "invariants:atr_zero_used#main",
    parent_finding_id: null, is_parent: true,
    layer: "A", category: "pipeline_integrity", rule_id: "atr_zero_used",
    severity: "high", status: "open",
    title: "ATR=0 used in stop-loss calc — EURUSD",
    occurrence_count: 4, last_seen_at: iso(15 * 60_000), created_at: iso(86_400_000),
    enrichment_status: "enriched", enrichment_attempts: 1, enrichment_cost_usd: 0.0021,
    related_run_ids: ["run-2026-04-23-eurusd-002", "run-2026-04-23-eurusd-007"],
    body: {
      rule: { id: "atr_zero_used", name: "ATR zero used in SL", category: "pipeline_integrity", layer: "A" },
      detailed: "Stop-loss distance computed with ATR=0 (snapshot returned no candles for the last 14 bars before SL placement). This makes the SL collapse to entry, which the management module then re-widens to MIN_SL_PIPS but logs the original 0 as 'planned'. Observed in 4 setups in the last 24h, all on EURUSD M5.",
      codePointers: [
        { file: "src/risk/stops.ts", line_start: 142, symbol_name: "computeAtrStop" },
        { file: "src/strategy/scoreReversalSetup.ts", line_start: 58, symbol_name: "validateAtr" },
      ],
      acceptanceCriteria: [
        { label: "ATR feed coverage", command: "npm test -- atr.feed", expect: "no zeros in 1k-bar window" },
        { label: "SL clamp", command: "npm test -- risk.stops", expect: "SL distance ≥ MIN_SL_PIPS" },
      ],
      enrichment: {
        rewrittenOneLine: "Stop-loss math collapsed to entry on EURUSD because ATR snapshot returned 0 — management widened it after the fact, hiding the bug.",
        riskCallout: "Capital-at-risk silently exceeds configured envelope when ATR=0 → SL=entry → management forces MIN_SL_PIPS without re-checking position size.",
        proposedFixOptions: [
          "Reject the setup at scoring time when ATR < ATR_MIN_PIPS instead of letting it through to risk.",
          "When ATR feed returns 0, fall back to a 14-bar TR re-computation from the candle store.",
          "Add a hard assert in computeAtrStop() so the trade is killed before it reaches the broker.",
        ],
        model: "gpt-4o-mini",
        enrichedAt: iso(10 * 60_000),
      },
    },
  },
  {
    finding_id: 202, cluster_id: "drift/sharpe_30d/ewma#EURUSD",
    parent_finding_id: null, is_parent: true,
    layer: "B", category: "drift", rule_id: "drift/sharpe_30d/ewma",
    severity: "high", status: "open",
    title: "EWMA drift — sharpe_30d on EURUSD",
    occurrence_count: 2, last_seen_at: iso(45 * 60_000), created_at: iso(2 * 86_400_000),
    enrichment_status: "enriched", enrichment_attempts: 1, enrichment_cost_usd: 0.0008,
    related_run_ids: ["run-2026-04-22-eurusd-003"],
    body: {
      rule: { id: "drift/sharpe_30d/ewma", name: "EWMA drift on sharpe_30d", category: "drift", layer: "B" },
      detailed: "Rolling 30-day Sharpe on EURUSD has moved from 1.42 baseline to 0.61 (z=-3.1, alpha=0.1). Drop concentrated in the last 9 sessions. PSI on score distribution unchanged.",
      driftContext: { metric: "sharpe_30d", detector: "ewma", bucket: { symbol: "EURUSD" } },
      codePointers: [],
      acceptanceCriteria: [
        { label: "Re-baseline check", command: "npm test -- drift.runner", expect: "post-re-baseline z within ±2" },
      ],
      enrichment: {
        rewrittenOneLine: "EURUSD 30-day Sharpe halved over 9 sessions; score distribution unchanged so not a setup-quality issue — execution or management drift suspected.",
        riskCallout: "Distribution drift detected on the strategy's primary risk-adjusted return metric — recent regime diverges from the 90-day baseline.",
        proposedFixOptions: [
          "Replay the 9 affected sessions with verbose management logs and compare exit timing.",
          "Hold position-size at 0.5x until Sharpe returns inside the alarm band.",
        ],
        model: "claude-3-5-haiku-latest",
        enrichedAt: iso(40 * 60_000),
      },
    },
  },
  {
    finding_id: 303, cluster_id: "score_threshold_triggered:sharpe_30d",
    parent_finding_id: null, is_parent: true,
    layer: "C", category: "counterfactual", rule_id: "score_threshold_sweep_triggered",
    severity: "high", status: "open",
    title: "Drift→sweep: sharpe_30d on [EURUSD] — threshold uplift +3.8 pips",
    occurrence_count: 1, last_seen_at: iso(40 * 60_000), created_at: iso(40 * 60_000),
    enrichment_status: "enriched", enrichment_attempts: 1, enrichment_cost_usd: 0.0019,
    related_run_ids: ["layerC-2026-04-23-triggered-001"],
    body: {
      rule: { id: "score_threshold_sweep_triggered", name: "Score-threshold sweep (drift-triggered)", category: "counterfactual", layer: "C" },
      detailed: "Triggered by drift on sharpe_30d/EURUSD. Sweep over 90-day WAL replay shows current threshold 0.55 sits below the expectancy peak. Best alt threshold 0.70 yields +3.8 pips/trade with 134 simulated trades.",
      triggeredBy: { findingId: 202, layer: "B", ruleId: "drift/sharpe_30d/ewma", metric: "sharpe_30d", bucket: { symbol: "EURUSD" } },
      sweepData: {
        current: 0.55,
        bestThreshold: 0.70,
        upliftPips: 3.8,
        points: [
          { threshold: 0.30, expectancyPips: -1.2, trades: 412 },
          { threshold: 0.35, expectancyPips: -0.4, trades: 388 },
          { threshold: 0.40, expectancyPips:  0.8, trades: 351 },
          { threshold: 0.45, expectancyPips:  1.6, trades: 304 },
          { threshold: 0.50, expectancyPips:  2.1, trades: 261 },
          { threshold: 0.55, expectancyPips:  2.4, trades: 218 },
          { threshold: 0.60, expectancyPips:  3.2, trades: 188 },
          { threshold: 0.65, expectancyPips:  4.7, trades: 161 },
          { threshold: 0.70, expectancyPips:  6.2, trades: 134 },
          { threshold: 0.75, expectancyPips:  5.5, trades:  98 },
          { threshold: 0.80, expectancyPips:  4.1, trades:  61 },
          { threshold: 0.85, expectancyPips:  2.8, trades:  29 },
          { threshold: 0.90, expectancyPips:  1.0, trades:  11 },
        ],
      },
      codePointers: [
        { file: "src/strategy/scoring.ts", line_start: 24, symbol_name: "SCORE_MIN_THRESHOLD" },
      ],
      acceptanceCriteria: [
        { label: "Shadow-trade alt threshold", command: "npm run shadow -- --score-min=0.70", expect: "expectancy ≥ +3 pips over 1 cycle" },
      ],
      enrichment: {
        rewrittenOneLine: "EURUSD score threshold 0.55 leaves +3.8 pips/trade on the table; 0.70 is the 90-day expectancy peak with 134 sample trades.",
        riskCallout: "Counterfactual evidence linked to the active sharpe_30d drift on EURUSD — same regime, two different lenses agree.",
        proposedFixOptions: [
          "Promote 0.70 behind a feature flag and shadow-trade it for 1 cycle.",
          "Re-run the sweep on the prior 30-day window to confirm uplift is stable, not regime-of-the-week.",
        ],
        model: "gpt-4o-mini",
        enrichedAt: iso(35 * 60_000),
      },
    },
  },
  {
    finding_id: 404, cluster_id: "outcome_anomaly:exit_at_mfe_peak_then_reverse#GBPUSD",
    parent_finding_id: null, is_parent: true,
    layer: "A", category: "outcome_anomaly", rule_id: "exit_at_mfe_peak_then_reverse",
    severity: "medium", status: "open",
    title: "Exit-at-MFE-peak then reverse — GBPUSD (3 occurrences)",
    occurrence_count: 3, last_seen_at: iso(3 * 3600_000), created_at: iso(86_400_000),
    enrichment_status: "enriched", enrichment_attempts: 1, enrichment_cost_usd: 0.0011,
    related_run_ids: ["run-2026-04-23-gbpusd-004"],
    body: {
      rule: { id: "exit_at_mfe_peak_then_reverse", name: "Exit at MFE peak then reverse", category: "outcome_anomaly", layer: "A" },
      detailed: "GBPUSD setup exited within 1 candle of MFE peak then reversed >2R. Three of the last seven GBPUSD trades show this pattern.",
      codePointers: [
        { file: "src/management/trail.ts", line_start: 76, symbol_name: "tightenOnPeak" },
      ],
      acceptanceCriteria: [
        { label: "Trail logic test", command: "npm test -- management.trail", expect: "no exit within 1 ATR of MFE without confirmation" },
      ],
      enrichment: {
        rewrittenOneLine: "Trail tightens too aggressively on MFE — exits at the peak then misses the continuation.",
        riskCallout: "Management invariant violated; 'optimal exit' bias is leaking pips even when win-rate looks fine.",
        proposedFixOptions: [
          "Require a confirmation candle close past MFE before tightening trail.",
          "Switch trail mode from MFE-peak to ATR-multiple on momentum setups.",
        ],
        model: "heuristic@v1",
        enrichedAt: iso(2 * 3600_000),
      },
    },
  },
  {
    finding_id: 505, cluster_id: "code_pinpoint:pip_factor_heuristic",
    parent_finding_id: null, is_parent: true,
    layer: "A", category: "code_pinpoint", rule_id: "pip_factor_heuristic",
    severity: "low", status: "wontfix",
    title: "Hard-coded pip factor 10000 in 2 helpers",
    occurrence_count: 1, last_seen_at: iso(7 * 86_400_000), created_at: iso(7 * 86_400_000),
    related_run_ids: [],
    body: {
      rule: { id: "pip_factor_heuristic", name: "Hard-coded pip factor", category: "code_pinpoint", layer: "A" },
      detailed: "Two helpers in `src/critic/layers/counterfactual/paramSweep.ts` multiply by 10000 directly instead of using `pipSize(symbol)`.",
      codePointers: [
        { file: "src/critic/layers/counterfactual/paramSweep.ts", line_start: 198, symbol_name: "expectancyPips" },
      ],
      acceptanceCriteria: [],
    },
  },
];

const triggers: Record<number, number[]> = {
  202: [303], // drift on sharpe_30d triggered the sweep
};

let lastTickSig = "";
function statsFor(): any {
  const list = F;
  const bySeverity: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  const byLayer: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  for (const f of list) {
    bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
    byStatus[f.status] = (byStatus[f.status] || 0) + 1;
    byLayer[f.layer] = (byLayer[f.layer] || 0) + 1;
    byCategory[f.category] = (byCategory[f.category] || 0) + 1;
  }
  return {
    bySeverity, byStatus, byLayer, byCategory,
    totalParents: list.length, totalAll: list.length,
  };
}

function sendJson(res: any, code: number, body: any): void {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.setHeader("access-control-allow-origin", "*");
  res.end(JSON.stringify(body));
}

const SEV_RANK: Record<string, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

const server = createServer((req, res) => {
  const u = new URL(req.url ?? "/", "http://x");
  const p = u.pathname;
  res.setHeader("access-control-allow-origin", "*");
  if (p === "/" || p === "/index.html") {
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(TRIAGE_DASHBOARD_HTML);
    return;
  }
  if (p === "/api/health") return sendJson(res, 200, { ok: true });
  if (p === "/api/stats") return sendJson(res, 200, statsFor());
  if (p === "/api/findings") {
    const minSev = u.searchParams.get("minSeverity");
    const status = u.searchParams.get("status");
    const layer = u.searchParams.get("layer");
    const cat = u.searchParams.get("category");
    const ruleId = u.searchParams.get("ruleId");
    const minRank = minSev ? (SEV_RANK[minSev] ?? 0) : 0;
    const rows = F.filter((f) =>
      (status === "all" || !status ? true : f.status === status)
      && SEV_RANK[f.severity] >= minRank
      && (!layer || f.layer === layer)
      && (!cat || f.category.includes(cat))
      && (!ruleId || f.rule_id.includes(ruleId)),
    );
    return sendJson(res, 200, rows);
  }
  let m = p.match(/^\/api\/findings\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    const f = F.find((x) => x.finding_id === id);
    if (!f) return sendJson(res, 404, { error: "not found" });
    return sendJson(res, 200, f);
  }
  m = p.match(/^\/api\/findings\/(\d+)\/children$/);
  if (m) return sendJson(res, 200, []);
  m = p.match(/^\/api\/findings\/(\d+)\/triggers$/);
  if (m) {
    const ids = triggers[Number(m[1])] ?? [];
    return sendJson(res, 200, F.filter((x) => ids.includes(x.finding_id)));
  }
  if (p === "/api/events") {
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream");
    res.setHeader("cache-control", "no-cache, no-transform");
    res.setHeader("connection", "keep-alive");
    res.write(": ok\n\n");
    const send = (): void => {
      const sig = JSON.stringify(statsFor());
      if (sig !== lastTickSig) {
        lastTickSig = sig;
        res.write(`event: tick\ndata: ${JSON.stringify({ stats: statsFor() })}\n\n`);
      }
    };
    send();
    const tickT = setInterval(send, 2000);
    const hbT = setInterval(() => res.write(`: hb ${Date.now()}\n\n`), 15_000);
    req.on("close", () => { clearInterval(tickT); clearInterval(hbT); });
    return;
  }
  if (p.startsWith("/api/findings/") && req.method === "POST") {
    return sendJson(res, 200, { ok: true });
  }
  sendJson(res, 404, { error: "not found" });
});

const PORT = Number(process.env.PORT ?? 9111);
server.listen(PORT, "127.0.0.1", () => {
  // eslint-disable-next-line no-console
  console.log(`triage-ui demo on http://127.0.0.1:${PORT}`);
});
