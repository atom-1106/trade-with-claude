/**
 * End-to-end Layer A runner test.
 *
 * Exercises the full path:
 *   WAL writer (real, tmp dir)
 *     → runLayerAForRun
 *       → streamRun (real reader)
 *       → groupEvents + INVARIANT_CATALOG.detect
 *       → insertFinding (cluster-aware, single-writer queue)
 *       → bundleEvidence + maybeSendAlert on new parents
 *       → endRun
 *
 * Postgres is faked in-memory: we track inserted findings rows so cluster
 * parent/child logic is truly exercised. Bundler and webhook are mocked to
 * verify they are invoked with the right payload.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// ─── Fake pg ────────────────────────────────────────────────────────────────
interface FakeRow {
  finding_id: number;
  cluster_id: string;
  is_parent: boolean;
  status: string;
  wontfix_until: Date | null;
  occurrence_count: number;
  severity: string;
  rule_id: string;
  related_run_ids: string[];
}

const state: {
  findings: FakeRow[];
  runs: Array<{ run_id: number; layer: string; status: string; summary?: unknown; error?: string | null; ended_at?: Date }>;
  nextFindingId: number;
  nextRunId: number;
  queries: Array<{ sql: string; params: unknown[] }>;
} = { findings: [], runs: [], nextFindingId: 1, nextRunId: 1, queries: [] };

function resetFakeDb() {
  state.findings = [];
  state.runs = [];
  state.nextFindingId = 1;
  state.nextRunId = 1;
  state.queries = [];
}

class FakeClient {
  async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    state.queries.push({ sql, params });
    const s = sql.trim();

    if (s.startsWith("BEGIN") || s.startsWith("COMMIT") || s.startsWith("ROLLBACK")) {
      return { rows: [], rowCount: 0 };
    }
    if (s.includes("SELECT finding_id, status, wontfix_until, occurrence_count")) {
      const clusterId = params[0] as string;
      const match = state.findings
        .filter((r) => r.cluster_id === clusterId && r.is_parent)
        .sort((a, b) => b.finding_id - a.finding_id)[0];
      if (!match) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          finding_id: String(match.finding_id),
          status: match.status,
          wontfix_until: match.wontfix_until,
          occurrence_count: match.occurrence_count,
        }],
        rowCount: 1,
      };
    }
    if (s.startsWith("UPDATE monitor_findings") && s.includes("occurrence_count = occurrence_count + 1")) {
      const findingId = Number(params[0]);
      const row = state.findings.find((r) => r.finding_id === findingId);
      if (row) row.occurrence_count += 1;
      return { rows: [{ occurrence_count: row?.occurrence_count ?? 0 }], rowCount: 1 };
    }
    if (s.startsWith("INSERT INTO monitor_findings")) {
      const id = state.nextFindingId++;
      const row: FakeRow = {
        finding_id: id,
        cluster_id: String(params[10]),
        is_parent: Boolean(params[12]),
        status: "new",
        wontfix_until: null,
        occurrence_count: 1,
        severity: String(params[3]),
        rule_id: String(params[2]),
        related_run_ids: params[9] as string[],
      };
      state.findings.push(row);
      return { rows: [{ finding_id: String(id) }], rowCount: 1 };
    }
    if (s.startsWith("INSERT INTO monitor_runs")) {
      const id = state.nextRunId++;
      state.runs.push({ run_id: id, layer: String(params[0]), status: "running" });
      return { rows: [{ run_id: String(id) }], rowCount: 1 };
    }
    if (s.startsWith("UPDATE monitor_runs")) {
      const runId = Number(params[0]);
      const run = state.runs.find((r) => r.run_id === runId);
      if (run) {
        run.status = String(params[1]);
        run.summary = JSON.parse(String(params[2]));
        run.error = params[3] as string | null;
        run.ended_at = new Date();
      }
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

// ─── Mock bundler + webhook (verify invocation, skip real work) ──────────────
const bundleCalls: Array<{ findingId: number; ruleId: string }> = [];
vi.mock("../src/critic/evidence/bundler.js", () => ({
  bundleEvidence: vi.fn(async (input: { findingId: number; ruleId: string }) => {
    bundleCalls.push({ findingId: input.findingId, ruleId: input.ruleId });
    return { bundleDir: "/tmp/fake", gitSha: "abc", wroteFiles: [], errors: [] };
  }),
}));

const alertCalls: Array<{ findingId: number; severity: string; sent: boolean }> = [];
vi.mock("../src/critic/alerting/webhook.js", async () => {
  const actual = await vi.importActual<typeof import("../src/critic/alerting/webhook.js")>(
    "../src/critic/alerting/webhook.js",
  );
  return {
    ...actual,
    maybeSendAlert: vi.fn(async (input: {
      findingId: number;
      report: { severity: string };
      isNewParent: boolean;
      absorbedByWontfix: boolean;
    }) => {
      const sent = input.report.severity === "critical" && input.isNewParent && !input.absorbedByWontfix;
      alertCalls.push({ findingId: input.findingId, severity: input.report.severity, sent });
      return sent ? { sent: true, status: 200 } : { sent: false, skipped: "policy" as const };
    }),
  };
});

// ─── Test ────────────────────────────────────────────────────────────────────
let tmpRoot: string;
const prev: Record<string, string | undefined> = {};
function setEnv(k: string, v: string) { prev[k] = process.env[k]; process.env[k] = v; }

describe("critic/layers/invariants/runner — e2e", () => {
  beforeEach(async () => {
    resetFakeDb();
    bundleCalls.length = 0;
    alertCalls.length = 0;
    tmpRoot = await fsp.mkdtemp(join(tmpdir(), "critic-runner-e2e-"));
    setEnv("CRITIC_WAL_DIR", join(tmpRoot, "wal"));
    setEnv("CRITIC_SNAPSHOT_DIR", join(tmpRoot, "snap"));
    setEnv("CRITIC_EVIDENCE_DIR", join(tmpRoot, "evidence"));
    setEnv("CRITIC_INDEX_CACHE_DIR", join(tmpRoot, "cache"));
    setEnv("CRITIC_SOURCE_ROOT", join(tmpRoot, "src"));
    setEnv("CRITIC_WAL_FLUSH_EVERY_N", "10000");
    setEnv("CRITIC_WAL_FLUSH_EVERY_MS", "1000000");
    await fsp.mkdir(join(tmpRoot, "src"), { recursive: true });

    const { _resetCriticConfig } = await import("../src/critic/config.js");
    _resetCriticConfig();
    vi.resetModules();
  });

  afterEach(async () => {
    const { _resetWalWriter } = await import("../src/critic/wal/writer.js");
    await _resetWalWriter();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    const { _resetCriticConfig } = await import("../src/critic/config.js");
    _resetCriticConfig();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => { /* Windows may hold handles briefly */ });
  });

  it("drains a WAL run, fires missing_gate_execution (critical), persists parent, bundles + alerts", async () => {
    const { initWalWriter, emit, drainWalWriter } = await import("../src/critic/wal/writer.js");
    const { streamRun } = await import("../src/critic/wal/reader.js");
    const { runLayerAForRun } = await import("../src/critic/layers/invariants/runner.js");

    await initWalWriter();
    const runId = "e2e-run-1";
    const ts = "2025-01-01T00:00:00.000Z";

    emit({ eventId: "1", ts, runId, kind: "pipeline_start",
      symbol: "EURUSD", profile: "default", entryTimeframe: "5m", htfTimeframes: [], candleCount: 100 });
    // Only gate 1 runs — TRADE verdict should trigger missing_gate_execution.
    emit({ eventId: "2", ts, runId, kind: "step_start",
      symbol: "EURUSD", stepId: 1, stepName: "s1", phase: "p", isGate: true });
    emit({ eventId: "3", ts, runId, kind: "step_end",
      symbol: "EURUSD", stepId: 1, status: "passed", durationMs: 1 });
    emit({ eventId: "4", ts, runId, kind: "pipeline_end",
      symbol: "EURUSD", finalVerdict: "TRADE", durationMs: 10, stepsCompleted: 1 });
    await drainWalWriter();

    // Sanity: reader finds our events.
    const read: unknown[] = [];
    for await (const ev of streamRun(runId)) read.push(ev);
    expect(read.length).toBeGreaterThan(0);

    const summary = await runLayerAForRun(runId);

    expect(summary.findingsEmitted).toBeGreaterThan(0);
    expect(summary.newParents).toBeGreaterThan(0);
    expect(summary.errors).toBe(0);

    // DB: at least one parent row for missing_gate_execution at critical severity.
    const missingGate = state.findings.find((f) => f.rule_id === "missing_gate_execution");
    expect(missingGate).toBeDefined();
    expect(missingGate!.is_parent).toBe(true);
    expect(missingGate!.severity).toBe("critical");

    // Bundler invoked for new parent.
    expect(bundleCalls.some((c) => c.ruleId === "missing_gate_execution")).toBe(true);
    // Alert invoked and sent because new parent + critical.
    expect(alertCalls.some((c) => c.severity === "critical" && c.sent)).toBe(true);
    expect(summary.alertsSent).toBeGreaterThan(0);

    // Run row closed with ok status.
    const run = state.runs.find((r) => r.run_id === summary.runId);
    expect(run?.status).toBe("ok");
  });

  it("second occurrence of the same cluster becomes a child, does not create another bundle/alert", async () => {
    const { initWalWriter, emit, drainWalWriter } = await import("../src/critic/wal/writer.js");
    const { runLayerAForRun } = await import("../src/critic/layers/invariants/runner.js");

    await initWalWriter();
    async function emitSameBugRun(runId: string) {
      const ts = "2025-01-01T00:00:00.000Z";
      emit({ eventId: `${runId}-1`, ts, runId, kind: "pipeline_start",
        symbol: "EURUSD", profile: "default", entryTimeframe: "5m", htfTimeframes: [], candleCount: 100 });
      emit({ eventId: `${runId}-2`, ts, runId, kind: "step_start",
        symbol: "EURUSD", stepId: 1, stepName: "s1", phase: "p", isGate: true });
      emit({ eventId: `${runId}-3`, ts, runId, kind: "step_end",
        symbol: "EURUSD", stepId: 1, status: "passed", durationMs: 1 });
      emit({ eventId: `${runId}-4`, ts, runId, kind: "pipeline_end",
        symbol: "EURUSD", finalVerdict: "TRADE", durationMs: 10, stepsCompleted: 1 });
    }
    await emitSameBugRun("e2e-A");
    await emitSameBugRun("e2e-B");
    await drainWalWriter();

    const s1 = await runLayerAForRun("e2e-A");
    const s2 = await runLayerAForRun("e2e-B");

    // 1st occurrence: new parent. 2nd: child.
    expect(s1.newParents).toBeGreaterThan(0);
    expect(s2.newParents).toBe(0);
    expect(s2.childrenAppended).toBeGreaterThan(0);

    // Bundler only ran for new parents.
    const mgBundles = bundleCalls.filter((c) => c.ruleId === "missing_gate_execution");
    expect(mgBundles.length).toBe(1);

    // Webhook sent only on new-parent path.
    const sentCritical = alertCalls.filter((c) => c.severity === "critical" && c.sent);
    expect(sentCritical.length).toBe(1);

    // Parent counter incremented on second occurrence.
    const parent = state.findings.find((f) => f.rule_id === "missing_gate_execution" && f.is_parent);
    expect(parent?.occurrence_count).toBe(2);
  });
});
