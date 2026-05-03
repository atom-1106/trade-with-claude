/**
 * Critical-only webhook alerting.
 *
 * Policy:
 *  - Only `severity === "critical"` findings trigger a webhook.
 *  - Only NEW parents (or re-opened parents) alert. Child occurrences
 *    of an already-open parent do NOT alert (we already alerted once).
 *  - `absorbedByWontfix` occurrences NEVER alert.
 *  - No retries, no queue — best-effort POST with a short timeout. If
 *    the webhook is down we log and move on. The DB has the finding.
 *
 * Env:
 *   CRITIC_ALERT_WEBHOOK_URL   — if empty, alerting is a no-op.
 *   CRITIC_ALERT_TIMEOUT_MS    — request timeout (default 3000).
 */
import type { IssueReport, Severity } from "../store/issueReport.js";
import { log } from "../../utils/log.js";

export interface AlertDecisionInput {
  severity: Severity;
  isNewParent: boolean;
  absorbedByWontfix: boolean;
}

/** Pure predicate — testable without HTTP. */
export function shouldAlert(d: AlertDecisionInput): boolean {
  if (d.absorbedByWontfix) return false;
  if (d.severity !== "critical") return false;
  return d.isNewParent;
}

export interface AlertInput {
  findingId: number;
  clusterId: string;
  ruleId: string;
  report: IssueReport;
  isNewParent: boolean;
  absorbedByWontfix: boolean;
}

export interface AlertResult {
  sent: boolean;
  status?: number;
  skipped?: "no_url" | "policy" | "error";
  error?: string;
}

export async function maybeSendAlert(
  input: AlertInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AlertResult> {
  if (!shouldAlert({
    severity: input.report.severity,
    isNewParent: input.isNewParent,
    absorbedByWontfix: input.absorbedByWontfix,
  })) {
    return { sent: false, skipped: "policy" };
  }

  const url = env.CRITIC_ALERT_WEBHOOK_URL;
  if (!url || url.trim() === "") {
    return { sent: false, skipped: "no_url" };
  }

  const timeoutMs = Number(env.CRITIC_ALERT_TIMEOUT_MS ?? 3000);
  const payload = {
    findingId: input.findingId,
    clusterId: input.clusterId,
    ruleId: input.ruleId,
    severity: input.report.severity,
    title: input.report.oneLineDescription,
    detailed: input.report.detailed,
    relatedRunIds: input.report.relatedRunIds,
    layer: input.report.layer,
    codePointers: input.report.codePointers.slice(0, 3),
    alertedAt: new Date().toISOString(),
  };

  const ac = new AbortController();
  const tid = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!res.ok) {
      log.warn("webhook non-2xx", { status: res.status, findingId: input.findingId });
      return { sent: false, status: res.status, skipped: "error" };
    }
    return { sent: true, status: res.status };
  } catch (err) {
    log.warn("webhook send failed", { msg: (err as Error).message, findingId: input.findingId });
    return { sent: false, skipped: "error", error: (err as Error).message };
  } finally {
    clearTimeout(tid);
  }
}
