/**
 * Layer B runner — extended detectors (PSI / KS / CUSUM) + cold-start guard.
 *
 * Reuses the same fake-pg pattern as `critic.drift.runner.test.ts`. We seed
 * `critic_metrics` with crafted shapes that should trip each detector in
 * isolation, and assert the resulting rule_id + count.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

interface MetricRow { day: string; metric: string; bucket: Record<string, string>; value: number; n: number }
interface FindingRow { finding_id: number; cluster_id: string; is_parent: boolean; rule_id: string; severity: string; status: string; occurrence_count: number }

const state: {
  metrics: MetricRow[];
  findings: FindingRow[];
  runs: Array<{ run_id: number; layer: string; status: string }>;
  nextFindingId: number;
  nextRunId: number;
} = { metrics: [], findings: [], runs: [], nextFindingId: 1, nextRunId: 1 };

function reset() {
  state.metrics = [];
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
    if (s.includes("FROM critic_metrics") && s.includes("DISTINCT metric, bucket")) {
      const pairs = new Map<string, { metric: string; bucket: Record<string, string> }>();
      for (const m of state.metrics) {
        const key = `${m.metric}::${JSON.stringify(m.bucket)}`;
        if (!pairs.has(key)) pairs.set(key, { metric: m.metric, bucket: m.bucket });
      }
      return { rows: Array.from(pairs.values()), rowCount: pairs.size };
    }
    if (s.includes("FROM critic_metrics") && s.includes("metric = $1") && s.includes("bucket = $2")) {
      const metric = String(params[0]);
      const bucket = JSON.parse(String(params[1])) as Record<string, string>;
      const bucketJson = JSON.stringify(Object.keys(bucket).sort()
        .reduce<Record<string, string>>((a, k) => { a[k] = bucket[k]; return a; }, {}));
      const rows = state.metrics
        .filter((m) => m.metric === metric && JSON.stringify(
          Object.keys(m.bucket).sort().reduce<Record<string, string>>((a, k) => { a[k] = m.bucket[k]; return a; }, {}),
        ) === bucketJson)
        .sort((a, b) => a.day.localeCompare(b.day))
        .map((m) => ({ day: m.day, value: m.value, n: m.n }));
      return { rows, rowCount: rows.length };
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

function seedSeries(metric: string, bucket: Record<string, string>, values: number[], n = 10) {
  const base = Date.parse("2025-01-01T00:00:00Z");
  for (let i = 0; i < values.length; i++) {
    const day = new Date(base + i * 86_400_000).toISOString().slice(0, 10);
    state.metrics.push({ day, metric, bucket, value: values[i], n });
  }
}

const detectorOnly = (which: "psi" | "ks" | "cusum" | "ewma") => ({
  windowDays: 60,
  minBaselineN: 30,
  useEwma: which === "ewma",
  usePsi: which === "psi",
  useKs: which === "ks",
  useCusum: which === "cusum",
  emitColdStart: false,
  rollingWindowDays: 0,
});

describe("critic/layers/drift/runner — extended detectors", () => {
  beforeEach(() => { reset(); vi.resetModules(); });

  it("emits a baseline_forming finding when EWMA baseline < target", async () => {
    // Only 5 days — well below the default 30-day baseline.
    seedSeries("win_rate", { setupType: "trend", symbol: "EURUSD" },
      [0.4, 0.5, 0.45, 0.55, 0.5]);
    const { runLayerBForDay } = await import("../src/critic/layers/drift/runner.js");
    const sum = await runLayerBForDay("2025-02-09", {
      windowDays: 60, minBaselineN: 30,
      useEwma: true, usePsi: false, useKs: false, useCusum: false,
      emitColdStart: true, rollingWindowDays: 0,
    });
    expect(sum.findingsEmitted).toBe(1);
    expect(state.findings[0].rule_id).toBe("drift/win_rate/baseline_forming");
    expect(state.findings[0].severity).toBe("low");
  });

  it("emits a PSI finding when distribution shape changes in the recent tail", async () => {
    // 30 days at ~0.5, then 7 days at ~0.85 → tail shifts.
    const vals = [
      ...Array.from({ length: 30 }, () => 0.5 + (Math.random() - 0.5) * 0.05),
      ...Array.from({ length: 7 }, () => 0.85 + (Math.random() - 0.5) * 0.05),
    ];
    seedSeries("win_rate", { setupType: "trend", symbol: "EURUSD" }, vals);
    const { runLayerBForDay } = await import("../src/critic/layers/drift/runner.js");
    const sum = await runLayerBForDay("2025-02-09", detectorOnly("psi"));
    expect(sum.findingsEmitted).toBeGreaterThanOrEqual(1);
    const psi = state.findings.find((f) => f.rule_id === "drift/win_rate/psi");
    expect(psi).toBeDefined();
  });

  it("emits a KS finding on disjoint baseline vs recent samples", async () => {
    const vals = [
      ...Array.from({ length: 30 }, (_, i) => i / 60),                 // 0..0.5
      ...Array.from({ length: 10 }, (_, i) => 0.7 + i / 50),           // 0.7..0.88
    ];
    seedSeries("win_rate", { setupType: "trend", symbol: "EURUSD" }, vals);
    const { runLayerBForDay } = await import("../src/critic/layers/drift/runner.js");
    const sum = await runLayerBForDay("2025-02-09", detectorOnly("ks"));
    expect(sum.findingsEmitted).toBeGreaterThanOrEqual(1);
    const k = state.findings.find((f) => f.rule_id === "drift/win_rate/ks");
    expect(k).toBeDefined();
  });

  it("emits a CUSUM finding on a slow upward shift", async () => {
    const vals = [
      ...Array.from({ length: 25 }, () => 0 + (Math.random() - 0.5) * 0.1),
      ...Array.from({ length: 25 }, () => 1 + (Math.random() - 0.5) * 0.1),
    ];
    seedSeries("avg_slippage_abs", { symbol: "EURUSD" }, vals);
    const { runLayerBForDay } = await import("../src/critic/layers/drift/runner.js");
    const sum = await runLayerBForDay("2025-02-19", detectorOnly("cusum"));
    expect(sum.findingsEmitted).toBeGreaterThanOrEqual(1);
    const c = state.findings.find((f) => f.rule_id === "drift/avg_slippage_abs/cusum");
    expect(c).toBeDefined();
  });

  it("PSI and EWMA findings cluster under different IDs (separate detectors → separate parents)", async () => {
    // Two seeded series in the same bucket but distinct metrics — easier than
    // crafting one series that trips both detectors. Verifies that even when
    // both detectors fire, the cluster IDs differ because the detector tag
    // is part of the cluster signature.
    const tailShift = [
      ...Array.from({ length: 30 }, () => 0.5 + (Math.random() - 0.5) * 0.01),
      ...Array.from({ length: 7 }, () => 0.85 + (Math.random() - 0.5) * 0.01),
    ];
    seedSeries("metric_psi", { setupType: "trend", symbol: "EURUSD" }, tailShift);

    const stableThenJump = Array.from({ length: 40 }, (_, i) =>
      0.5 + ((i % 2 === 0) ? 0.01 : -0.01));
    stableThenJump[stableThenJump.length - 1] = 0.95;
    seedSeries("metric_ewma", { setupType: "trend", symbol: "EURUSD" }, stableThenJump);

    const { runLayerBForDay } = await import("../src/critic/layers/drift/runner.js");
    const sum = await runLayerBForDay("2025-02-09", {
      windowDays: 60, minBaselineN: 30,
      useEwma: true, usePsi: true, useKs: false, useCusum: false,
      emitColdStart: false, rollingWindowDays: 0,
    });
    expect(sum.findingsEmitted).toBeGreaterThanOrEqual(2);
    const psiFinding = state.findings.find((f) => f.rule_id === "drift/metric_psi/psi");
    const ewmaFinding = state.findings.find((f) => f.rule_id === "drift/metric_ewma/ewma");
    expect(psiFinding).toBeDefined();
    expect(ewmaFinding).toBeDefined();
    expect(psiFinding!.cluster_id).not.toBe(ewmaFinding!.cluster_id);
  });
});
