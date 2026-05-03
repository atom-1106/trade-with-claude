/**
 * Findings store — single-writer queue (H3) over critic_db.
 *
 * Why single-writer:
 *  - Eliminates the race that motivated the now-dropped hash chain.
 *  - All inserts serialise through one Promise chain in this module.
 *  - Cluster parent/child decisions are atomic per-finding.
 *
 * Cluster handling:
 *  - On insert: look up existing parent for cluster_id (open or wontfix).
 *    - If open parent exists: bump occurrence_count + last_seen_at; the
 *      new row is inserted as a child pointing at the parent.
 *    - If wontfix parent exists and wontfix_until > NOW(): silently
 *      increment counter on parent, no new row.
 *    - If wontfix parent exists and wontfix_until <= NOW(): create FRESH
 *      parent at auto-escalated severity (re-open).
 *    - Otherwise: insert as new parent.
 */
import { withCriticClient, getCriticPool } from "./db.js";
import { log } from "../../utils/log.js";
import type { IssueReport, Severity, CodePointer } from "./issueReport.js";

export interface InsertFindingInput {
  runId: number;
  layer: "A" | "B" | "C" | "enricher";
  ruleId: string;
  severity: Severity;
  baseSeverity: Severity;
  category: string;
  title: string;
  body: IssueReport;
  codePointers: CodePointer[];
  relatedRunIds: string[];
  clusterId: string;
  evidencePath?: string;
}

export interface InsertFindingResult {
  /** ID of the row that represents THIS occurrence. May equal parent_id when this is a brand new parent. */
  findingId: number;
  /** Always set to the parent of this cluster. */
  parentId: number;
  /** True if this insert created a brand new parent row. */
  isNewParent: boolean;
  /** True if a wontfix parent silently absorbed this occurrence (no new row). */
  absorbedByWontfix: boolean;
  /** Occurrence count on the parent AFTER this insert. */
  occurrenceCount: number;
}

// ─── Single-writer queue ────────────────────────────────────────────────────
let writerChain: Promise<void> = Promise.resolve();

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  // Chain so all inserts serialise.
  let outerResolve!: (v: T) => void;
  let outerReject!: (e: unknown) => void;
  const p = new Promise<T>((res, rej) => { outerResolve = res; outerReject = rej; });
  writerChain = writerChain.then(() => work().then(outerResolve, outerReject));
  // Don't break the chain on errors.
  writerChain = writerChain.catch(() => {});
  return p;
}

/** Insert a finding through the single-writer queue. Cluster-aware. */
export function insertFinding(input: InsertFindingInput): Promise<InsertFindingResult> {
  return enqueue(() => insertFindingImpl(input));
}

async function insertFindingImpl(input: InsertFindingInput): Promise<InsertFindingResult> {
  return withCriticClient(async (c) => {
    await c.query("BEGIN");
    try {
      // 1. Look for existing parent row for this cluster.
      const { rows: parentRows } = await c.query<{
        finding_id: string;
        status: string;
        wontfix_until: Date | null;
        occurrence_count: number;
      }>(
        `SELECT finding_id, status, wontfix_until, occurrence_count
           FROM monitor_findings
          WHERE cluster_id = $1 AND is_parent = TRUE
          ORDER BY created_at DESC
          LIMIT 1
          FOR UPDATE`,
        [input.clusterId]
      );

      const existing = parentRows[0];
      const now = new Date();

      // 1a. Wontfix parent still in suppression window → just bump counter.
      if (existing && existing.status === "wontfix" && existing.wontfix_until && existing.wontfix_until > now) {
        const { rows } = await c.query<{ occurrence_count: number }>(
          `UPDATE monitor_findings
             SET occurrence_count = occurrence_count + 1,
                 last_seen_at = NOW()
           WHERE finding_id = $1
           RETURNING occurrence_count`,
          [existing.finding_id]
        );
        await c.query("COMMIT");
        return {
          findingId: Number(existing.finding_id),
          parentId: Number(existing.finding_id),
          isNewParent: false,
          absorbedByWontfix: true,
          occurrenceCount: rows[0].occurrence_count,
        };
      }

      // 1b. Wontfix expired → re-open as FRESH parent at +1 severity.
      const isReopen = !!(existing && existing.status === "wontfix"
        && existing.wontfix_until && existing.wontfix_until <= now);

      // 1c. Open parent → insert child + bump parent counter.
      if (existing && !isReopen && existing.status !== "wontfix") {
        const childId = await insertRow(c, input, {
          parentFindingId: Number(existing.finding_id),
          isParent: false,
        });
        const { rows } = await c.query<{ occurrence_count: number }>(
          `UPDATE monitor_findings
             SET occurrence_count = occurrence_count + 1,
                 last_seen_at = NOW()
           WHERE finding_id = $1
           RETURNING occurrence_count`,
          [existing.finding_id]
        );
        await c.query("COMMIT");
        return {
          findingId: childId,
          parentId: Number(existing.finding_id),
          isNewParent: false,
          absorbedByWontfix: false,
          occurrenceCount: rows[0].occurrence_count,
        };
      }

      // 1d. No parent OR re-open → create fresh parent row.
      const escalated = isReopen ? escalateSeverity(input.severity) : input.severity;
      const newId = await insertRow(c, { ...input, severity: escalated }, {
        parentFindingId: null,
        isParent: true,
      });
      await c.query("COMMIT");
      return {
        findingId: newId,
        parentId: newId,
        isNewParent: true,
        absorbedByWontfix: false,
        occurrenceCount: 1,
      };
    } catch (err) {
      await c.query("ROLLBACK");
      log.error("insertFinding failed", { msg: (err as Error).message, ruleId: input.ruleId });
      throw err;
    }
  });
}

