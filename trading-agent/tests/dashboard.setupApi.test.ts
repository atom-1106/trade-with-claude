/**
 * Phase 2.5 dashboard pages — endpoint tests for Setup Timeline,
 * Active Watchlist, Setup Reviews, and Improvement Backlog. All five
 * endpoints are driven via `_handleForTest` with in-memory `dataDeps`
 * fakes (no DB pool required).
 */
import { describe, it, expect } from "vitest";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";

import { _handleForTest, type DashboardDataDeps, type MainDashboardOptions } from "../src/dashboard/server.js";
import type {
  ActiveWatchlistRow,
  ClosedSetupReviewRow,
  ImprovementCandidateRow,
  ListClosedSetupReviewsInput,
  ListImprovementCandidatesInput,
  SetupLineageRow,
  UpsertImprovementCandidateStateInput,
} from "../src/db/queries.js";

interface Captured { status: number; body: string; json: unknown }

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
      let json: unknown = null;
      try { json = body ? JSON.parse(body) : null; } catch { /* non-json */ }
      if (!resolved) { resolved = true; resolve({ status: res.statusCode, body, json }); }
      return original();
    };
  });
  return { res, done };
}

async function call(
  method: string,
  path: string,
  deps: Partial<DashboardDataDeps>,
  body?: string,
): Promise<Captured> {
  const opts: MainDashboardOptions = { dataDeps: deps };
  const handler = _handleForTest(opts);
  const { res, done } = captureRes();
  await handler(mockReq(method, path, body), res);
  return done;
}

// ── fixtures ─────────────────────────────────────────────────────────

const lineageFixture: SetupLineageRow[] = [
  { id: 1, version: 1, event_kind: "create", at: "2025-01-01T00:00:00.000Z", run_id: "r1", source: "atlas", payload_json: { entry: 1.10 } },
  { id: 2, version: 2, event_kind: "revalidate", at: "2025-01-01T00:05:00.000Z", run_id: "r2", source: "atlas", payload_json: { ok: true } },
];

const watchlistFixture: ActiveWatchlistRow[] = [
  {
    id: 11, symbol: "EURUSD", ts: "2025-01-01T00:00:00.000Z", status: "armed",
    direction: "long", entry: 1.10, stop: 1.09, target: 1.13, rr: 3,
    last_event_kind: "create", last_event_at: "2025-01-01T00:00:00.000Z",
  },
];

const reviewFixture: ClosedSetupReviewRow[] = [
  {
    setup_id: 21, symbol: "USDJPY", ts: "2025-01-02T00:00:00.000Z", direction: "short",
    outcome: "tp_hit", realized_r: 2.5, hold_minutes: 60, mfe: 3, mae: -0.4,
    generated_at: "2025-01-02T01:00:00.000Z", has_mistakes: false, has_context_gaps: true,
  },
];

const candidatesFixture: ImprovementCandidateRow[] = [
  {
    kind: "context_gap", class: "missing_news", occurrence_count: 5, distinct_setups: 3,
    first_seen: "2025-01-01T00:00:00.000Z", last_seen: "2025-01-03T00:00:00.000Z",
    avg_confidence: 0.8, status: "open", curation_notes: null,
    duplicate_of_kind: null, duplicate_of_class: null, curation_updated_at: null,
  },
];

// ── tests ────────────────────────────────────────────────────────────

