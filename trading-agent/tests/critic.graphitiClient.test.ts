/**
 * Atlas v2 Phase 2.5c — graphitiClient unit tests.
 *
 * The client must NEVER throw. Every error path returns the same
 * unavailable shape so callers (the critic) can degrade with one branch.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _resetConfig } from "../src/config/env.js";
import {
  _setGraphitiFetch,
  searchGraphiti,
  getGraphitiHealth,
} from "../src/critic/clients/graphitiClient.js";

beforeEach(() => {
  process.env.TWELVEDATA_API_KEY = "demo";
  process.env.GRAPHITI_PROJECTOR_URL = "http://test-projector:8765";
  process.env.GRAPHITI_QUERY_TIMEOUT_MS = "200";
  // 2026-05-15: searchGraphiti short-circuits to an empty-but-available
  // response when GRAPHITI_ENABLED=false. These tests exercise the fetch
  // path explicitly, so force the flag on for the suite.
  process.env.GRAPHITI_ENABLED = "true";
  _resetConfig();
});

afterEach(() => {
  _setGraphitiFetch(null);
  delete process.env.GRAPHITI_PROJECTOR_URL;
  delete process.env.GRAPHITI_QUERY_TIMEOUT_MS;
  delete process.env.GRAPHITI_ENABLED;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("searchGraphiti", () => {
  it("posts to /search with normalised body and returns results", async () => {
    let calledUrl = "";
    let calledInit: RequestInit | undefined;
    _setGraphitiFetch(async (url, init) => {
      calledUrl = url;
      calledInit = init;
      return jsonResponse({
        results: [{ fact: "premature_entry x2", score: 0.7 }],
        pattern_lookup_unavailable: false,
      });
    });
    const r = await searchGraphiti({ query: "premature_entry", filters: { regime: "choppy" }, limit: 5 });
    expect(calledUrl).toBe("http://test-projector:8765/search");
    expect(calledInit?.method).toBe("POST");
    expect(JSON.parse(calledInit?.body as string)).toEqual({
      query: "premature_entry",
      filters: { regime: "choppy" },
      limit: 5,
    });
    expect(r.pattern_lookup_unavailable).toBe(false);
    expect(r.results).toHaveLength(1);
    expect(r.results[0].fact).toBe("premature_entry x2");
  });

  it("clamps limit to [1, 50]", async () => {
    const seenLimits: number[] = [];
    _setGraphitiFetch(async (_u, init) => {
      seenLimits.push(JSON.parse(init?.body as string).limit);
      return jsonResponse({ results: [], pattern_lookup_unavailable: false });
    });
    await searchGraphiti({ query: "x", limit: 999 });
    await searchGraphiti({ query: "x", limit: 0 });
    await searchGraphiti({ query: "x" }); // default 10
    expect(seenLimits).toEqual([50, 1, 10]);
  });

  it("defaults filters to empty object", async () => {
    let bodyParsed: { filters?: unknown } | null = null;
    _setGraphitiFetch(async (_u, init) => {
      bodyParsed = JSON.parse(init?.body as string);
      return jsonResponse({ results: [], pattern_lookup_unavailable: false });
    });
    await searchGraphiti({ query: "x" });
    expect(bodyParsed!.filters).toEqual({});
  });

  it("returns unavailable when fetch throws", async () => {
    _setGraphitiFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    const r = await searchGraphiti({ query: "x" });
    expect(r).toEqual({ results: [], pattern_lookup_unavailable: true });
  });

  it("returns unavailable on non-2xx response", async () => {
    _setGraphitiFetch(async () => new Response("oops", { status: 503 }));
    const r = await searchGraphiti({ query: "x" });
    expect(r.pattern_lookup_unavailable).toBe(true);
    expect(r.results).toEqual([]);
  });

  it("returns unavailable on invalid JSON body", async () => {
    _setGraphitiFetch(async () => new Response("not json", {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const r = await searchGraphiti({ query: "x" });
    expect(r.pattern_lookup_unavailable).toBe(true);
  });

  it("returns unavailable when response shape is wrong (no results array)", async () => {
    _setGraphitiFetch(async () => jsonResponse({ pattern_lookup_unavailable: false }));
    const r = await searchGraphiti({ query: "x" });
    expect(r.pattern_lookup_unavailable).toBe(true);
  });

  it("aborts the request after the configured timeout", async () => {
    let aborted = false;
    _setGraphitiFetch((_u, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("aborted", "AbortError"));
      });
      // Never resolves on its own — only the timeout firing closes this.
    }));
    const r = await searchGraphiti({ query: "x" });
    expect(aborted).toBe(true);
    expect(r.pattern_lookup_unavailable).toBe(true);
  });

  it("strips trailing slashes from the projector URL", async () => {
    process.env.GRAPHITI_PROJECTOR_URL = "http://test-projector:8765///";
    _resetConfig();
    let calledUrl = "";
    _setGraphitiFetch(async (url) => {
      calledUrl = url;
      return jsonResponse({ results: [], pattern_lookup_unavailable: false });
    });
    await searchGraphiti({ query: "x" });
    expect(calledUrl).toBe("http://test-projector:8765/search");
  });
});

describe("getGraphitiHealth", () => {
  it("returns the parsed health on 200", async () => {
    _setGraphitiFetch(async () => jsonResponse({ ok: true, graphiti_configured: true }));
    expect(await getGraphitiHealth()).toEqual({ ok: true, graphiti_configured: true });
  });

  it("returns ok=false on fetch error", async () => {
    _setGraphitiFetch(async () => { throw new Error("boom"); });
    expect(await getGraphitiHealth()).toEqual({ ok: false, graphiti_configured: false });
  });

  it("returns ok=false on non-2xx", async () => {
    _setGraphitiFetch(async () => new Response("err", { status: 500 }));
    expect(await getGraphitiHealth()).toEqual({ ok: false, graphiti_configured: false });
  });
});