async function insertRow(
  c: import("pg").PoolClient,
  input: InsertFindingInput,
  link: { parentFindingId: number | null; isParent: boolean }
): Promise<number> {
  const { rows } = await c.query<{ finding_id: string }>(
    `INSERT INTO monitor_findings (
       run_id, layer, rule_id, severity, base_severity, category, title,
       body, code_pointers, related_run_ids, cluster_id,
       parent_finding_id, is_parent, evidence_path
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14)
     RETURNING finding_id`,
    [
      input.runId,
      input.layer,
      input.ruleId,
      input.severity,
      input.baseSeverity,
      input.category,
      input.title,
      JSON.stringify(input.body),
      JSON.stringify(input.codePointers),
      input.relatedRunIds,
      input.clusterId,
      link.parentFindingId,
      link.isParent,
      input.evidencePath ?? null,
    ]
  );
  return Number(rows[0].finding_id);
}

function escalateSeverity(s: Severity): Severity {
  switch (s) {
    case "info": return "low";
    case "low": return "medium";
    case "medium": return "high";
    case "high": return "critical";
    case "critical": return "critical";
  }
}

// ─── Read helpers ──────────────────────────────────────────────────────────
export interface BucketRow {
  finding_id: number;
  cluster_id: string;
  rule_id: string;
  severity: Severity;
  category: string;
  title: string;
  status: string;
  occurrence_count: number;
  created_at: Date;
  last_seen_at: Date;
  layer: string;
}

/**
 * Default review-page query (H9): open + parent + severity≥medium,
 * sorted by (severity, occurrence_count, last_seen).
 */
export async function listBucket(opts: { minSeverity?: Severity; limit?: number } = {}): Promise<BucketRow[]> {
  const minSev = opts.minSeverity ?? "medium";
  const sevRank: Record<Severity, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
  const minRank = sevRank[minSev];
  const limit = opts.limit ?? 200;
  const { rows } = await getCriticPool().query<BucketRow>(
    `SELECT finding_id, cluster_id, rule_id, severity, category, title,
            status, occurrence_count, created_at, last_seen_at, layer
       FROM monitor_findings
      WHERE is_parent = TRUE
        AND status = 'open'
        AND CASE severity
              WHEN 'critical' THEN 4 WHEN 'high' THEN 3
              WHEN 'medium'   THEN 2 WHEN 'low'  THEN 1
              ELSE 0
            END >= $1
      ORDER BY CASE severity
                 WHEN 'critical' THEN 4 WHEN 'high' THEN 3
                 WHEN 'medium'   THEN 2 WHEN 'low'  THEN 1
                 ELSE 0
               END DESC,
               occurrence_count DESC,
               last_seen_at DESC
      LIMIT $2`,
    [minRank, limit]
  );
  return rows;
}

// ─── Enrichment helpers ────────────────────────────────────────────────────

export interface ParentForEnrichment {
  findingId: number;
  ruleId: string;
  severity: Severity;
  body: IssueReport;
  relatedRunIds: string[];
  clusterId: string;
}

/**
 * Load parents produced by a specific monitor run whose severity is ≥ `minSeverity`
 * and which have not yet been enriched. Used by the scheduler to dispatch
 * enrichment without re-running Layer A/B.
 */
