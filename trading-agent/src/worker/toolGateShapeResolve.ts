/**
 * Resolve tool gate shape for M8/M9 — fresh Redis snapshot, or MT5 tick spot fallback.
 */
import { loadConfig } from "../config/env.js";
import { createMt5Client } from "../broker/mt5ClientFactory.js";
import { resolveBrokerSymbol } from "../broker/symbolAlias.js";
import { log } from "../utils/log.js";
import { readToolGateShape, type ToolGateShapeSnapshot } from "./gateShapeContext.js";

const EMPTY_SHAPE: Omit<ToolGateShapeSnapshot, "writtenAtMs"> = {
  spot: null,
  atr1m: null,
  minStopDistance: null,
  htfHighs: [],
  htfLows: [],
  evidence: [],
};

export async function resolveToolGateShape(
  symbol: string,
): Promise<ToolGateShapeSnapshot | null> {
  const shape = await readToolGateShape(symbol);
  const maxAge = loadConfig().MT5_TOOL_GATE_SHAPE_MAX_AGE_MS;
  const fresh =
    shape != null
    && typeof shape.writtenAtMs === "number"
    && Date.now() - shape.writtenAtMs <= maxAge
    && typeof shape.spot === "number"
    && Number.isFinite(shape.spot);

  if (fresh) return shape;

  const brokerSymbol = resolveBrokerSymbol(symbol);
  if (!brokerSymbol) return shape;

  const client = createMt5Client();
  const tick = await client.getSymbolTick(brokerSymbol);
  if (!tick.ok) return shape;

  const spot = (tick.data.bid + tick.data.ask) / 2;
  if (!Number.isFinite(spot)) return shape;

  if (shape && !fresh) {
    log.info("resolveToolGateShape.mt5_spot_fallback", {
      symbol,
      priorAgeMs: shape.writtenAtMs ? Date.now() - shape.writtenAtMs : null,
      spot,
    });
  }

  return {
    ...(shape ?? EMPTY_SHAPE),
    writtenAtMs: Date.now(),
    spot,
  };
}
