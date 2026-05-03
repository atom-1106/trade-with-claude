/**
 * Layer C — H6 budget-cap enforcement smoke tests.
 *
 * Verifies that `runLayerCForRange` honors `LayerCBudget` knobs:
 *   - `maxBuckets` stops the symbol loop and emits a `layer_c_budget_exceeded`
 *     finding with `budgetReason: "buckets"`.
 *   - `maxAblationTools` stops the ablation loop and emits a
 *     `layer_c_budget_exceeded` finding with `budgetReason: "ablation_tools"`.
 *   - `summary.elapsedMs` is always populated.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

interface FindingRow {
  finding_id: number;
  cluster_id: string;
  is_parent: boolean;
  rule_id: string;
  severity: string;
  status: string;
  occurrence_count: number;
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
      state.findings.push({
        finding_id: id,
        cluster_id: String(params[10]),
        is_parent: Boolean(params[12]),
        rule_id: String(params[2]),
        severity: String(params[3]),
        status: "new",
        occurrence_count: 1,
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

describe("critic/layers/counterfactual/runner — H6 budget caps", () => {
  beforeEach(async () => {
    reset();
    tmpRoot = await fsp.mkdtemp(join(tmpdir(), "critic-layerc-budget-"));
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

  it("trips on maxBuckets=1 with two-symbol WAL and emits a budget_exceeded finding", async () => {
    const { initWalWriter, emit, drainWalWriter } =
      await import("../src/critic/wal/writer.js");
    await initWalWriter();
    const day = "2025-06-05T10:00:00Z";
    for (const sym of ["EURUSD", "GBPUSD"]) {
      for (let i = 0; i < 6; i++) {
        emit({
          kind: "trade_completed", symbol: sym, setupId: "s",
          tradeId: `${sym}-${i}`, direction: "long",
          entryPrice: 1.1, exitPrice: 1.102, outcome: "win",
          entryTime: day, exitTime: day, holdDurationMs: 1,
          maxFavorableExcursion: 0.002, maxAdverseExcursion: 0.0002,
          managementActions: [], setupType: "trend", score: 0.9, pnlPips: 20,
          ts: day, runId: `r-${sym}-${i}`,
        } as import("../src/critic/wal/types.js").WalEvent);
      }
    }
    await drainWalWriter();

    const { runLayerCForRange } = await import(
      "../src/critic/layers/counterfactual/runner.js"
    );
    const sum = await runLayerCForRange("2025-06-05", "2025-06-05", {
      minTrades: 5, minUpliftPips: 1, current: 0.9,
      disableGateAblation: true,
      budget: { maxBuckets: 1 },
    });
    expect(sum.budgetExceeded).toBe(true);
    expect(sum.budgetReason).toBe("buckets");
    expect(sum.bucketsScanned).toBe(1);
    expect(typeof sum.elapsedMs).toBe("number");
    expect(sum.findingsEmitted).toBe(1);
    expect(state.findings[0].rule_id).toBe("layer_c_budget_exceeded");
    expect(state.findings[0].severity).toBe("low");
  });

  it("trips on maxAblationTools=0 and emits an ablation_tools budget finding", async () => {
    const { initWalWriter, emit, drainWalWriter } =
      await import("../src/critic/wal/writer.js");
    await initWalWriter();
    for (let i = 0; i < 8; i++) {
      emit({
        kind: "trade_skipped", symbol: "EURUSD",
        reason: "gate.momentum",
        proposedDirection: "long", proposedEntry: 1.1, score: 0.6,
        snapshotPath: "/tmp/snap",
        nextCandles: [{ ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 }],
        ts: "2025-06-05T10:00:00Z", runId: `r-gate-${i}`,
      } as import("../src/critic/wal/types.js").WalEvent);
    }
    await drainWalWriter();

    const { runLayerCForRange } = await import(
      "../src/critic/layers/counterfactual/runner.js"
    );
    const ablationByTool = new Map<string, "skip-pass-through" | "skip-bypass-gate" | "untestable">([
      ["gate.momentum", "skip-pass-through"],
    ]);
    const sum = await runLayerCForRange("2025-06-05", "2025-06-05", {
      minTrades: 9999, minUpliftPips: 9999,
      minSkipped: 5, minExpectancyPips: 1, ablationByTool,
      budget: { maxAblationTools: 0 },
    });
    expect(sum.budgetExceeded).toBe(true);
    expect(sum.budgetReason).toBe("ablation_tools");
    expect(sum.ablationsScanned).toBe(0);
    expect(sum.findingsEmitted).toBe(1);
    expect(state.findings[0].rule_id).toBe("layer_c_budget_exceeded");
  });

  it("populates elapsedMs even on a no-op run", async () => {
    const { initWalWriter, drainWalWriter } =
      await import("../src/critic/wal/writer.js");
    await initWalWriter();
    await drainWalWriter();
    const { runLayerCForRange } = await import(
      "../src/critic/layers/counterfactual/runner.js"
    );
    const sum = await runLayerCForRange("2025-06-05", "2025-06-05", {
      disableGateAblation: true,
    });
    expect(sum.budgetExceeded).toBeFalsy();
    expect(typeof sum.elapsedMs).toBe("number");
    expect(sum.bucketsScanned).toBe(0);
    expect(sum.findingsEmitted).toBe(0);
  });
});
