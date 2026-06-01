/**
 * Atlas system prompt selector — Stage 0.4c.
 *
 * Picks the right prompt + version based on `AGENT_SETUP_INTERFACE`:
 *   - "envelope" → atlas.v2.9 (legacy, envelope.armedSetups[] flow)
 *   - "tools"    → atlas.v3.x (M8_ProposeSetup / M9_MutateSetup direct)
 *
 * Centralising this here keeps the runner + tick + runnerTypes from
 * each having to know which version maps to which mode.
 */

import {
  ATLAS_V2_SYSTEM_PROMPT,
  PROMPT_VERSION as PROMPT_VERSION_V2,
} from "./atlas.system.v2.js";
import {
  ATLAS_V3_SYSTEM_PROMPT,
  PROMPT_VERSION as PROMPT_VERSION_V3,
} from "./atlas.system.v3.js";

export type SetupInterface = "envelope" | "tools";

export interface SelectedAtlasPrompt {
  prompt: string;
  version: string;
}

export function selectAtlasPrompt(setupInterface: SetupInterface): SelectedAtlasPrompt {
  if (setupInterface === "tools") {
    return { prompt: ATLAS_V3_SYSTEM_PROMPT, version: PROMPT_VERSION_V3 };
  }
  return { prompt: ATLAS_V2_SYSTEM_PROMPT, version: PROMPT_VERSION_V2 };
}
