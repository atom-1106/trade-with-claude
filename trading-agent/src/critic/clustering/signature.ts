/**
 * Cluster signature functions (C5 + P3).
 *
 * Each finder layer produces a deterministic cluster_id so duplicate
 * occurrences group under one parent in the bucket.
 *
 * KEY DESIGN POINTS:
 *  - Layer A keys on (rule_id + file + symbol_name) — NOT line numbers,
 *    so refactors that move lines don't fragment a cluster.
 *  - Layer B keys on (metric + bucket_keys) — drift on the same metric in
 *    the same statistical bucket clusters together.
 *  - Layer C keys on (parameter + bucket_keys) — same param sweep on the
 *    same bucket clusters together.
 *  - P3: rule_id is funnelled through `canonicalRuleId()` so renames don't
 *    fragment clusters. Add aliases to the map below when renaming a rule.
 *
 * SHA1 is NOT a security primitive here; we just want a short, fixed-width
 * key that's collision-resistant enough for tens of thousands of rows.
 */
import { createHash } from "node:crypto";

/**
 * Rule-id alias map (P3). When you rename a rule, add an entry here pointing
 * the old id at the new id so existing clusters keep their signature.
 *
 *   "old_id": "new_id"
 */
const RULE_ALIASES: Record<string, string> = {
  // e.g. "premature_sl_hit_v1": "premature_sl_hit",
};

export function canonicalRuleId(ruleId: string): string {
  return RULE_ALIASES[ruleId] ?? ruleId;
}

function sha1(...parts: string[]): string {
  return createHash("sha1").update(parts.join("\u0000")).digest("hex");
}

/**
 * Layer A: (rule_id + primary_code_file + primary_symbol_name).
 * Refactor that renames `calculateRSI` → `computeRSI` produces a fresh
 * parent — intentional, since the rename MIGHT have changed semantics.
 */
export function clusterSigLayerA(args: {
  ruleId: string;
  file: string;
  symbolName: string;
}): string {
  return sha1(
    "A",
    canonicalRuleId(args.ruleId),
    args.file,
    args.symbolName,
  );
}

/** Layer B: (metric + sorted bucket-key map). */
export function clusterSigLayerB(args: {
  metric: string;
  bucket: Record<string, string>;
}): string {
  const flat = Object.keys(args.bucket).sort()
    .map((k) => `${k}=${args.bucket[k]}`)
    .join("|");
  return sha1("B", args.metric, flat);
}

/** Layer C: (parameter swept + sorted bucket-key map). */
export function clusterSigLayerC(args: {
  parameter: string;
  bucket: Record<string, string>;
}): string {
  const flat = Object.keys(args.bucket).sort()
    .map((k) => `${k}=${args.bucket[k]}`)
    .join("|");
  return sha1("C", args.parameter, flat);
}
