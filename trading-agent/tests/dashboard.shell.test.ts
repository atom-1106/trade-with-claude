/**
 * Main dashboard shell server tests. Drives `_handleForTest` directly with
 * a synthetic config; HTML rendering is fully self-contained (no live
 * subsystems required).
 *
 * Includes regression invariants for the three escape/structure pitfalls
 * that bit the operator dashboard:
 *   1. served browser script must contain no backtick or `${` markers
 *   2. shell HTML must reuse the critic theme tokens (--accent / .sevbar)
 *   3. shell HTML must wire the iframe panels via data-* attributes so the
 *      client script can populate `src` lazily
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { readFileSync, mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { _handleForTest, type MainDashboardOptions } from "../src/dashboard/server.js";
import { buildMainDashboardHtml } from "../src/dashboard/shell.js";

interface Captured { status: number; body: string; headers: Record<string, string> }

function mockReq(method: string, path: string, body?: string): IncomingMessage {
  const sock = new Socket();
  const req = new IncomingMessage(sock);
  req.method = method;
  req.url = path;
  req.headers = {};
  process.nextTick(() => {
    if (body !== undefined) req.emit("data", Buffer.from(body, "utf8"));
    req.emit("end");
  });
  return req;
}

function captureRes(): { res: ServerResponse; done: Promise<Captured> } {
  const sock = new Socket();
  const req = new IncomingMessage(sock);
  const res = new ServerResponse(req);
  let body = "";
  let resolved = false;
  const done = new Promise<Captured>((resolve) => {
    const original = res.end.bind(res);
    (res as unknown as { end: (chunk?: unknown) => unknown }).end = (chunk?: unknown) => {
      if (typeof chunk === "string") body += chunk;
      else if (chunk instanceof Buffer) body += chunk.toString("utf8");
      const headers: Record<string, string> = {};
      const raw = (res as unknown as { getHeaders(): Record<string, string | string[]> }).getHeaders();
      for (const [k, v] of Object.entries(raw)) headers[k] = Array.isArray(v) ? v.join(",") : String(v);
      if (!resolved) { resolved = true; resolve({ status: res.statusCode, body, headers }); }
      return original();
    };
  });
  return { res, done };
}

async function call(method: string, path: string, opts: MainDashboardOptions = {}, body?: string): Promise<Captured> {
  const handler = _handleForTest(opts);
  const { res, done } = captureRes();
  await handler(mockReq(method, path, body), res);
  return done;
}

describe("main dashboard shell server", () => {
  describe("static dashboard", () => {
    it("serves HTML at /", async () => {
      const r = await call("GET", "/");
      expect(r.status).toBe(200);
      expect(r.headers["content-type"]).toContain("text/html");
      expect(r.body).toContain("<!doctype html>");
      expect(r.body).toContain("Trading Agent");
      expect(r.body.toLowerCase()).toContain("command center");
    });

    it("serves HTML at /index.html", async () => {
      const r = await call("GET", "/index.html");
      expect(r.status).toBe(200);
      expect(r.body).toContain("<!doctype html>");
    });

    it("includes nav items for both subsystems and the overview", async () => {
      const r = await call("GET", "/");
      expect(r.body).toContain('data-view="overview"');
      expect(r.body).toContain('data-view="operator"');
      expect(r.body).toContain('data-view="critic"');
    });

    it("bakes the resolved subsystem URLs into the body data-* attrs", async () => {
      const r = await call("GET", "/", {
        criticUrl: "http://localhost:7771",
        operatorUrl: "http://localhost:7772",
      });
      expect(r.body).toContain('data-critic-url="http://localhost:7771/"');
      expect(r.body).toContain('data-operator-url="http://localhost:7772/"');
    });

    it("includes the iframe stubs without src so the client can lazy-load", async () => {
      const r = await call("GET", "/");
      // The iframes should ship without a baked src — the client script
      // attaches it on first navigation to avoid double-loading.
      expect(r.body).toMatch(/<iframe[^>]*data-view="operator"[^>]*>/);
      expect(r.body).toMatch(/<iframe[^>]*data-view="critic"[^>]*>/);
      expect(r.body).not.toMatch(/<iframe[^>]*src="http/);
    });
  });

  describe("config endpoint", () => {
    it("returns the resolved subsystem URLs", async () => {
      const r = await call("GET", "/api/config", {
        criticUrl: "http://example.com:1111",
        operatorUrl: "http://example.com:2222",
      });
      expect(r.status).toBe(200);
      const j = JSON.parse(r.body);
      expect(j.criticUrl).toBe("http://example.com:1111");
      expect(j.operatorUrl).toBe("http://example.com:2222");
    });

    it("falls back to default ports when not configured", async () => {
      const r = await call("GET", "/api/config");
      expect(r.status).toBe(200);
      const j = JSON.parse(r.body);
      expect(j.criticUrl).toMatch(/:9101$/);
      expect(j.operatorUrl).toMatch(/:9102$/);
    });
  });

  describe("404 + cors", () => {
    it("returns JSON 404 for unknown paths", async () => {
      const r = await call("GET", "/nope");
      expect(r.status).toBe(404);
      expect(JSON.parse(r.body)).toEqual({ error: "not_found" });
    });

    it("sets CORS headers on every response", async () => {
      const r = await call("GET", "/api/config");
      expect(r.headers["access-control-allow-origin"]).toBe("*");
    });

    it("handles preflight OPTIONS", async () => {
      const r = await call("OPTIONS", "/api/config");
      expect(r.status).toBe(204);
      expect(r.headers["access-control-allow-origin"]).toBe("*");
    });
  });

  describe("regression invariants — escape & theme reuse", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const clientJs = readFileSync(
      join(here, "..", "src", "dashboard", "shell.client.js"),
      "utf8",
    );

    it("served browser script contains no backtick literals", () => {
      // Catches accidental template-literal usage which mangles the inline
      // <script> tag when the HTML is produced via plain string concat.
      expect(clientJs.includes("`")).toBe(false);
    });

    it("served browser script contains no '${' template markers", () => {
      expect(clientJs.includes("${")).toBe(false);
    });

    it("HTML head reuses the critic theme tokens", async () => {
      const r = await call("GET", "/");
      // --accent + --line are core tokens defined in the critic dashboard's
      // <style> block; if the import path drifts they vanish from the head.
      expect(r.body).toContain("--accent");
      expect(r.body).toContain("--line");
    });

    it("HTML wires the iframe panels via data-view attributes", async () => {
      const r = await call("GET", "/");
      expect(r.body).toMatch(/<iframe\s+data-view="operator"/);
      expect(r.body).toMatch(/<iframe\s+data-view="critic"/);
    });

    it("buildMainDashboardHtml normalises trailing slash on subsystem URLs", () => {
      const html = buildMainDashboardHtml({
        criticUrl: "http://h:1",
        operatorUrl: "http://h:2/",
      });
      expect(html).toContain('data-critic-url="http://h:1/"');
      expect(html).toContain('data-operator-url="http://h:2/"');
    });
  });

  describe("config tab UI", () => {
    it("renders a 4th nav item + view panel for the Config tab", async () => {
      const r = await call("GET", "/");
      expect(r.body).toContain('data-view="config"');
      expect(r.body).toMatch(/<a[^>]*href="#config"[^>]*data-view="config"/);
      expect(r.body).toContain('id="cfg-groups"');
      expect(r.body).toContain('id="cfg-meta"');
      // legend tokens (env / overlay / default / unset)
      expect(r.body).toContain(">env<");
      expect(r.body).toContain(">overlay<");
      expect(r.body).toContain(">default<");
      expect(r.body).toContain(">unset<");
    });

    it("ships Config-tab CSS rules using the shared theme tokens", async () => {
      const r = await call("GET", "/");
      expect(r.body).toContain(".cfgwrap");
      expect(r.body).toContain(".cfggroup");
      expect(r.body).toContain(".cfgrow");
      expect(r.body).toContain(".ofbadge");
    });
  });

  describe("/api/config/all + /api/config/update", () => {
    let tmpRoot: string;
    let overlayPath: string;
    beforeEach(() => {
      tmpRoot = mkdtempSync(join(tmpdir(), "cfgapi-"));
      overlayPath = join(tmpRoot, ".config-overlay.json");
    });
    afterEach(() => {
      if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
    });

    it("GET /api/config/all returns the full grouped snapshot", async () => {
      const r = await call("GET", "/api/config/all", {
        configStore: { env: { PROFILE: "swing_1h" }, overlayPath },
      });
      expect(r.status).toBe(200);
      const j = JSON.parse(r.body);
      expect(Array.isArray(j.groups)).toBe(true);
      expect(j.groups.length).toBeGreaterThan(5);
      const profile = j.groups.flatMap((g: { fields: { key: string; value: string; origin: string }[] }) => g.fields)
        .find((f: { key: string }) => f.key === "PROFILE");
      expect(profile.value).toBe("swing_1h");
      expect(profile.origin).toBe("env");
    });

    it("GET /api/config/all masks secret values", async () => {
      const r = await call("GET", "/api/config/all", {
        configStore: { env: { TWELVEDATA_API_KEY: "td-live-SECRETKEY9999" }, overlayPath },
      });
      const j = JSON.parse(r.body);
      const td = j.groups.flatMap((g: { fields: { key: string; value: string }[] }) => g.fields)
        .find((f: { key: string }) => f.key === "TWELVEDATA_API_KEY");
      expect(td.value).not.toContain("SECRETKEY");
      expect(td.value).toMatch(/9999$/);
    });

    it("POST /api/config/update writes the overlay file", async () => {
      const r = await call(
        "POST", "/api/config/update",
        { configStore: { env: {}, overlayPath } },
        JSON.stringify({ key: "MAX_CONCURRENCY", value: "7" }),
      );
      expect(r.status).toBe(200);
      const j = JSON.parse(r.body);
      expect(j.ok).toBe(true);
      expect(j.origin).toBe("overlay");
      expect(j.restartRequired).toBe(true);
      const persisted = JSON.parse(readFileSync(overlayPath, "utf8"));
      expect(persisted.MAX_CONCURRENCY).toBe("7");
    });

    it("POST /api/config/update rejects readonly fields with 400", async () => {
      const r = await call(
        "POST", "/api/config/update",
        { configStore: { env: {}, overlayPath } },
        JSON.stringify({ key: "TWELVEDATA_BASE_URL", value: "http://x" }),
      );
      expect(r.status).toBe(400);
      expect(JSON.parse(r.body).error).toBe("readonly_field");
    });

    it("POST /api/config/update rejects unknown keys with 400", async () => {
      const r = await call(
        "POST", "/api/config/update",
        { configStore: { env: {}, overlayPath } },
        JSON.stringify({ key: "NOT_REAL", value: "x" }),
      );
      expect(r.status).toBe(400);
      expect(JSON.parse(r.body).error).toBe("unknown_key");
    });

    it("POST /api/config/update returns 400 on missing key", async () => {
      const r = await call(
        "POST", "/api/config/update",
        { configStore: { env: {}, overlayPath } },
        JSON.stringify({ value: "x" }),
      );
      expect(r.status).toBe(400);
      expect(JSON.parse(r.body).error).toBe("missing_key");
    });
  });

  describe("/api/processes (supervisor endpoints)", () => {
    function fakeSupervisor() {
      const calls: string[] = [];
      const snap = (name: "worker" | "critic", overrides: Record<string, unknown> = {}) => ({
        name, label: name === "worker" ? "Trading Worker" : "Critic",
        status: "stopped", pid: null, startedAt: null, stoppedAt: null,
        uptimeMs: null, lastExitCode: null, lastSignal: null,
        restartCount: 0, servesPort: name === "worker" ? 9102 : 9101,
        logTail: [], ...overrides,
      });
      return {
        calls,
        list: () => [snap("worker"), snap("critic")],
        snapshot: (n: "worker" | "critic") => snap(n),
        logs: (n: "worker" | "critic", tail: number) => ["[supervisor] ok " + n + " " + tail],
        start: (n: "worker" | "critic") => { calls.push("start:" + n); return snap(n, { status: "starting", pid: 42 }); },
        stop: async (n: "worker" | "critic") => { calls.push("stop:" + n); return snap(n, { status: "stopped" }); },
        restart: async (n: "worker" | "critic") => { calls.push("restart:" + n); return snap(n, { status: "starting", pid: 43 }); },
        stopAll: async () => undefined,
      };
    }

    it("returns 503 supervisor_disabled when no supervisor is wired", async () => {
      const r = await call("GET", "/api/processes");
      expect(r.status).toBe(503);
      expect(JSON.parse(r.body).error).toBe("supervisor_disabled");
    });

    it("GET /api/processes lists snapshots", async () => {
      const sup = fakeSupervisor();
      const r = await call("GET", "/api/processes", { supervisor: sup as never });
      expect(r.status).toBe(200);
      const j = JSON.parse(r.body);
      expect(j.processes.map((p: { name: string }) => p.name)).toEqual(["worker", "critic"]);
    });

    it("GET /api/processes/:name returns one snapshot", async () => {
      const sup = fakeSupervisor();
      const r = await call("GET", "/api/processes/worker", { supervisor: sup as never });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body).name).toBe("worker");
    });

    it("GET /api/processes/:name returns 404 on unknown name", async () => {
      const sup = fakeSupervisor();
      const r = await call("GET", "/api/processes/nope", { supervisor: sup as never });
      expect(r.status).toBe(404);
    });

    it("GET /api/processes/:name/logs returns tail", async () => {
      const sup = fakeSupervisor();
      const r = await call("GET", "/api/processes/worker/logs?tail=5", { supervisor: sup as never });
      expect(r.status).toBe(200);
      const j = JSON.parse(r.body);
      expect(j.name).toBe("worker");
      expect(j.logs[0]).toBe("[supervisor] ok worker 5");
    });

    it("POST /api/processes/:name/start invokes supervisor.start", async () => {
      const sup = fakeSupervisor();
      const r = await call("POST", "/api/processes/worker/start", { supervisor: sup as never });
      expect(r.status).toBe(200);
      expect(sup.calls).toEqual(["start:worker"]);
      expect(JSON.parse(r.body).status).toBe("starting");
    });

    it("POST /api/processes/:name/stop invokes supervisor.stop", async () => {
      const sup = fakeSupervisor();
      const r = await call("POST", "/api/processes/critic/stop", { supervisor: sup as never });
      expect(r.status).toBe(200);
      expect(sup.calls).toEqual(["stop:critic"]);
    });

    it("POST /api/processes/:name/restart invokes supervisor.restart", async () => {
      const sup = fakeSupervisor();
      const r = await call("POST", "/api/processes/worker/restart", { supervisor: sup as never });
      expect(r.status).toBe(200);
      expect(sup.calls).toEqual(["restart:worker"]);
      expect(JSON.parse(r.body).pid).toBe(43);
    });

    it("POST /api/processes/:name/<bogus> returns 404", async () => {
      const sup = fakeSupervisor();
      const r = await call("POST", "/api/processes/worker/blowup", { supervisor: sup as never });
      expect(r.status).toBe(404);
    });
  });

  describe("processes UI markup (overview tab)", () => {
    it("served HTML embeds the Processes card on Overview", async () => {
      const r = await call("GET", "/");
      expect(r.body).toContain('id="proc-card"');
      expect(r.body).toContain('id="proc-grid"');
      expect(r.body).toContain('data-proc-pst="worker"');
      expect(r.body).toContain('data-proc-pst="critic"');
    });

    it("inlined client script wires processes (and stays template-literal-free)", async () => {
      const r = await call("GET", "/");
      expect(r.status).toBe(200);
      // Extract the inline <script>...</script> block (the shell inlines it).
      const m = r.body.match(/<script>([\s\S]*?)<\/script>/);
      expect(m, "expected inline <script> in shell html").not.toBeNull();
      const js = (m as RegExpMatchArray)[1];
      expect(js).not.toContain("`");
      expect(js).not.toContain("${");
      expect(js).toContain("function refreshProcesses");
      expect(js).toContain("/api/processes");
    });
  });
});
