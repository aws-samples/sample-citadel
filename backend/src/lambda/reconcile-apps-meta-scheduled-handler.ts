import { runReconciliation } from "../../scripts/reconcile-apps-meta";
import { publishAppsMetaReconcilerMetrics } from "../utils/reconciler-metrics";

/**
 * EventBridge-scheduled reconciler. Runs in --apply mode every 6h to mirror
 * any Registry agent records that don't have an AppsTable #META row
 * (e.g. Fabricator-created agents that bypassed the synchronous resolver
 * write, or any drift caused by transient DDB write failures).
 *
 * Stale and orphan rows are logged but not auto-repaired — admins decide
 * (matches the CLI script's contract).
 *
 * Each run publishes its InSync / Orphan / Refused / Errors / SkippedNonApp
 * counts to Citadel/Reconciler, which the citadel-apps-meta-reconciler alarm
 * watches: the function returns success even when records were refused. A
 * run that throws publishes Errors=1 (other counts 0) before re-throwing.
 */
export const handler = async (): Promise<{
  statusCode: number;
  body: string;
}> => {
  try {
    const summary = await runReconciliation({ apply: true });
    console.log(
      "[reconcile-apps-meta-scheduled] summary:",
      JSON.stringify(summary),
    );
    await publishAppsMetaReconcilerMetrics(summary);
    return { statusCode: 200, body: JSON.stringify(summary) };
  } catch (err) {
    console.error("[reconcile-apps-meta-scheduled] failed:", err);
    await publishAppsMetaReconcilerMetrics({
      inSync: 0,
      orphan: 0,
      refused: 0,
      errors: 1,
      skippedNonApp: 0,
    });
    throw err; // let Lambda retry policy handle it
  }
};
