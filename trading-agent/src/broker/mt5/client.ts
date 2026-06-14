/**
 * MT5 broker HTTP client. Talks to the Python sidecar started by
 * `mt5-broker/start-broker.ps1`.
 *
 * Every method returns a `BrokerResult<T>` — never throws on broker-side
 * failure. Throws *only* on bugs (e.g. illegal arg shape).
 *
 * One-shot transport-retry on network errors (ECONNREFUSED / abort) — the
 * sidecar may be restarting. Subsequent failures surface as TRANSPORT.
 */

import type {
  BrokerError,
  BrokerErrorCode,
  BrokerResult,
} from "./errors.js";
import type {
  ClosePositionRequest,
  HealthResponse,
  ModifyOrderRequest,
  ModifyPositionRequest,
  OrderInfo,
  PlaceOrderRequest,
  PositionInfo,
  SendResult,
  SymbolSpec,
  SymbolTick,
  Timeframe,
  CandlesResponse,
  PnlSummaryResponse,
  PositionCloseDeal,
} from "./types.js";

export interface Mt5ClientConfig {
  baseUrl: string;
  timeoutMs: number;
  /** Logger (defaults to console.warn for transport failures). */
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Override fetch (for tests). */
  fetchImpl?: typeof fetch;
}

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: {
    code: BrokerErrorCode;
    message: string;
    mt5_retcode?: number;
    mt5_comment?: string;
    existing_kind?: "order" | "position";
    existing_ticket?: number;
  };
}

