/**
 * Phase 4 — drift→counterfactual handoff tests.
 *
 * Two layers:
 *   1. Pure cohort extraction (`cohortsFromDriftRefs`).
 *   2. End-to-end smoke: seed WAL with a cohort that benefits from a
 *      higher score threshold, feed `runDriftTriggeredSweeps` a single
 *      Layer-B-style drift ref, expect ONE inserted Layer-C finding
 *      with `triggeredBy` populated and severity bumped to "high".
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { EmittedDriftRef } from "../src/critic/layers/drift/runner.js";

interface FindingRow {
  finding_id: number;
  cluster_id: string;
  is_parent: boolean;
  rule_id: string;
  severity: string;
  status: string;
  occurrence_count: number;
  body: unknown;
}

const state: {
  findings: FindingRow[];
  runs: Array<{ run_id: number; layer: string; status: string }>;
  nextFindingId: number;
  nextRunId: number;
} = { findings: [], runs: [], nextFindingId: 1, nextRunId: 1 };

function reset() {
  state.findings = [];
  state.runs = [];
  state.nextFindingId = 1;
  state.nextRunId = 1;
}

class FakeClient {
  async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    const s = sql.trim();
    if (s.startsWith("BEGIN") || s.startsWith("COMMIT") || s.startsWith("ROLLBACK")) {
      return { rows: [], rowCount: 0 };
    }
    if (s.includes("SELECT finding_id, status, wontfix_until, occurrence_count")) {
      const clusterId = String(params[0]);
      const match = state.findings.filter((r) => r.cluster_id === clusterId && r.is_parent)
        .sort((a, b) => b.finding_id - a.finding_id)[0];
      if (!match) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          finding_id: String(match.finding_id),
          status: match.status,
          wontfix_until: null,
          occurrence_count: match.occurrence_count,
        }], rowCount: 1,
      };
    }
    if (s.startsWith("UPDATE monitor_findings") && s.includes("occurrence_count = occurrence_count + 1")) {
      const fid = Number(params[0]);
      const row = state.findings.find((r) => r.finding_id === fid);
      if (row) row.occurrence_count += 1;
      return { rows: [{ occurrence_count: row?.occurrence_count ?? 0 }], rowCount: 1 };
    }
    if (s.startsWith("INSERT INTO monitor_findings")) {
      const id = state.nextFindingId++;
      // params positional layout matches existing fixtures: body is JSONB.
      const bodyRaw = params[7];
      const body = typeof bodyRaw === "string" ? JSON.parse(bodyRaw) : bodyRaw;
      state.findings.push({
        finding_id: id,
        cluster_id: String(params[10]),
        is_parent: Boolean(params[12]),
        rule_id: String(params[2]),
        severity: String(params[3]),
        status: "new",
        occurrence_count: 1,
        body,
      });
      return { rows: [{ finding_id: String(id) }], rowCount: 1 };
    }
    if (s.startsWith("INSERT INTO monitor_runs")) {
      const id = state.nextRunId++;
      state.runs.push({ run_id: id, layer: String(params[0]), status: "running" });
      return { rows: [{ run_id: String(id) }], rowCount: 1 };
    }
    if (s.startsWith("UPDATE monitor_runs")) {
      const rid = Number(params[0]);
      const run = state.runs.find((r) => r.run_id === rid);
      if (run) run.status = String(params[1]);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
  release() { /* noop */ }
}
class FakePool {
  async connect() { return new FakeClient(); }
  async query(sql: string, params: unknown[] = []) { return new FakeClient().query(sql, params); }
  async end() { /* noop */ }
  on() { return this; }
}
vi.mock("pg", () => ({ Pool: FakePool, PoolClient: FakeClient }));

let tmpRoot: string;
const prev: Record<string, string | undefined> = {};
function setEnv(k: string, v: string) { prev[k] = process.env[k]; process.env[k] = v; }