describe("dashboard Phase 2.5 endpoints", () => {
  describe("GET /api/setups/timeline", () => {
    it("returns lineage rows for valid setupId", async () => {
      let captured = -1;
      const r = await call("GET", "/api/setups/timeline?setupId=42", {
        getSetupLineage: async (id) => { captured = id; return lineageFixture; },
      });
      expect(r.status).toBe(200);
      expect(captured).toBe(42);
      const j = r.json as { setupId: number; lineage: SetupLineageRow[] };
      expect(j.setupId).toBe(42);
      expect(j.lineage).toHaveLength(2);
      expect(j.lineage[0].event_kind).toBe("create");
    });
    it("rejects missing setupId", async () => {
      const r = await call("GET", "/api/setups/timeline", {});
      expect(r.status).toBe(400);
      expect((r.json as { error: string }).error).toBe("bad_setup_id");
    });
    it("rejects non-numeric setupId", async () => {
      const r = await call("GET", "/api/setups/timeline?setupId=abc", {});
      expect(r.status).toBe(400);
    });
    it("rejects zero/negative setupId", async () => {
      const r = await call("GET", "/api/setups/timeline?setupId=0", {});
      expect(r.status).toBe(400);
      const r2 = await call("GET", "/api/setups/timeline?setupId=-5", {});
      expect(r2.status).toBe(400);
    });
  });

  describe("GET /api/setups/watchlist", () => {
    it("returns watchlist with default limit", async () => {
      let capturedLimit = -1;
      const r = await call("GET", "/api/setups/watchlist", {
        listActiveWatchlist: async (limit) => { capturedLimit = limit ?? -1; return watchlistFixture; },
      });
      expect(r.status).toBe(200);
      expect(capturedLimit).toBe(100);
      const j = r.json as { setups: ActiveWatchlistRow[] };
      expect(j.setups).toHaveLength(1);
      expect(j.setups[0].symbol).toBe("EURUSD");
    });
    it("clamps custom limit", async () => {
      let capturedLimit = -1;
      await call("GET", "/api/setups/watchlist?limit=10", {
        listActiveWatchlist: async (limit) => { capturedLimit = limit ?? -1; return []; },
      });
      expect(capturedLimit).toBe(10);
      await call("GET", "/api/setups/watchlist?limit=99999", {
        listActiveWatchlist: async (limit) => { capturedLimit = limit ?? -1; return []; },
      });
      expect(capturedLimit).toBe(500);
    });
  });

  describe("GET /api/setups/reviews", () => {
    it("returns reviews with no filters", async () => {
      let captured: ListClosedSetupReviewsInput | null = null;
      const r = await call("GET", "/api/setups/reviews", {
        listClosedSetupsWithPostmortems: async (input) => { captured = input; return reviewFixture; },
      });
      expect(r.status).toBe(200);
      expect(captured).toEqual({ outcome: undefined, mistake: undefined, context_gap: undefined, limit: 100 });
      const j = r.json as { setups: ClosedSetupReviewRow[] };
      expect(j.setups[0].outcome).toBe("tp_hit");
    });
    it("forwards outcome / mistake / context_gap filters", async () => {
      let captured: ListClosedSetupReviewsInput | null = null;
      await call("GET", "/api/setups/reviews?outcome=sl_hit&mistake=overtrade&context_gap=missing_news&limit=25", {
        listClosedSetupsWithPostmortems: async (input) => { captured = input; return []; },
      });
      expect(captured).toEqual({
        outcome: "sl_hit",
        mistake: "overtrade",
        context_gap: "missing_news",
        limit: 25,
      });
    });
  });

  describe("GET /api/improvement-candidates", () => {
    it("returns all candidates with no filters", async () => {
      let captured: ListImprovementCandidatesInput | null = null;
      const r = await call("GET", "/api/improvement-candidates", {
        listImprovementCandidates: async (input) => { captured = input; return candidatesFixture; },
      });
      expect(r.status).toBe(200);
      expect(captured).toEqual({ kind: undefined, status: undefined, limit: 100 });
      const j = r.json as { candidates: ImprovementCandidateRow[] };
      expect(j.candidates).toHaveLength(1);
    });
    it("validates kind / status enums and drops invalid values", async () => {
      let captured: ListImprovementCandidatesInput | null = null;
      await call("GET", "/api/improvement-candidates?kind=bogus&status=alsobogus", {
        listImprovementCandidates: async (input) => { captured = input; return []; },
      });
      expect(captured).toEqual({ kind: undefined, status: undefined, limit: 100 });
    });
    it("forwards valid kind / status filters", async () => {
      let captured: ListImprovementCandidatesInput | null = null;
      await call("GET", "/api/improvement-candidates?kind=context_gap&status=open&limit=50", {
        listImprovementCandidates: async (input) => { captured = input; return []; },
      });
      expect(captured).toEqual({ kind: "context_gap", status: "open", limit: 50 });
    });
  });

  describe("POST /api/improvement-candidates/state", () => {
    it("upserts on valid body", async () => {
      const captured: UpsertImprovementCandidateStateInput[] = [];
      const r = await call("POST", "/api/improvement-candidates/state", {
        upsertImprovementCandidateState: async (input) => { captured.push(input); },
      }, JSON.stringify({ kind: "mistake", class: "overtrade", status: "investigating", notes: "looking" }));
      expect(r.status).toBe(200);
      expect((r.json as { ok: boolean }).ok).toBe(true);
      expect(captured[0].kind).toBe("mistake");
      expect(captured[0].class).toBe("overtrade");
      expect(captured[0].status).toBe("investigating");
      expect(captured[0].notes).toBe("looking");
    });
    it("rejects bad kind", async () => {
      const r = await call("POST", "/api/improvement-candidates/state", {
        upsertImprovementCandidateState: async () => { throw new Error("should not call"); },
      }, JSON.stringify({ kind: "bogus", class: "x", status: "open" }));
      expect(r.status).toBe(400);
      expect((r.json as { error: string }).error).toBe("bad_kind");
    });
    it("rejects missing class", async () => {
      const r = await call("POST", "/api/improvement-candidates/state", {
        upsertImprovementCandidateState: async () => { throw new Error("should not call"); },
      }, JSON.stringify({ kind: "mistake", class: "", status: "open" }));
      expect(r.status).toBe(400);
      expect((r.json as { error: string }).error).toBe("missing_class");
    });
    it("rejects bad status", async () => {
      const r = await call("POST", "/api/improvement-candidates/state", {
        upsertImprovementCandidateState: async () => { throw new Error("should not call"); },
      }, JSON.stringify({ kind: "mistake", class: "overtrade", status: "bogus" }));
      expect(r.status).toBe(400);
      expect((r.json as { error: string }).error).toBe("bad_status");
    });
    it("requires duplicate_of_{kind,class} when status=duplicate_of", async () => {
      const r = await call("POST", "/api/improvement-candidates/state", {
        upsertImprovementCandidateState: async () => { throw new Error("should not call"); },
      }, JSON.stringify({ kind: "mistake", class: "overtrade", status: "duplicate_of" }));
      expect(r.status).toBe(400);
      expect((r.json as { error: string }).error).toBe("duplicate_of_requires_kind_and_class");
    });
    it("accepts valid duplicate_of payload", async () => {
      const captured: UpsertImprovementCandidateStateInput[] = [];
      const r = await call("POST", "/api/improvement-candidates/state", {
        upsertImprovementCandidateState: async (input) => { captured.push(input); },
      }, JSON.stringify({
        kind: "mistake", class: "overtrade", status: "duplicate_of",
        duplicate_of_kind: "mistake", duplicate_of_class: "fomo",
      }));
      expect(r.status).toBe(200);
      expect(captured[0].duplicate_of_kind).toBe("mistake");
      expect(captured[0].duplicate_of_class).toBe("fomo");
    });
    it("returns 400 on malformed JSON", async () => {
      const r = await call("POST", "/api/improvement-candidates/state", {
        upsertImprovementCandidateState: async () => { throw new Error("should not call"); },
      }, "not json {");
      expect(r.status).toBe(400);
    });
  });
});