export async function listParentsForEnrichment(
  monitorRunId: number,
  minSeverity: Severity = "high",
): Promise<ParentForEnrichment[]> {
  const sevRank: Record<Severity, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
  const minRank = sevRank[minSeverity];
  const { rows } = await getCriticPool().query<{
    finding_id: string;
    rule_id: string;
    severity: Severity;
    body: IssueReport;
    related_run_ids: string[];
    cluster_id: string;
  }>(
    `SELECT finding_id, rule_id, severity, body, related_run_ids, cluster_id
       FROM monitor_findings
      WHERE run_id = $1
        AND is_parent = TRUE
        AND enrichment_status IS NULL
        AND CASE severity
              WHEN 'critical' THEN 4 WHEN 'high' THEN 3
              WHEN 'medium'   THEN 2 WHEN 'low'  THEN 1
              ELSE 0
            END >= $2`,
    [monitorRunId, minRank],
  );
  return rows.map((r) => ({
    findingId: Number(r.finding_id),
    ruleId: r.rule_id,
    severity: r.severity,
    body: r.body,
    relatedRunIds: r.related_run_ids ?? [],
    clusterId: r.cluster_id,
  }));
}

/**
 * Persist the enriched body + status for a finding. Status is "enriched" or
 * "enrichment_failed"; `attempts` is incremented atomically.
 */
export async function updateFindingEnrichment(
  findingId: number,
  status: "enriched" | "enrichment_failed",
  body: IssueReport,
  costUsdDelta = 0,
): Promise<void> {
  await getCriticPool().query(
    `UPDATE monitor_findings
        SET body                = $2::jsonb,
            enrichment_status   = $3,
            enrichment_attempts = enrichment_attempts + 1,
            enrichment_cost_usd = enrichment_cost_usd + $4
      WHERE finding_id = $1`,
    [findingId, JSON.stringify(body), status, costUsdDelta],
  );
}

// ─── Triage / Web UI helpers ───────────────────────────────────────────────