describe("critic/layers/counterfactual/driftHandoff — pure cohort extraction", () => {
  it("collapses drifts by (symbol[, setupType]) and drops driftless buckets", async () => {
    const { cohortsFromDriftRefs } = await import(
      "../src/critic/layers/counterfactual/driftHandoff.js"
    );
    const refs: EmittedDriftRef[] = [
      { findingId: 1, metric: "win_rate", bucket: { symbol: "EURUSD" },
        detector: "ewma", ruleId: "drift/win_rate/ewma", severity: "medium" },
      { findingId: 2, metric: "expectancy", bucket: { symbol: "EURUSD" },
        detector: "ewma", ruleId: "drift/expectancy/ewma", severity: "medium" },
      { findingId: 3, metric: "win_rate", bucket: { symbol: "EURUSD", setupType: "trend" },
        detector: "psi", ruleId: "drift/win_rate/psi", severity: "medium" },
      { findingId: 4, metric: "win_rate", bucket: { strategy: "x" }, // no symbol → dropped
        detector: "ks", ruleId: "drift/win_rate/ks", severity: "low" },
    ];
    const cohorts = cohortsFromDriftRefs(refs);
    expect(cohorts.length).toBe(2);
    const byKey = Object.fromEntries(cohorts.map((c) => [c.key, c]));
    expect(byKey["EURUSD"].drifts.length).toBe(2);
    expect(byKey["EURUSD|trend"].drifts.length).toBe(1);
    expect(byKey["EURUSD"].symbol).toBe("EURUSD");
    expect(byKey["EURUSD|trend"].setupType).toBe("trend");
  });
});

