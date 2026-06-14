import { describe, expect, it, vi } from "vitest";

import { Mt5Client } from "../src/broker/mt5/client.js";

// ---------- helpers --------------------------------------------------------

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(handlers: Array<(url: string, init?: RequestInit) => Response | Promise<Response>>) {
  let i = 0;
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const handler = handlers[i++] ?? handlers[handlers.length - 1];
    return handler(typeof url === "string" ? url : url.toString(), init);
  });
}

function makeClient(fetchImpl: typeof fetch) {
  return new Mt5Client({
    baseUrl: "http://broker.test",
    timeoutMs: 1000,
    fetchImpl,
    log: () => {},
  });
}

// ---------- happy-path tests ----------------------------------------------

describe("Mt5Client", () => {
  it("getHealth returns parsed envelope data", async () => {
    const fetchImpl = mockFetch([
      () => jsonResponse({
        ok: true,
        data: {
          ok: true,
          mt5_connected: true,
          account: { login: 1, server: "Demo", currency: "USD", balance: 10000, equity: 10000, margin: 0, margin_free: 10000, leverage: 100 },
          terminal_version: "5.0.45",
        },
      }),
    ]);
    const client = makeClient(fetchImpl);
    const r = await client.getHealth();
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.mt5Connected).toBe(true);
      expect(r.data.account?.currency).toBe("USD");
    }
  });

  it("placeOrder converts camelCase → snake_case in body", async () => {
    let captured: { url: string; body: any } | null = null;
    const fetchImpl = mockFetch([
      (url, init) => {
        captured = { url, body: JSON.parse(String(init?.body)) };
        return jsonResponse({ ok: true, data: { retcode: 10009, deal: 0, order: 555, position: 0, volume: 0.1, price: 1.1, comment: "Done" } });
      },
    ]);
    const client = makeClient(fetchImpl);
    const r = await client.placeOrder({
      symbol: "EURUSD",
      side: "buy_limit",
      lots: 0.1,
      entryPrice: 1.09,
      stopLoss: 1.085,
      takeProfit: 1.10,
      magic: 420692,
      clientOrderId: "abc",
    });
    expect(r.ok).toBe(true);
    expect(captured!.url).toBe("http://broker.test/order/place");
    expect(captured!.body).toEqual({
      symbol: "EURUSD",
      side: "buy_limit",
      lots: 0.1,
      entry_price: 1.09,
      stop_loss: 1.085,
      take_profit: 1.10,
      magic: 420692,
      client_order_id: "abc",
    });
  });

  it("strips undefined fields from body", async () => {
    let captured: any = null;
    const fetchImpl = mockFetch([
      (_, init) => {
        captured = JSON.parse(String(init?.body));
        return jsonResponse({ ok: true, data: { retcode: 10009, deal: 0, order: 1, position: 0, volume: 0, price: 0, comment: "" } });
      },
    ]);
    const client = makeClient(fetchImpl);
    await client.modifyOrder({ ticket: 42, stopLoss: 1.10 });
    expect(captured).toEqual({ ticket: 42, stop_loss: 1.10 });
    expect("entry_price" in captured).toBe(false);
    expect("take_profit" in captured).toBe(false);
  });

  it("getOrder maps snake_case response → camelCase", async () => {
    const fetchImpl = mockFetch([
      () => jsonResponse({
        ok: true,
        data: {
          ticket: 100, symbol: "EURUSD", side: "buy_limit", state: "pending",
          lots: 0.1, entry_price: 1.09, stop_loss: 1.085, take_profit: 1.10,
          magic: 1, comment: "atlas:x", client_order_id: "x",
          setup_time: "2026-06-01T00:00:00+00:00",
          expires_at: null, fill_price: null, fill_time: null,
        },
      }),
    ]);
    const client = makeClient(fetchImpl);
    const r = await client.getOrder(100);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.entryPrice).toBe(1.09);
      expect(r.data.stopLoss).toBe(1.085);
      expect(r.data.clientOrderId).toBe("x");
      expect(r.data.fillPrice).toBeNull();
    }
  });

  it("getPositionCloseDeal maps close-deal envelope", async () => {
    let url = "";
    const fetchImpl = mockFetch([
      (u) => {
        url = u;
        return jsonResponse({
          ok: true,
          data: {
            ticket: 902,
            position_id: 88,
            symbol: "EURUSD",
            price: 1.0830,
            profit: -20,
            commission: -0.5,
            swap: 0,
            realized_usd: -20.5,
            time: "2026-06-01T12:00:00+00:00",
            magic: 420692,
          },
        });
      },
    ]);
    const client = makeClient(fetchImpl);
    const r = await client.getPositionCloseDeal(88, 420692);
    expect(url).toBe("http://broker.test/position/88/close-deal?magic=420692");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.price).toBe(1.0830);
      expect(r.data.realizedUsd).toBe(-20.5);
      expect(r.data.positionId).toBe(88);
    }
  });

  it("listPositionsByMagic encodes magic in query and maps result", async () => {
    let url = "";
    const fetchImpl = mockFetch([
      (u) => {
        url = u;
        return jsonResponse({ ok: true, data: { positions: [{
          ticket: 7, symbol: "EURUSD", side: "buy", state: "open",
          lots: 0.1, entry_price: 1.10, stop_loss: 1.09, take_profit: 1.11,
          current_price: 1.105, profit: 5, swap: 0, magic: 420692,
          comment: "atlas:p", client_order_id: "p", open_time: null,
        }] } });
      },
    ]);
    const client = makeClient(fetchImpl);
    const r = await client.listPositionsByMagic(420692);
    expect(url).toBe("http://broker.test/positions?magic=420692");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.positions[0].entryPrice).toBe(1.10);
      expect(r.data.positions[0].stopLoss).toBe(1.09);
    }
  });
});

