/**
 * Code-pinpoint runner test with fake pg + injected loadFiles.
 *
 * Exercises the persistence path of `runCodePinpoint` (startRun → rule.detect
 * → insertFinding → endRun) without touching the filesystem walk. The walk
 * itself is covered by the rule unit tests in `critic.invariants.added.test`.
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

describe("critic/layers/invariants/codePinpointRunner", () => {
  beforeEach(async () => {
    reset();
    tmpRoot = await fsp.mkdtemp(join(tmpdir(), "critic-codepin-"));
    setEnv("CRITIC_WAL_DIR", join(tmpRoot, "wal"));
    setEnv("CRITIC_SNAPSHOT_DIR", join(tmpRoot, "snap"));
    setEnv("CRITIC_EVIDENCE_DIR", join(tmpRoot, "ev"));
    setEnv("CRITIC_INDEX_CACHE_DIR", join(tmpRoot, "cache"));
    setEnv("CRITIC_SOURCE_ROOT", join(tmpRoot, "src"));
    await fsp.mkdir(join(tmpRoot, "src"), { recursive: true });
    const { _resetCriticConfig } = await import("../src/critic/config.js");
    _resetCriticConfig();
    vi.resetModules();
  });

  it("emits a finding when pip-factor heuristic fires (injected loadFiles)", async () => {
    const { runCodePinpoint } = await import(
      "../src/critic/layers/invariants/codePinpointRunner.js"
    );
    const sum = await runCodePinpoint({
      loadFiles: async () => [
        { file: "pricing/badPip.ts", contents: "const slPips = sl * 10000;\n" },
      ],
    });
    expect(sum.filesScanned).toBe(1);
    expect(sum.rulesEvaluated).toBeGreaterThanOrEqual(1);
    expect(sum.findingsEmitted).toBe(1);
    expect(sum.newParents).toBe(1);
    expect(sum.errors).toBe(0);
    expect(state.findings.length).toBe(1);
    expect(state.findings[0].rule_id).toBe("pip_factor_heuristic");
    expect(state.runs[0].status).toBe("ok");
  });

  it("emits no finding when sources are clean", async () => {
    const { runCodePinpoint } = await import(
      "../src/critic/layers/invariants/codePinpointRunner.js"
    );
    const sum = await runCodePinpoint({
      loadFiles: async () => [
        { file: "ok/clean.ts", contents: "export const x = 1;\n" },
      ],
    });
    expect(sum.filesScanned).toBe(1);
    expect(sum.findingsEmitted).toBe(0);
    expect(state.findings.length).toBe(0);
    expect(state.runs[0].status).toBe("ok");
  });

  it("survives a throwing rule and records errors", async () => {
    const { runCodePinpoint } = await import(
      "../src/critic/layers/invariants/codePinpointRunner.js"
    );
    const sum = await runCodePinpoint({
      loadFiles: async () => [{ file: "any.ts", contents: "x" }],
      rules: [{
        id: "boom", name: "Boom", category: "code_pinpoint",
        baseSeverity: "low", escalates: false,
        detect() { throw new Error("nope"); },
      }],
    });
    expect(sum.errors).toBe(1);
    expect(sum.findingsEmitted).toBe(0);
    expect(state.runs[0].status).toBe("partial");
  });

  it("walks the real filesystem (no loadFiles override)", async () => {
    const srcDir = join(tmpRoot, "src", "pricing");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(
      join(srcDir, "bad.ts"),
      "export const slPips = sl * 10000;\n",
      "utf8",
    );
    await fsp.writeFile(
      join(srcDir, "good.ts"),
      "export const x = 1;\n",
      "utf8",
    );
    const { runCodePinpoint } = await import(
      "../src/critic/layers/invariants/codePinpointRunner.js"
    );
    const sum = await runCodePinpoint();
    expect(sum.filesScanned).toBe(2);
    expect(sum.findingsEmitted).toBe(1);
    expect(state.findings[0].rule_id).toBe("pip_factor_heuristic");
  });
});
