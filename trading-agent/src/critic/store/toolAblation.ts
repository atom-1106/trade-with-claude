/**
 * Reads `tool_ablation_metadata` (H5) into a tool_id → mode map.
 */
import { withCriticClient } from "./db.js";
import type { AblationMode } from "../layers/counterfactual/gateAblation.js";

export async function listToolAblations(): Promise<Map<string, AblationMode>> {
  return withCriticClient(async (c) => {
    const { rows } = await c.query<{ tool_id: string; mode: string }>(
      "SELECT tool_id, mode FROM tool_ablation_metadata",
    );
    const m = new Map<string, AblationMode>();
    for (const r of rows) {
      if (r.mode === "skip-pass-through" || r.mode === "skip-bypass-gate" || r.mode === "untestable") {
        m.set(r.tool_id, r.mode);
      }
    }
    return m;
  });
}
