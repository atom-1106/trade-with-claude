/**
 * Layer B runner smoke-test with fake pg.
 *
 * Seeds `critic_metrics` in-memory, runs `runLayerBForDay`, and asserts:
 *   - A series whose latest day drifts produces exactly one finding.
 *   - A stable series produces no finding.
 *   - Findings for the same (metric, bucket) share a cluster signature.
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
    // Findings-store parent lookup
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

describe("critic/layers/drift/runner — Layer B smoke", () => {
  beforeEach(() => {
    reset();
    vi.resetModules();
  });

  function seedSeries(metric: string, bucket: Record<string, string>, values: number[], n = 10) {
    const base = Date.parse("2025-01-01T00:00:00Z");
    for (let i = 0; i < values.length; i++) {
      const day = new Date(base + i * 86_400_000).toISOString().slice(0, 10);
      state.metrics.push({ day, metric, bucket, value: values[i], n });
    }
  }

  function legacyEwmaOnly(extra: Record<string, unknown> = {}) {
    return {
      windowDays: 60,
      minBaselineN: 30,
      usePsi: false,
      useKs: false,
      useCusum: false,
      emitColdStart: false,
      rollingWindowDays: 0,
      ...extra,
    };
  }

  it("emits one finding when a series drifts on the latest day", async () => {
    // Stable series, last day jumps by > 3x baseline std.
    const baseline = Array.from({ length: 40 }, (_, i) => 0.5 + ((i % 2 === 0) ? 0.01 : -0.01));
    baseline[baseline.length - 1] = 0.9;
    seedSeries("win_rate", { setupType: "trend", symbol: "EURUSD" }, baseline);

    const { runLayerBForDay } = await import("../src/critic/layers/drift/runner.js");
    const sum = await runLayerBForDay("2025-02-09", legacyEwmaOnly());

    expect(sum.seriesScanned).toBe(1);
    expect(sum.driftsFound).toBe(1);
    expect(sum.findingsEmitted).toBe(1);
    expect(sum.newParents).toBe(1);
    expect(sum.errors).toBe(0);
    expect(state.findings.length).toBe(1);
    expect(state.findings[0].rule_id).toBe("drift/win_rate/ewma");
    expect(state.findings[0].is_parent).toBe(true);
  });

  it("emits no findings for a stable series", async () => {
    const stable = Array.from({ length: 40 }, () => 0.5 + (Math.random() - 0.5) * 0.001);
    seedSeries("win_rate", { setupType: "trend", symbol: "EURUSD" }, stable);

    const { runLayerBForDay } = await import("../src/critic/layers/drift/runner.js");
    const sum = await runLayerBForDay("2025-02-09", legacyEwmaOnly());

    expect(sum.seriesScanned).toBe(1);
    expect(sum.driftsFound).toBe(0);
    expect(sum.findingsEmitted).toBe(0);
    expect(state.findings.length).toBe(0);
  });

  it("second drift on same (metric, bucket) appends as child, not new parent", async () => {
    const baseline = Array.from({ length: 40 }, (_, i) => 0.5 + ((i % 2 === 0) ? 0.01 : -0.01));
    baseline[baseline.length - 1] = 0.9;
    seedSeries("win_rate", { setupType: "trend", symbol: "EURUSD" }, baseline);

    const { runLayerBForDay } = await import("../src/critic/layers/drift/runner.js");
    await runLayerBForDay("2025-02-09", legacyEwmaOnly());
    const sum2 = await runLayerBForDay("2025-02-09", legacyEwmaOnly());

    expect(sum2.newParents).toBe(0);
    expect(sum2.childrenAppended).toBe(1);
    // Parent occurrence count bumped; state.findings has 1 parent + 1 child = 2 rows
    const parent = state.findings.find((r) => r.is_parent);
    expect(parent?.occurrence_count).toBe(2);
    expect(state.findings.length).toBe(2);
  });
});