const SEV_RANK: Record<Severity, number> =
  { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

export interface FindingFilter {
  minSeverity?: Severity;
  status?: "open" | "wontfix" | "resolved" | "all";
  layer?: "A" | "B" | "C" | "enricher";
  category?: string;
  ruleId?: string;
  parentsOnly?: boolean;
  limit?: number;
}

export interface FindingListRow extends BucketRow {
  parent_finding_id: number | null;
  is_parent: boolean;
  enrichment_status: string | null;
}

/**
 * Filterable findings list. Default: parents only, status=open, sev>=low.
 */
export async function listFindings(opts: FindingFilter = {}): Promise<FindingListRow[]> {
  const minRank = SEV_RANK[opts.minSeverity ?? "low"];
  const limit = opts.limit ?? 200;
  const parentsOnly = opts.parentsOnly !== false;
  const status = opts.status ?? "open";

  const where: string[] = [
    `CASE severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3
       WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END >= $1`,
  ];
  const params: unknown[] = [minRank];
  if (parentsOnly) where.push("is_parent = TRUE");
  if (status !== "all") { params.push(status); where.push(`status = $${params.length}`); }
  if (opts.layer) { params.push(opts.layer); where.push(`layer = $${params.length}`); }
  if (opts.category) { params.push(opts.category); where.push(`category = $${params.length}`); }
  if (opts.ruleId) { params.push(opts.ruleId); where.push(`rule_id = $${params.length}`); }
  params.push(limit);

  const { rows } = await getCriticPool().query<FindingListRow>(
    `SELECT finding_id, cluster_id, rule_id, severity, category, title,
            status, occurrence_count, created_at, last_seen_at, layer,
            parent_finding_id, is_parent, enrichment_status
       FROM monitor_findings
      WHERE ${where.join(" AND ")}
      ORDER BY CASE severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3
                 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END DESC,
               occurrence_count DESC,
               last_seen_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

export interface FindingFull extends FindingListRow {
  base_severity: Severity;
  body: IssueReport;
  related_run_ids: string[];
  evidence_path: string | null;
  enrichment_attempts: number;
  enrichment_cost_usd: number;
  wontfix_until: Date | null;
  wontfix_reason: string | null;
}

export async function getFindingById(id: number): Promise<FindingFull | null> {
  const { rows } = await getCriticPool().query<FindingFull>(
    `SELECT finding_id, cluster_id, rule_id, severity, category, title,
            status, occurrence_count, created_at, last_seen_at, layer,
            parent_finding_id, is_parent, enrichment_status,
            base_severity, body, related_run_ids, evidence_path,
            enrichment_attempts, enrichment_cost_usd,
            wontfix_until, wontfix_reason
       FROM monitor_findings
      WHERE finding_id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function listChildren(parentId: number): Promise<FindingListRow[]> {
  const { rows } = await getCriticPool().query<FindingListRow>(
    `SELECT finding_id, cluster_id, rule_id, severity, category, title,
            status, occurrence_count, created_at, last_seen_at, layer,
            parent_finding_id, is_parent, enrichment_status
       FROM monitor_findings
      WHERE parent_finding_id = $1
      ORDER BY created_at DESC
      LIMIT 200`,
    [parentId],
  );
  return rows;
}

export interface ClusterView {
  parent: FindingFull;
  children: FindingListRow[];
}

export async function getClusterView(clusterId: string): Promise<ClusterView | null> {
  const { rows } = await getCriticPool().query<{ finding_id: string }>(
    `SELECT finding_id FROM monitor_findings
      WHERE cluster_id = $1 AND is_parent = TRUE
      ORDER BY created_at DESC LIMIT 1`,
    [clusterId],
  );
  if (rows.length === 0) return null;
  const parentId = Number(rows[0].finding_id);
  const parent = await getFindingById(parentId);
  if (!parent) return null;
  const children = await listChildren(parentId);
  return { parent, children };
}

export interface TriageStats {
  bySeverity: Record<Severity, number>;
  byStatus: Record<string, number>;
  byLayer: Record<string, number>;
  byCategory: Array<{ category: string; count: number }>;
  totalParents: number;
  totalAll: number;
}

/** Cluster-level (parent-only) counts for the dashboard hero panel. */
export async function getTriageStats(): Promise<TriageStats> {
  const pool = getCriticPool();
  const [sev, st, ly, cat, totals] = await Promise.all([
    pool.query<{ severity: Severity; n: string }>(
      `SELECT severity, COUNT(*)::text AS n FROM monitor_findings
         WHERE is_parent = TRUE GROUP BY severity`),
    pool.query<{ status: string; n: string }>(
      `SELECT status, COUNT(*)::text AS n FROM monitor_findings
         WHERE is_parent = TRUE GROUP BY status`),
    pool.query<{ layer: string; n: string }>(
      `SELECT layer, COUNT(*)::text AS n FROM monitor_findings
         WHERE is_parent = TRUE GROUP BY layer`),
    pool.query<{ category: string; n: string }>(
      `SELECT category, COUNT(*)::text AS n FROM monitor_findings
         WHERE is_parent = TRUE GROUP BY category ORDER BY COUNT(*) DESC LIMIT 20`),
    pool.query<{ parents: string; total: string }>(
      `SELECT
         COUNT(*) FILTER (WHERE is_parent)::text AS parents,
         COUNT(*)::text AS total
       FROM monitor_findings`),
  ]);
  const bySeverity = { info: 0, low: 0, medium: 0, high: 0, critical: 0 } as Record<Severity, number>;
  for (const r of sev.rows) bySeverity[r.severity] = Number(r.n);
  const byStatus: Record<string, number> = {};
  for (const r of st.rows) byStatus[r.status] = Number(r.n);
  const byLayer: Record<string, number> = {};
  for (const r of ly.rows) byLayer[r.layer] = Number(r.n);
  const byCategory = cat.rows.map((r) => ({ category: r.category, count: Number(r.n) }));
  return {
    bySeverity, byStatus, byLayer, byCategory,
    totalParents: Number(totals.rows[0]?.parents ?? 0),
    totalAll: Number(totals.rows[0]?.total ?? 0),
  };
}

/**
 * Forward chain: list findings whose `body.triggeredBy.findingId === id`.
 * Used by the Web UI to render "this drift triggered N counterfactual sweeps".
 */
export async function listTriggeredBy(findingId: number): Promise<FindingListRow[]> {
  const { rows } = await getCriticPool().query<FindingListRow>(
    `SELECT finding_id, cluster_id, rule_id, severity, category, title,
            status, occurrence_count, created_at, last_seen_at, layer,
            parent_finding_id, is_parent, enrichment_status
       FROM monitor_findings
      WHERE (body->'triggeredBy'->>'findingId')::int = $1
      ORDER BY created_at DESC
      LIMIT 100`,
    [findingId],
  );
  return rows;
}

/** Triage write: mark a finding wontfix until `until` with optional reason. */
export async function markWontfix(
  findingId: number, until: Date, reason?: string,
): Promise<void> {
  await getCriticPool().query(
    `UPDATE monitor_findings
        SET status = 'wontfix',
            wontfix_until = $2,
            wontfix_reason = $3
      WHERE finding_id = $1`,
    [findingId, until, reason ?? null],
  );
}

/** Triage write: re-open a wontfix/resolved finding. */
export async function reopenFinding(findingId: number): Promise<void> {
  await getCriticPool().query(
    `UPDATE monitor_findings
        SET status = 'open',
            wontfix_until = NULL,
            wontfix_reason = NULL
      WHERE finding_id = $1`,
    [findingId],
  );
}

/** Triage write: mark resolved (operator confirms fix verified). */
export async function resolveFinding(findingId: number): Promise<void> {
  await getCriticPool().query(
    `UPDATE monitor_findings
        SET status = 'resolved'
      WHERE finding_id = $1`,
    [findingId],
  );
}
