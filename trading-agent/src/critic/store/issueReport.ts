/**
 * IssueReport — the canonical bucket-row schema.
 *
 * Every finder layer (A invariants, B drift, C counterfactual) emits an
 * IssueReport which is persisted into `monitor_findings.body` as JSONB.
 *
 * IMPORTANT: this is the v2 schema with the C1 fix applied — the report
 * has `acceptanceCriteria` (verifiable post-conditions) NOT
 * `expectedAfterFix` (the critic doesn't know the fix).
 */

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export type Layer = "A" | "B" | "C" | "enricher";

export interface CodePointer {
  /** Repo-relative file path (forward slashes). */
  file: string;
  /** Symbol name (function/class/method). Stable across line moves. */
  symbol_name: string;
  /** 1-based start line in the snapshotted source. */
  line_start: number;
  /** 1-based end line (inclusive). */
  line_end: number;
  /** Optional excerpt for quick scan in UI. */
  excerpt?: string;
}

/** What invariant/rule fires this finding. */
export interface RuleRef {
  /** Stable id, e.g. "lucky_win". */
  id: string;
  /** Human title. */
  name: string;
  /** Catalog category. */
  category: string;
  baseSeverity: Severity;
  escalates: boolean;
}

/**
 * Verifiable acceptance criteria: each item is a runnable step + expected
 * outcome. The critic does NOT propose a fix; it tells you how to confirm
 * any candidate fix actually closes the bug.
 */
export interface AcceptanceCriterion {
  /** Short label. */
  label: string;
  /** Bash/JS one-liner to run, or test name. */
  command: string;
  /** What you should see. */
  expect: string;
}

export interface ReproducerBundle {
  /** Path to reproduce.ts (relative to evidence_path). */
  reproduceScript: string;
  /** Path to suggested vitest test (relative to evidence_path). */
  suggestedTest: string;
  /** Path to bundled source snapshot dir. */
  sourceSnapshotDir: string;
  /** git SHA at the time of capture. */
  gitSha: string;
  /** Optional cluster replay script. */
  clusterReplayScript?: string;
}

/** Optional sections — populated when relevant. */
export interface ExecutionContext {
  requestedPrice?: number;
  filledPrice?: number;
  spreadAtSignal?: number;
  spreadAtFill?: number;
  signalToFillMs?: number;
}

export interface NewsDuringWindow {
  events: Array<{
    ts: string;
    impact: "high" | "medium" | "low";
    title: string;
    currency?: string;
  }>;
  source: string;
}

export interface ManagementTimelineItem {
  ts: string;
  action: string;
  reason?: string;
  data?: Record<string, unknown>;
}

/** Canonical issue report stored in monitor_findings.body. */
export interface IssueReport {
  /** ONE-LINE description (LLM-rewritable; layer A/B/C provide deterministic version). */
  oneLineDescription: string;
  /** Detailed explanation. */
  detailed: string;
  rule: RuleRef;
  layer: Layer;
  severity: Severity;
  codePointers: CodePointer[];
  /** WAL runIds for evidence. */
  relatedRunIds: string[];
  acceptanceCriteria: AcceptanceCriterion[];
  reproducer?: ReproducerBundle;
  /** Optional sections — included where applicable. */
  executionContext?: ExecutionContext;
  newsDuringWindow?: NewsDuringWindow;
  managementTimeline?: ManagementTimelineItem[];
  /** LLM enricher output (severity-gated). */
  enrichment?: {
    rewrittenOneLine?: string;
    proposedFixOptions?: string[];
    refinedAcceptanceCriteria?: AcceptanceCriterion[];
    riskCallout?: string;
    model: string;
    enrichedAt: string;
  };
  /**
   * Machine-readable cohort metadata, populated by Layer-B drift findings
   * so downstream stages (e.g. the drift→counterfactual handoff) can
   * route by `(metric, bucket)` without re-parsing prose.
   */
  driftContext?: {
    metric: string;
    detector: string;
    bucket: Record<string, string>;
  };
  /**
   * Backref set on findings emitted as a downstream consequence of
   * another finding (e.g. a Layer-C sweep triggered by a Layer-B drift).
   * Populated by `runDriftTriggeredSweeps`.
   */
  triggeredBy?: {
    findingId: number;
    layer: Layer;
    ruleId: string;
    metric?: string;
    bucket?: Record<string, string>;
  };
  /**
   * Slim payload for the Web UI sweep visualizer. Populated by Layer-C
   * score-threshold findings (both global and drift-triggered).
   */
  sweepData?: {
    current: number;
    bestThreshold?: number;
    upliftPips: number;
    points: Array<{ threshold: number; expectancyPips: number; trades: number }>;
  };
}
