/**
 * Publishes the apps-meta reconciler's per-run counts to CloudWatch.
 *
 * The scheduled reconciler returns success even when it refused records or
 * counted errors, so those counts were visible only in its log. One
 * PutMetricData call per run makes them alarmable
 * (citadel-apps-meta-reconciler in lib/telemetry-stack.ts).
 *
 * Best-effort: a CloudWatch failure is logged and swallowed, never thrown, so
 * it cannot turn a finished reconciliation into a failed invocation. The
 * function's role limits PutMetricData to the Citadel/Reconciler namespace
 * (lib/backend-stack.ts).
 */
import {
  CloudWatchClient,
  PutMetricDataCommand,
  StandardUnit,
} from "@aws-sdk/client-cloudwatch";
import {
  DIMENSION_ENVIRONMENT,
  METRIC_APPS_META_ERRORS,
  METRIC_APPS_META_IN_SYNC,
  METRIC_APPS_META_ORPHAN,
  METRIC_APPS_META_REFUSED,
  METRIC_APPS_META_SKIPPED_NON_APP,
  METRIC_NAMESPACE_RECONCILER,
} from "./metrics-constants";

const cwClient = new CloudWatchClient({});

export interface AppsMetaReconcilerCounts {
  inSync: number;
  orphan: number;
  refused: number;
  errors: number;
  skippedNonApp: number;
}

/** A missing or non-finite count publishes as 0 rather than being dropped. */
function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export async function publishAppsMetaReconcilerMetrics(
  counts: AppsMetaReconcilerCounts,
): Promise<void> {
  const environment = process.env.ENVIRONMENT || "dev";
  const timestamp = new Date();
  const datum = (name: string, value: unknown) => ({
    MetricName: name,
    Value: count(value),
    Unit: StandardUnit.Count,
    Timestamp: timestamp,
    Dimensions: [{ Name: DIMENSION_ENVIRONMENT, Value: environment }],
  });

  try {
    await cwClient.send(
      new PutMetricDataCommand({
        Namespace: METRIC_NAMESPACE_RECONCILER,
        MetricData: [
          datum(METRIC_APPS_META_IN_SYNC, counts.inSync),
          datum(METRIC_APPS_META_ORPHAN, counts.orphan),
          datum(METRIC_APPS_META_REFUSED, counts.refused),
          datum(METRIC_APPS_META_ERRORS, counts.errors),
          datum(METRIC_APPS_META_SKIPPED_NON_APP, counts.skippedNonApp),
        ],
      }),
    );
  } catch (err) {
    console.error(
      "[reconcile-apps-meta-scheduled] failed to publish metrics:",
      err,
    );
  }
}
