import { loadConfig } from "../config/env.js";

/** True when MT5 live execution is enabled (hot-reloads via loadConfig TTL). */
export function isLiveExecutionEnabled(): boolean {
  return loadConfig().MT5_LIVE_EXECUTION_ENABLED === true;
}
