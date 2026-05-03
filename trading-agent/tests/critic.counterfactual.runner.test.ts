/**
 * Layer C runner smoke-test with real WAL writer + fake pg.
 *
 * Seeds WAL with a mix of completed trades at low score with bad outcomes and
 * skipped trades at high score with strong forward-candle outcomes. Expects
 * `runLayerCForRange` to emit exactly one `score_threshold_sweep` finding for
 * the EURUSD bucket.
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

describe("critic/layers/counterfactual/runner — Layer C smoke", () => {
  beforeEach(async () => {
    reset();
    tmpRoot = await fsp.mkdtemp(join(tmpdir(), "critic-layerc-"));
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

  it("emits a score_threshold_sweep finding when a higher threshold beats current", async () => {
    const { initWalWriter, emit, drainWalWriter } =
      await import("../src/critic/wal/writer.js");
    await initWalWriter();

    const dayISO = "2025-06-05T10:00:00Z";
    // 12 losers at score 0.35 → real outcome loss 15 pips each.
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
    // 12 winners at score 0.7 → real outcome win 20 pips each.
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

    const { runLayerCForRange } = await import(
      "../src/critic/layers/counterfactual/runner.js"
    );
    const sum = await runLayerCForRange("2025-06-05", "2025-06-05", {
      minTrades: 5, minUpliftPips: 1, current: 0.3,
    });

    expect(sum.bucketsScanned).toBe(1);
    expect(sum.sweepsCompleted).toBe(1);
    expect(sum.findingsEmitted).toBe(1);
    expect(sum.newParents).toBe(1);
    expect(sum.errors).toBe(0);
    expect(state.findings.length).toBe(1);
    expect(state.findings[0].rule_id).toBe("score_threshold_sweep");
    expect(state.findings[0].is_parent).toBe(true);
  });

  it("emits no finding when current threshold is already optimal", async () => {
    const { initWalWriter, emit, drainWalWriter } =
      await import("../src/critic/wal/writer.js");
    await initWalWriter();

    // All completed trades have score 0.9 and are all winners → raising the
    // threshold cannot improve expectancy (no eligible uplift).
    for (let i = 0; i < 20; i++) {
      emit({
        kind: "trade_completed", symbol: "EURUSD", setupId: "s",
        tradeId: `w-${i}`, direction: "long",
        entryPrice: 1.1, exitPrice: 1.102, outcome: "win",
        entryTime: "2025-06-05T10:00:00Z", exitTime: "2025-06-05T11:00:00Z",
        holdDurationMs: 1, maxFavorableExcursion: 0.002, maxAdverseExcursion: 0.0002,
        managementActions: [], setupType: "trend", score: 0.9, pnlPips: 20,
        ts: "2025-06-05T11:00:00Z", runId: `r-w-${i}`,
      } as import("../src/critic/wal/types.js").WalEvent);
    }
    await drainWalWriter();

    const { runLayerCForRange } = await import(
      "../src/critic/layers/counterfactual/runner.js"
    );
    const sum = await runLayerCForRange("2025-06-05", "2025-06-05", {
      minTrades: 5, minUpliftPips: 1, current: 0.9,
    });

    expect(sum.bucketsScanned).toBe(1);
    expect(sum.findingsEmitted).toBe(0);
    expect(state.findings.length).toBe(0);
  });

  it("emits a gate_ablation_uplift finding when an ablatable gate blocked profitable trades", async () => {
    const { initWalWriter, emit, drainWalWriter } =
      await import("../src/critic/wal/writer.js");
    await initWalWriter();

    // 8 skipped-by-gate events with forward candles that all hit TP long.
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
      // Keep param-sweep silent (no completed trades), exercise only ablation.
      minTrades: 9999, minUpliftPips: 9999,
      // Ablation thresholds: 8 sims, ~10 pips expectancy -> clear pass.
      minSkipped: 5, minExpectancyPips: 1, ablationByTool,
    });

    expect(sum.ablationsScanned).toBe(1);
    expect(sum.ablationFindings).toBe(1);
    expect(sum.findingsEmitted).toBe(1);
    expect(sum.newParents).toBe(1);
    expect(state.findings[0].rule_id).toBe("gate_ablation_uplift");
  });

  it("respects disableGateAblation opt-out", async () => {
    const { initWalWriter, emit, drainWalWriter } =
      await import("../src/critic/wal/writer.js");
    await initWalWriter();
    emit({
      kind: "trade_skipped", symbol: "EURUSD",
      reason: "gate.momentum",
      proposedDirection: "long", proposedEntry: 1.1, score: 0.6,
      snapshotPath: "/tmp/snap",
      nextCandles: [{ ts: "t", o: 1.1, h: 1.102, l: 1.099, c: 1.101 }],
      ts: "2025-06-05T10:00:00Z", runId: "r-gate-0",
    } as import("../src/critic/wal/types.js").WalEvent);
    await drainWalWriter();

    const { runLayerCForRange } = await import(
      "../src/critic/layers/counterfactual/runner.js"
    );
    const sum = await runLayerCForRange("2025-06-05", "2025-06-05", {
      disableGateAblation: true,
      minTrades: 9999, minUpliftPips: 9999,
    });
    expect(sum.ablationsScanned).toBe(0);
    expect(sum.ablationFindings).toBe(0);
    expect(sum.findingsEmitted).toBe(0);
  });

  it("perSetupCohorts partitions by setupType and emits one finding per affected cohort", async () => {
    const { initWalWriter, emit, drainWalWriter } =
      await import("../src/critic/wal/writer.js");
    await initWalWriter();
    const day = "2025-06-05";
    // Cohort A: trend — clear uplift (losers at 0.35, winners at 0.7).
    for (let i = 0; i < 12; i++) {
      emit({
        kind: "trade_completed", symbol: "EURUSD", setupId: "s",
        tradeId: `t-lo-${i}`, direction: "long",
        entryPrice: 1.1, exitPrice: 1.0985, outcome: "loss",
        entryTime: `${day}T10:00:00Z`, exitTime: `${day}T10:30:00Z`,
        holdDurationMs: 1, maxFavorableExcursion: 0.0005, maxAdverseExcursion: 0.002,
        managementActions: [], setupType: "trend", score: 0.35, pnlPips: -15,
        ts: `${day}T10:30:00Z`, runId: `r-t-lo-${i}`,
      } as import("../src/critic/wal/types.js").WalEvent);
    }
    for (let i = 0; i < 12; i++) {
      emit({
        kind: "trade_completed", symbol: "EURUSD", setupId: "s",
        tradeId: `t-hi-${i}`, direction: "long",
        entryPrice: 1.1, exitPrice: 1.102, outcome: "win",
        entryTime: `${day}T10:00:00Z`, exitTime: `${day}T10:30:00Z`,
        holdDurationMs: 1, maxFavorableExcursion: 0.002, maxAdverseExcursion: 0.0005,
        managementActions: [], setupType: "trend", score: 0.7, pnlPips: 20,
        ts: `${day}T10:30:00Z`, runId: `r-t-hi-${i}`,
      } as import("../src/critic/wal/types.js").WalEvent);
    }
    // Cohort B: reversal — all winners at 0.9, no uplift available.
    for (let i = 0; i < 12; i++) {
      emit({
        kind: "trade_completed", symbol: "EURUSD", setupId: "s",
        tradeId: `r-ok-${i}`, direction: "long",
        entryPrice: 1.1, exitPrice: 1.102, outcome: "win",
        entryTime: `${day}T10:00:00Z`, exitTime: `${day}T10:30:00Z`,
        holdDurationMs: 1, maxFavorableExcursion: 0.002, maxAdverseExcursion: 0.0002,
        managementActions: [], setupType: "reversal", score: 0.9, pnlPips: 20,
        ts: `${day}T10:30:00Z`, runId: `r-r-ok-${i}`,
      } as import("../src/critic/wal/types.js").WalEvent);
    }
    await drainWalWriter();

    const { runLayerCForRange } = await import(
      "../src/critic/layers/counterfactual/runner.js"
    );
    const sum = await runLayerCForRange(day, day, {
      perSetupCohorts: true,
      minTrades: 5, minUpliftPips: 1, current: 0.3,
      disableGateAblation: true,
    });
    // 2 cohorts scanned, only the "trend" cohort should emit.
    expect(sum.bucketsScanned).toBe(2);
    expect(sum.sweepsCompleted).toBe(2);
    expect(sum.findingsEmitted).toBe(1);
    expect(state.findings.length).toBe(1);
    expect(state.findings[0].rule_id).toBe("score_threshold_sweep");
  });
});
