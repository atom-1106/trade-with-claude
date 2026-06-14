import { loadConfig } from "../config/env.js";
import { Mt5Client } from "./mt5/client.js";

export function createMt5Client(): Mt5Client {
  const cfg = loadConfig();
  return new Mt5Client({
    baseUrl: cfg.MT5_BROKER_URL,
    timeoutMs: cfg.MT5_BROKER_TIMEOUT_MS,
  });
}
