import { runReconciliation } from "../../scripts/reconcile-apps-meta";
import {
  realProjectionOrphanDeps,
  runProjectionOrphanSweep,
} from "../../scripts/lib/projection-orphan-sweep";
import {
  publishAppsMetaReconcilerMetrics,
  publishProjectionOrphanMetrics,
} from "../utils/reconciler-metrics";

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
 *
 * It then sweeps agents-table and tools-table projection rows whose registry
 * record was deleted (registry-sync has no delete signal to act on). The sweep
 * is a DRY RUN unless PROJECTION_ORPHAN_SWEEP_APPLY is exactly "true"; either
 * way it publishes ProjectionOrphan* counts. It runs even when the apps-meta
 * run failed, and a sweep failure never fails the invocation.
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
  } finally {
    await sweepProjectionOrphans();
  }
};

/** Never throws: a sweep problem is a metric, not a failed invocation. */
async function sweepProjectionOrphans(): Promise<void> {
  const agentsTable = process.env.AGENT_CONFIG_TABLE;
  const toolsTable = process.env.TOOLS_CONFIG_TABLE;
  const registryId = process.env.REGISTRY_ID;
  if (!agentsTable || !toolsTable || !registryId) {
    console.warn(
      "[reconcile-apps-meta-scheduled] projection orphan sweep skipped: AGENT_CONFIG_TABLE, TOOLS_CONFIG_TABLE and REGISTRY_ID must all be set",
    );
    return;
  }
  const apply = process.env.PROJECTION_ORPHAN_SWEEP_APPLY === "true";
  try {
    const summary = await runProjectionOrphanSweep(
      { agentsTable, toolsTable, apply },
      realProjectionOrphanDeps(
        registryId,
        process.env.AWS_REGION || "us-east-1",
      ),
    );
    console.log(
      "[reconcile-apps-meta-scheduled] projection orphan sweep:",
      JSON.stringify(summary),
    );
    await publishProjectionOrphanMetrics(summary);
  } catch (err) {
    console.error(
      "[reconcile-apps-meta-scheduled] projection orphan sweep failed:",
      err,
    );
    await publishProjectionOrphanMetrics({
      agentOrphans: 0,
      toolOrphans: 0,
      deleted: 0,
      refused: 0,
      errors: 1,
    });
  }
}