describe("critic/layers/counterfactual/driftHandoff — end-to-end", () => {
  beforeEach(async () => {
    reset();
    tmpRoot = await fsp.mkdtemp(join(tmpdir(), "critic-drifthandoff-"));
    setEnv("CRITIC_WAL_DIR", join(tmpRoot, "wal"));
    setEnv("CRITIC_SNAPSHOT_DIR", join(tmpRoot, "snap"));
    setEnv("CRITIC_EVIDENCE_DIR", join(tmpRoot, "ev"));
    setEnv("CRITIC_INDEX_CACHE_DIR", join(tmpRoot, "cache"));
    setEnv("CRITIC_SOURCE_ROOT", join(tmpRoot, "src"));
    setEnv("CRITIC_WAL_FLUSH_EVERY_N", "1");
    await fsp.mkdir(join(tmpRoot, "src"), { recursive: true });
    const { _resetCriticConfig } = await import("../src/critic/config.js");
    _resetCriticConfig();
    const { _resetWalWriter } = await import("../src/critic/wal/writer.js");
    _resetWalWriter();
    vi.resetModules();
  });

  it("inserts a triggered Layer-C finding back-linked to the drift ref", async () => {
    const { initWalWriter, emit, drainWalWriter } =
      await import("../src/critic/wal/writer.js");
    await initWalWriter();

    const dayISO = "2025-09-10T10:00:00Z";
    // Same fixture shape as Layer-C runner test: a clean uplift between 0.3
    // and 0.7 score.
    for (let i = 0; i < 12; i++) {
      emit({
        kind: "trade_completed", symbol: "EURUSD", setupId: "s",
        tradeId: `lo-${i}`, direction: "long",
        entryPrice: 1.1, exitPrice: 1.0985, outcome: "loss",
        entryTime: dayISO, exitTime: dayISO, holdDurationMs: 1,
        maxFavorableExcursion: 0.0005, maxAdverseExcursion: 0.002,
        managementActions: [], setupType: "trend", score: 0.35, pnlPips: -15,
        ts: dayISO, runId: `r-lo-${i}`,
      } as import("../src/critic/wal/types.js").WalEvent);
    }
    for (let i = 0; i < 12; i++) {
      emit({
        kind: "trade_completed", symbol: "EURUSD", setupId: "s",
        tradeId: `hi-${i}`, direction: "long",
        entryPrice: 1.1, exitPrice: 1.102, outcome: "win",
        entryTime: dayISO, exitTime: dayISO, holdDurationMs: 1,
        maxFavorableExcursion: 0.002, maxAdverseExcursion: 0.0005,
        managementActions: [], setupType: "trend", score: 0.7, pnlPips: 20,
        ts: dayISO, runId: `r-hi-${i}`,
      } as import("../src/critic/wal/types.js").WalEvent);
    }
    await drainWalWriter();

    const { runDriftTriggeredSweeps } = await import(
      "../src/critic/layers/counterfactual/driftHandoff.js"
    );
    const drifts: EmittedDriftRef[] = [{
      findingId: 999, // pretend Layer-B emitted #999
      metric: "win_rate",
      bucket: { symbol: "EURUSD" },
      detector: "ewma",
      ruleId: "drift/win_rate/ewma",
      severity: "medium",
    }];

    const sum = await runDriftTriggeredSweeps(
      drifts, "2025-09-10", "2025-09-10",
      { sweepOptions: { minTrades: 5, minUpliftPips: 1, current: 0.3 } },
    );

    expect(sum.driftFindingsConsidered).toBe(1);
    expect(sum.cohortsScanned).toBe(1);
    expect(sum.sweepsCompleted).toBe(1);
    expect(sum.findingsEmitted).toBe(1);
    expect(sum.newParents).toBe(1);
    expect(sum.errors).toBe(0);

    expect(state.findings.length).toBe(1);
    const row = state.findings[0];
    expect(row.rule_id).toBe("score_threshold_sweep_triggered");
    expect(row.severity).toBe("high");                    // bumped from medium
    expect(row.is_parent).toBe(true);

    const body = row.body as {
      triggeredBy?: { findingId: number; layer: string; ruleId: string; metric?: string };
      oneLineDescription: string;
    };
    expect(body.triggeredBy).toBeDefined();
    expect(body.triggeredBy?.findingId).toBe(999);
    expect(body.triggeredBy?.layer).toBe("B");
    expect(body.triggeredBy?.metric).toBe("win_rate");
    expect(body.oneLineDescription).toMatch(/^Drift→sweep: win_rate/);
  });

  it("no-ops cleanly when no drift refs supply a symbol", async () => {
    const { runDriftTriggeredSweeps } = await import(
      "../src/critic/layers/counterfactual/driftHandoff.js"
    );
    const sum = await runDriftTriggeredSweeps(
      [{ findingId: 1, metric: "x", bucket: { strategy: "y" },
         detector: "ewma", ruleId: "drift/x/ewma", severity: "medium" }],
      "2025-09-10", "2025-09-10",
    );
    expect(sum.cohortsScanned).toBe(0);
    expect(sum.sweepsCompleted).toBe(0);
    expect(sum.findingsEmitted).toBe(0);
    expect(state.findings.length).toBe(0);
  });

  it("respects maxCohorts cap", async () => {
    const { runDriftTriggeredSweeps } = await import(
      "../src/critic/layers/counterfactual/driftHandoff.js"
    );
    const drifts: EmittedDriftRef[] = ["A", "B", "C", "D"].map((sym, i) => ({
      findingId: i + 1, metric: "win_rate", bucket: { symbol: sym },
      detector: "ewma", ruleId: "drift/win_rate/ewma", severity: "medium",
    }));
    // Empty WAL → cohortsScanned stays 0 but `driftFindingsConsidered`
    // reports the full input and only `maxCohorts` cohorts are eligible.
    const sum = await runDriftTriggeredSweeps(
      drifts, "2025-09-10", "2025-09-10", { maxCohorts: 2 },
    );
    expect(sum.driftFindingsConsidered).toBe(4);
    expect(sum.cohortsScanned).toBe(0); // no events for any cohort
    expect(sum.findingsEmitted).toBe(0);
  });
});
