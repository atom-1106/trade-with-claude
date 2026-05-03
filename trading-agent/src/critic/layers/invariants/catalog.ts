/**
 * Layer A invariant catalog.
 *
 * Single source of truth for the deterministic rules the critic runs over
 * each pipeline run's WAL events. Adding a new rule:
 *   1. Implement an `InvariantRule` in the appropriate category file.
 *   2. Export it from that file's `*_RULES` array.
 *   3. Append the array here.
 */
import type { InvariantRule } from "./rule.js";
import { PIPELINE_INTEGRITY_RULES } from "./pipelineIntegrity.js";
import { EXECUTION_QUALITY_RULES } from "./executionQuality.js";
import { OUTCOME_QUALITY_RULES } from "./outcomeQuality.js";
import { LIFECYCLE_RULES } from "./lifecycle.js";
import { RISK_HYGIENE_RULES } from "./riskHygiene.js";
import { DATA_QUALITY_RULES } from "./dataQuality.js";
import { NEWS_POSTHOC_RULES } from "./newsPostHoc.js";

export const INVARIANT_CATALOG: InvariantRule[] = [
  ...PIPELINE_INTEGRITY_RULES,
  ...EXECUTION_QUALITY_RULES,
  ...OUTCOME_QUALITY_RULES,
  ...LIFECYCLE_RULES,
  ...RISK_HYGIENE_RULES,
  ...DATA_QUALITY_RULES,
  ...NEWS_POSTHOC_RULES,
];

export function getRuleById(id: string): InvariantRule | undefined {
  return INVARIANT_CATALOG.find((r) => r.id === id);
}