export class Mt5Client {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(cfg: Mt5ClientConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/$/, "");
    this.timeoutMs = cfg.timeoutMs;
    this.fetchImpl = cfg.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.log = cfg.log ?? ((m, e) => console.warn(`[mt5] ${m}`, e ?? {}));
  }

  // ---- public API --------------------------------------------------------

  getHealth(): Promise<BrokerResult<HealthResponse>> {
    return this.req<any>("GET", "/health").then((r) => mapOk(r, fromSnakeHealth));
  }

  getSymbolSpec(symbol: string): Promise<BrokerResult<SymbolSpec>> {
    return this.req<any>("GET", `/symbol/${encodeURIComponent(symbol)}`).then((r) =>
      mapOk(r, fromSnakeSymbol),
    );
  }

  getSymbolTick(symbol: string): Promise<BrokerResult<SymbolTick>> {
    return this.req<any>("GET", `/symbol/${encodeURIComponent(symbol)}/tick`).then((r) =>
      mapOk(r, fromSnakeTick),
    );
  }

  getCandles(
    symbol: string,
    timeframe: Timeframe,
    count: number,
    endTime?: string,
  ): Promise<BrokerResult<CandlesResponse>> {
    const qs = new URLSearchParams({ timeframe, count: String(count) });
    if (endTime) qs.set("end_time", endTime);
    return this.req<any>(
      "GET",
      `/symbol/${encodeURIComponent(symbol)}/candles?${qs.toString()}`,
    ).then((r) => mapOk(r, fromSnakeCandles));
  }

  placeOrder(req: PlaceOrderRequest): Promise<BrokerResult<SendResult>> {
    return this.req<SendResult>("POST", "/order/place", toSnake(req));
  }

  modifyOrder(req: ModifyOrderRequest): Promise<BrokerResult<SendResult>> {
    return this.req<SendResult>("POST", "/order/modify", toSnake(req));
  }

  cancelOrder(ticket: number): Promise<BrokerResult<SendResult>> {
    return this.req<SendResult>("POST", "/order/cancel", { ticket });
  }

  modifyPosition(req: ModifyPositionRequest): Promise<BrokerResult<SendResult>> {
    return this.req<SendResult>("POST", "/position/modify", toSnake(req));
  }

  closePosition(req: ClosePositionRequest): Promise<BrokerResult<SendResult>> {
    return this.req<SendResult>("POST", "/position/close", toSnake(req));
  }

  getOrder(ticket: number): Promise<BrokerResult<OrderInfo>> {
    return this.req<OrderInfo>("GET", `/order/${ticket}`).then((r) => mapOk(r, fromSnakeOrder));
  }

  getPosition(ticket: number): Promise<BrokerResult<PositionInfo>> {
    return this.req<PositionInfo>("GET", `/position/${ticket}`).then((r) =>
      mapOk(r, fromSnakePosition),
    );
  }

  getPositionCloseDeal(
    ticket: number,
    magic: number,
  ): Promise<BrokerResult<PositionCloseDeal>> {
    const qs = new URLSearchParams({ magic: String(magic) });
    return this.req<any>("GET", `/position/${ticket}/close-deal?${qs}`).then((r) =>
      mapOk(r, fromSnakeCloseDeal),
    );
  }

  listOrdersByMagic(magic: number): Promise<BrokerResult<{ orders: OrderInfo[] }>> {
    return this.req<{ orders: OrderInfo[] }>("GET", `/orders?magic=${magic}`).then((r) =>
      mapOk(r, (d) => ({ orders: d.orders.map(fromSnakeOrder) })),
    );
  }

  listPositionsByMagic(magic: number): Promise<BrokerResult<{ positions: PositionInfo[] }>> {
    return this.req<{ positions: PositionInfo[] }>("GET", `/positions?magic=${magic}`).then((r) =>
      mapOk(r, (d) => ({ positions: d.positions.map(fromSnakePosition) })),
    );
  }

  getOrderByClientId(
    magic: number,
    clientOrderId: string,
  ): Promise<BrokerResult<OrderInfo>> {
    const qs = new URLSearchParams({
      magic: String(magic),
      client_order_id: clientOrderId,
    });
    return this.req<OrderInfo>("GET", `/order/by-client-id?${qs}`).then((r) =>
      mapOk(r, fromSnakeOrder),
    );
  }

  getPositionByClientId(
    magic: number,
    clientOrderId: string,
  ): Promise<BrokerResult<PositionInfo>> {
    const qs = new URLSearchParams({
      magic: String(magic),
      client_order_id: clientOrderId,
    });
    return this.req<PositionInfo>("GET", `/position/by-client-id?${qs}`).then((r) =>
      mapOk(r, fromSnakePosition),
    );
  }

  getPnlSummary(
    magic: number,
    sessionFrom?: string,
  ): Promise<BrokerResult<PnlSummaryResponse>> {
    const qs = new URLSearchParams({ magic: String(magic) });
    if (sessionFrom) qs.set("session_from", sessionFrom);
    return this.req<any>("GET", `/account/pnl-summary?${qs}`).then((r) =>
      mapOk(r, fromSnakePnlSummary),
    );
  }

  async cancelAllPendingByMagic(magic: number): Promise<{ cancelled: number }> {
    const list = await this.listOrdersByMagic(magic);
    if (!list.ok) return { cancelled: 0 };
    let cancelled = 0;
    for (const o of list.data.orders) {
      const res = await this.cancelOrder(o.ticket);
      if (res.ok) cancelled++;
    }
    return { cancelled };
  }

  // ---- transport ---------------------------------------------------------

  private async req<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<BrokerResult<T>> {
    const url = `${this.baseUrl}${path}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const resp = await this.fetchImpl(url, {
          method,
          headers: body !== undefined ? { "content-type": "application/json" } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: ctrl.signal,
        });
        clearTimeout(timer);

        if (resp.status === 422) {
          // pydantic validation error — caller bug.
          const text = await resp.text();
          return {
            ok: false,
            error: { code: "INTERNAL", message: `validation error: ${text.slice(0, 500)}` },
          };
        }

        const env = (await resp.json()) as Envelope<T>;
        if (env.ok && env.data !== undefined) {
          return { ok: true, data: env.data };
        }
        if (env.error) {
          const e: BrokerError = {
            code: env.error.code,
            message: env.error.message,
            mt5Retcode: env.error.mt5_retcode,
            mt5Comment: env.error.mt5_comment,
            existingKind: env.error.existing_kind,
            existingTicket: env.error.existing_ticket,
          };
          return { ok: false, error: e };
        }
        return {
          ok: false,
          error: { code: "INTERNAL", message: "envelope missing both data and error" },
        };
      } catch (err) {
        clearTimeout(timer);
        const isLastAttempt = attempt === 1;
        const message = err instanceof Error ? err.message : String(err);
        this.log(`transport ${method} ${path} failed (attempt ${attempt + 1}): ${message}`);
        if (isLastAttempt) {
          return { ok: false, error: { code: "TRANSPORT", message } };
        }
        // retry once
      }
    }
    // unreachable
    return { ok: false, error: { code: "INTERNAL", message: "unreachable" } };
  }
}

// ---- snake_case ↔ camelCase ----------------------------------------------

function toSnake(obj: Record<string, unknown> | object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    out[camelToSnake(k)] = v;
  }
  return out;
}

function camelToSnake(k: string): string {
  return k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

function fromSnakeOrder(o: any): OrderInfo {
  return {
    ticket: o.ticket,
    symbol: o.symbol,
    side: o.side,
    state: o.state,
    lots: o.lots,
    entryPrice: o.entry_price ?? null,
    stopLoss: o.stop_loss ?? null,
    takeProfit: o.take_profit ?? null,
    magic: o.magic,
    comment: o.comment,
    clientOrderId: o.client_order_id ?? null,
    setupTime: o.setup_time ?? null,
    expiresAt: o.expires_at ?? null,
    fillPrice: o.fill_price ?? null,
    fillTime: o.fill_time ?? null,
    positionId: o.position_id ?? null,
  };
}

function fromSnakePosition(p: any): PositionInfo {
  return {
    ticket: p.ticket,
    symbol: p.symbol,
    side: p.side,
    state: p.state,
    lots: p.lots,
    entryPrice: p.entry_price,
    stopLoss: p.stop_loss ?? null,
    takeProfit: p.take_profit ?? null,
    currentPrice: p.current_price ?? null,
    profit: p.profit ?? null,
    swap: p.swap ?? null,
    magic: p.magic,
    comment: p.comment,
    clientOrderId: p.client_order_id ?? null,
    openTime: p.open_time ?? null,
  };
}

function fromSnakeCloseDeal(d: any): PositionCloseDeal {
  return {
    ticket: d.ticket,
    positionId: d.position_id,
    symbol: d.symbol,
    price: d.price,
    profit: d.profit,
    commission: d.commission,
    swap: d.swap,
    realizedUsd: d.realized_usd,
    time: d.time ?? null,
    magic: d.magic,
  };
}

function mapOk<T, U>(r: BrokerResult<T>, fn: (data: T) => U): BrokerResult<U> {
  return r.ok ? { ok: true, data: fn(r.data) } : r;
}

function fromSnakeHealth(h: any): HealthResponse {
  return {
    ok: !!h.ok,
    mt5Connected: !!h.mt5_connected,
    account: h.account
      ? {
          login: h.account.login,
          server: h.account.server,
          name: h.account.name ?? null,
          currency: h.account.currency,
          balance: h.account.balance,
          equity: h.account.equity,
          margin: h.account.margin,
          marginFree: h.account.margin_free,
          leverage: h.account.leverage,
        }
      : null,
    terminalVersion: h.terminal_version ?? null,
  };
}

function fromSnakeSymbol(s: any): SymbolSpec {
  return {
    symbol: s.symbol,
    digits: s.digits,
    point: s.point,
    tickSize: s.tick_size,
    tickValue: s.tick_value,
    contractSize: s.contract_size,
    minLot: s.min_lot,
    maxLot: s.max_lot,
    lotStep: s.lot_step,
    stopsLevelPoints: s.stops_level_points,
    freezeLevelPoints: s.freeze_level_points,
    tradeMode: s.trade_mode,
    volumeMin: s.volume_min,
    volumeMax: s.volume_max,
  };
}

function fromSnakeTick(t: any): SymbolTick {
  return {
    symbol: t.symbol,
    bid: t.bid,
    ask: t.ask,
    last: t.last ?? null,
    volume: t.volume ?? null,
    spreadPoints: t.spread_points,
    time: t.time,
    timeMsc: t.time_msc,
  };
}

function fromSnakeCandles(d: any): CandlesResponse {
  return {
    symbol: d.symbol,
    timeframe: d.timeframe,
    candles: (d.candles ?? []).map((c: any) => ({
      time: c.time,
      timeMsc: c.time_msc,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      tickVolume: c.tick_volume,
      spread: c.spread,
      realVolume: c.real_volume,
    })),
  };
}

function fromSnakePnlSummary(d: any): PnlSummaryResponse {
  const acct = d.account ?? {};
  const mapBucket = (b: any) => ({
    realized: Number(b?.realized ?? 0),
    unrealized: Number(b?.unrealized ?? 0),
    total: Number(b?.total ?? 0),
  });
  return {
    account: {
      login: acct.login,
      server: acct.server,
      name: acct.name ?? null,
      currency: acct.currency,
      balance: acct.balance,
      equity: acct.equity,
      margin: acct.margin,
      marginFree: acct.margin_free,
      leverage: acct.leverage,
    },
    byPeriod: {
      session: mapBucket(d.by_period?.session),
      today: mapBucket(d.by_period?.today),
      week: mapBucket(d.by_period?.week),
    },
    bySymbol: (d.by_symbol ?? []).map((s: any) => ({
      symbol: s.symbol,
      realized: Number(s.realized ?? 0),
      unrealized: Number(s.unrealized ?? 0),
      trades: Number(s.trades ?? 0),
    })),
  };
}
