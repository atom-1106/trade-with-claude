/**
 * Triage HTTP server smoke test.
 *
 * Verifies routing, JSON shapes, and the three lifecycle writes
 * (`wontfix`, `reopen`, `resolve`) against a fake pg backed by an
 * in-memory store that handles the SQL the new `findings.ts` triage
 * helpers emit.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { IssueReport, Severity } from "../src/critic/store/issueReport.js";

interface FindingRow {
  finding_id: number;
  run_id: number;
  cluster_id: string;
  is_parent: boolean;
  parent_finding_id: number | null;
  rule_id: string;
  severity: Severity;
  base_severity: Severity;
  category: string;
  layer: "A" | "B" | "C" | "enricher";
  title: string;
  status: "open" | "wontfix" | "resolved";
  occurrence_count: number;
  related_run_ids: string[];
  body: IssueReport;
  enrichment_status: string | null;
  enrichment_attempts: number;
  enrichment_cost_usd: number;
  evidence_path: string | null;
  wontfix_until: Date | null;
  wontfix_reason: string | null;
  created_at: Date;
  last_seen_at: Date;
}

const state: { findings: FindingRow[] } = { findings: [] };
const SEV_RANK: Record<Severity, number> =
  { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

function reset() { state.findings = []; }

function mkBody(): IssueReport {
  return {
    oneLineDescription: "x", detailed: "d",
    rule: { id: "r", name: "Rule R", category: "drift", baseSeverity: "high", escalates: true },
    layer: "B", severity: "high",
    codePointers: [{ file: "x.ts", symbol_name: "f", line_start: 1, line_end: 1 }],
    relatedRunIds: ["run-1"],
    acceptanceCriteria: [],
  };
}

class FakeClient {
  async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    const s = sql.trim();

    // listChildren — must come BEFORE the listFindings branch because
    // both share the same SELECT prefix.
    if (s.includes("WHERE parent_finding_id = $1")) {
      const pid = Number(params[0]);
      const rows = state.findings.filter((r) => r.parent_finding_id === pid);
      return { rows, rowCount: rows.length };
    }

    // listTriggeredBy — also shares the SELECT prefix; must precede listFindings.
    if (s.includes("body->'triggeredBy'->>'findingId'")) {
      const tid = Number(params[0]);
      const rows = state.findings.filter((r) => {
        const tb = (r.body as { triggeredBy?: { findingId?: number } } | undefined)?.triggeredBy;
        return tb?.findingId === tid;
      });
      return { rows, rowCount: rows.length };
    }

    // listFindings (parametrised; matches by SELECT signature).
    if (s.startsWith("SELECT finding_id, cluster_id, rule_id, severity, category, title,")
        && s.includes("status, occurrence_count, created_at, last_seen_at, layer,")
        && s.includes("parent_finding_id, is_parent, enrichment_status")
        && s.includes("WHERE")) {
      // First param is always the severity rank threshold.
      const minRank = Number(params[0]);
      let filtered = state.findings.filter((r) => SEV_RANK[r.severity] >= minRank);
      // The remaining params depend on filter set; replay them by scanning sql.
      let pi = 1;
      if (s.includes("is_parent = TRUE")) filtered = filtered.filter((r) => r.is_parent);
      if (s.includes(`status = $${pi + 1}`)) {
        const v = String(params[pi]); pi++;
        filtered = filtered.filter((r) => r.status === v);
      }
      if (s.includes(`layer = $${pi + 1}`)) {
        const v = String(params[pi]); pi++;
        filtered = filtered.filter((r) => r.layer === v);
      }
      if (s.includes(`category = $${pi + 1}`)) {
        const v = String(params[pi]); pi++;
        filtered = filtered.filter((r) => r.category === v);
      }
      if (s.includes(`rule_id = $${pi + 1}`)) {
        const v = String(params[pi]); pi++;
        filtered = filtered.filter((r) => r.rule_id === v);
      }
      const limit = Number(params[params.length - 1]);
      filtered = filtered.slice(0, limit);
      return { rows: filtered, rowCount: filtered.length };
    }

    // getFindingById
    if (s.startsWith("SELECT finding_id, cluster_id, rule_id, severity, category, title,")
        && s.includes("base_severity, body, related_run_ids, evidence_path,")) {
      const id = Number(params[0]);
      const row = state.findings.find((r) => r.finding_id === id);
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // listChildren — handled above.

    // getClusterView parent lookup
    if (s.includes("WHERE cluster_id = $1 AND is_parent = TRUE")
        && s.includes("ORDER BY created_at DESC LIMIT 1")) {
      const cid = String(params[0]);
      const row = state.findings.find((r) => r.cluster_id === cid && r.is_parent);
      return row ? { rows: [{ finding_id: String(row.finding_id) }], rowCount: 1 }
                 : { rows: [], rowCount: 0 };
    }

    // getTriageStats — five group-by queries
    if (s.includes("SELECT severity, COUNT(*)::text AS n")) {
      const m = new Map<Severity, number>();
      for (const r of state.findings) if (r.is_parent) m.set(r.severity, (m.get(r.severity) ?? 0) + 1);
      return { rows: Array.from(m, ([severity, n]) => ({ severity, n: String(n) })), rowCount: m.size };
    }
    if (s.includes("SELECT status, COUNT(*)::text AS n")) {
      const m = new Map<string, number>();
      for (const r of state.findings) if (r.is_parent) m.set(r.status, (m.get(r.status) ?? 0) + 1);
      return { rows: Array.from(m, ([status, n]) => ({ status, n: String(n) })), rowCount: m.size };
    }
    if (s.includes("SELECT layer, COUNT(*)::text AS n")) {
      const m = new Map<string, number>();
      for (const r of state.findings) if (r.is_parent) m.set(r.layer, (m.get(r.layer) ?? 0) + 1);
      return { rows: Array.from(m, ([layer, n]) => ({ layer, n: String(n) })), rowCount: m.size };
    }
    if (s.includes("SELECT category, COUNT(*)::text AS n")) {
      const m = new Map<string, number>();
      for (const r of state.findings) if (r.is_parent) m.set(r.category, (m.get(r.category) ?? 0) + 1);
      return { rows: Array.from(m, ([category, n]) => ({ category, n: String(n) })), rowCount: m.size };
    }
    if (s.includes("FILTER (WHERE is_parent)")) {
      const parents = state.findings.filter((r) => r.is_parent).length;
      return { rows: [{ parents: String(parents), total: String(state.findings.length) }], rowCount: 1 };
    }

    // markWontfix
    if (s.startsWith("UPDATE monitor_findings") && s.includes("status = 'wontfix'")) {
      const id = Number(params[0]);
      const row = state.findings.find((r) => r.finding_id === id);
      if (row) {
        row.status = "wontfix";
        row.wontfix_until = params[1] as Date;
        row.wontfix_reason = (params[2] as string | null) ?? null;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    // reopenFinding
    if (s.startsWith("UPDATE monitor_findings") && s.includes("status = 'open'")) {
      const id = Number(params[0]);
      const row = state.findings.find((r) => r.finding_id === id);
      if (row) { row.status = "open"; row.wontfix_until = null; row.wontfix_reason = null; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    // resolveFinding
    if (s.startsWith("UPDATE monitor_findings") && s.includes("status = 'resolved'")) {
      const id = Number(params[0]);
      const row = state.findings.find((r) => r.finding_id === id);
      if (row) row.status = "resolved";
      return { rows: [], rowCount: row ? 1 : 0 };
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

let port = 0;

async function GET(path: string): Promise<{ status: number; json: unknown }> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`);
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}
async function POST(path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}

describe("critic/triage/server", () => {
  beforeEach(async () => {
    reset();
    vi.resetModules();
    const { _resetCriticConfig } = await import("../src/critic/config.js");
    _resetCriticConfig();
    // Seed two parents + one child.
    state.findings.push({
      finding_id: 1, run_id: 1, cluster_id: "c-1", is_parent: true, parent_finding_id: null,
      rule_id: "drift/win_rate/ewma", severity: "high", base_severity: "high",
      category: "drift", layer: "B", title: "Win rate dropped",
      status: "open", occurrence_count: 3, related_run_ids: ["run-1"],
      body: mkBody(), enrichment_status: "enriched", enrichment_attempts: 1, enrichment_cost_usd: 0.01,
      evidence_path: null, wontfix_until: null, wontfix_reason: null,
      created_at: new Date("2026-04-20T00:00:00Z"), last_seen_at: new Date("2026-04-22T12:00:00Z"),
    });
    state.findings.push({
      finding_id: 2, run_id: 2, cluster_id: "c-2", is_parent: true, parent_finding_id: null,
      rule_id: "score_threshold_sweep", severity: "medium", base_severity: "medium",
      category: "counterfactual", layer: "C", title: "Sweep uplift",
      status: "open", occurrence_count: 1, related_run_ids: [],
      body: mkBody(), enrichment_status: null, enrichment_attempts: 0, enrichment_cost_usd: 0,
      evidence_path: null, wontfix_until: null, wontfix_reason: null,
      created_at: new Date("2026-04-21T00:00:00Z"), last_seen_at: new Date("2026-04-21T01:00:00Z"),
    });
    state.findings.push({
      finding_id: 3, run_id: 1, cluster_id: "c-1", is_parent: false, parent_finding_id: 1,
      rule_id: "drift/win_rate/ewma", severity: "high", base_severity: "high",
      category: "drift", layer: "B", title: "Win rate dropped",
      status: "open", occurrence_count: 1, related_run_ids: ["run-1b"],
      body: mkBody(), enrichment_status: null, enrichment_attempts: 0, enrichment_cost_usd: 0,
      evidence_path: null, wontfix_until: null, wontfix_reason: null,
      created_at: new Date("2026-04-22T00:00:00Z"), last_seen_at: new Date("2026-04-22T00:00:00Z"),
    });

    const { startTriageServer } = await import("../src/critic/triage/server.js");
    port = await startTriageServer({ port: 0 }); // ephemeral
  });

  afterEach(async () => {
    const { stopTriageServer } = await import("../src/critic/triage/server.js");
    await stopTriageServer();
  });

  it("GET / returns the dashboard HTML", async () => {
    const r = await fetch(`http://127.0.0.1:${port}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    const html = await r.text();
    expect(html).toContain("Critic Triage");
  });

  it("GET / serves browser-parseable JS (no leftover backslash-escaped backticks)", async () => {
    const r = await fetch(`http://127.0.0.1:${port}/`);
    const html = await r.text();
    // Earlier String.raw approach left literal "\`" and "\${" inside the
    // <script> body, which browsers cannot parse. Guard against regression.
    expect(html).not.toMatch(/\\`/);
    expect(html).not.toMatch(/\\\$\{/);
    // And the script body must reach the browser intact.
    expect(html).toContain("EventSource(\"/api/events\")");
    expect(html).toContain("function refreshAll()");
  });

  it("GET /api/health is ok", async () => {
    const r = await GET("/api/health");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true });
  });

  it("GET /api/stats returns severity + status + layer breakdown", async () => {
    const r = await GET("/api/stats");
    expect(r.status).toBe(200);
    const s = r.json as { totalParents: number; bySeverity: Record<string, number>; byLayer: Record<string, number> };
    expect(s.totalParents).toBe(2);
    expect(s.bySeverity.high).toBe(1);
    expect(s.bySeverity.medium).toBe(1);
    expect(s.byLayer.B).toBe(1);
    expect(s.byLayer.C).toBe(1);
  });

  it("GET /api/findings lists parents only with default filters", async () => {
    const r = await GET("/api/findings");
    expect(r.status).toBe(200);
    const rows = r.json as Array<{ finding_id: number; severity: string }>;
    expect(rows.length).toBe(2);
    expect(rows[0].severity).toBe("high"); // sorted by severity desc
  });

  it("GET /api/findings honors layer + minSeverity filters", async () => {
    const r = await GET("/api/findings?layer=C&minSeverity=medium");
    const rows = r.json as Array<{ finding_id: number }>;
    expect(rows.length).toBe(1);
    expect(rows[0].finding_id).toBe(2);
    const r2 = await GET("/api/findings?minSeverity=critical");
    expect((r2.json as unknown[]).length).toBe(0);
  });

  it("GET /api/findings/:id returns the full row, 404 on miss", async () => {
    const ok = await GET("/api/findings/1");
    expect(ok.status).toBe(200);
    const f = ok.json as { finding_id: number; body: IssueReport };
    expect(f.finding_id).toBe(1);
    expect(f.body.rule.name).toBe("Rule R");
    const miss = await GET("/api/findings/999");
    expect(miss.status).toBe(404);
  });

  it("GET /api/findings/:id/children returns the child", async () => {
    const r = await GET("/api/findings/1/children");
    expect(r.status).toBe(200);
    const rows = r.json as Array<{ finding_id: number }>;
    expect(rows.length).toBe(1);
    expect(rows[0].finding_id).toBe(3);
  });

  it("GET /api/findings/:id/triggers lists Layer-C findings triggered by it", async () => {
    // Inject a triggered Layer-C finding pointing at finding #1.
    state.findings.push({
      finding_id: 4, run_id: 3, cluster_id: "c-3", is_parent: true, parent_finding_id: null,
      rule_id: "score_threshold_sweep_triggered", severity: "high", base_severity: "high",
      category: "counterfactual", layer: "C", title: "Drift→sweep uplift",
      status: "open", occurrence_count: 1, related_run_ids: [],
      body: { ...mkBody(), triggeredBy: {
        findingId: 1, layer: "B", ruleId: "drift/win_rate/ewma",
        metric: "win_rate", bucket: { symbol: "EURUSD" },
      } } as IssueReport,
      enrichment_status: null, enrichment_attempts: 0, enrichment_cost_usd: 0,
      evidence_path: null, wontfix_until: null, wontfix_reason: null,
      created_at: new Date("2026-04-22T15:00:00Z"),
      last_seen_at: new Date("2026-04-22T15:00:00Z"),
    });
    const ok = await GET("/api/findings/1/triggers");
    expect(ok.status).toBe(200);
    const rows = ok.json as Array<{ finding_id: number }>;
    expect(rows.length).toBe(1);
    expect(rows[0].finding_id).toBe(4);
    const none = await GET("/api/findings/2/triggers");
    expect((none.json as unknown[]).length).toBe(0);
  });

  it("GET /api/events SSE stream emits an initial tick frame", async () => {
    const ctrl = new AbortController();
    const r = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: ctrl.signal });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const reader = r.body!.getReader();
    let buf = "";
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !buf.includes("event: tick")) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
    }
    ctrl.abort();
    expect(buf).toContain("event: tick");
    expect(buf).toContain("\"totalAll\"");
  });

  it("GET /api/clusters/:cid returns parent + children", async () => {
    const r = await GET("/api/clusters/c-1");
    expect(r.status).toBe(200);
    const v = r.json as { parent: { finding_id: number }; children: Array<unknown> };
    expect(v.parent.finding_id).toBe(1);
    expect(v.children.length).toBe(1);
  });

  it("POST wontfix → reopen → resolve flow", async () => {
    const w = await POST("/api/findings/1/wontfix",
      { until: "2026-12-01T00:00:00Z", reason: "noisy" });
    expect(w.status).toBe(200);
    expect(state.findings[0].status).toBe("wontfix");
    expect(state.findings[0].wontfix_reason).toBe("noisy");

    const ro = await POST("/api/findings/1/reopen");
    expect(ro.status).toBe(200);
    expect(state.findings[0].status).toBe("open");
    expect(state.findings[0].wontfix_reason).toBeNull();

    const re = await POST("/api/findings/1/resolve");
    expect(re.status).toBe(200);
    expect(state.findings[0].status).toBe("resolved");
  });

  it("POST wontfix rejects invalid `until` timestamp", async () => {
    const w = await POST("/api/findings/1/wontfix", { until: "not a date" });
    expect(w.status).toBe(400);
  });

  it("unknown route returns 404 JSON", async () => {
    const r = await GET("/nope");
    expect(r.status).toBe(404);
    expect((r.json as { error: string }).error).toBe("not found");
  });
});