// ---------- error / retry tests -------------------------------------------

describe("Mt5Client errors", () => {
  it("propagates IDEMPOTENT_HIT from envelope error", async () => {
    const fetchImpl = mockFetch([
      () => jsonResponse({
        ok: false,
        error: {
          code: "IDEMPOTENT_HIT",
          message: "existing order",
          existing_kind: "order",
          existing_ticket: 999,
        },
      }),
    ]);
    const client = makeClient(fetchImpl);
    const r = await client.placeOrder({
      symbol: "EURUSD", side: "buy_limit", lots: 0.1, entryPrice: 1.09,
      magic: 1, clientOrderId: "dup",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("IDEMPOTENT_HIT");
      expect(r.error.existingTicket).toBe(999);
      expect(r.error.existingKind).toBe("order");
    }
  });

  it("propagates INVALID_STOPS with mt5Retcode preserved", async () => {
    const fetchImpl = mockFetch([
      () => jsonResponse({
        ok: false,
        error: { code: "INVALID_STOPS", message: "MT5 retcode 10016", mt5_retcode: 10016, mt5_comment: "Invalid stops" },
      }),
    ]);
    const client = makeClient(fetchImpl);
    const r = await client.placeOrder({
      symbol: "EURUSD", side: "buy_limit", lots: 0.1, entryPrice: 1.09, stopLoss: 1.0899,
      magic: 1, clientOrderId: "tight",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("INVALID_STOPS");
      expect(r.error.mt5Retcode).toBe(10016);
    }
  });

  it("retries once on transport failure then succeeds", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new Error("ECONNREFUSED");
      return jsonResponse({ ok: true, data: { ok: true, mt5_connected: false, account: null, terminal_version: null } });
    }) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);
    const r = await client.getHealth();
    expect(calls).toBe(2);
    expect(r.ok).toBe(true);
  });

  it("returns TRANSPORT after both attempts fail", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);
    const r = await client.getHealth();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("TRANSPORT");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("422 surfaces as INTERNAL (caller bug)", async () => {
    const fetchImpl = mockFetch([
      () => new Response("validation", { status: 422 }),
    ]);
    const client = makeClient(fetchImpl);
    const r = await client.placeOrder({
      symbol: "EURUSD", side: "buy_limit", lots: -1, magic: 1, clientOrderId: "x",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("INTERNAL");
  });
});
