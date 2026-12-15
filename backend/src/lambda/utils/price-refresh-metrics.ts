/**
 * Publishes the model price refresh's per-run count to CloudWatch (CIT-816).
 *
 * One PutMetricData call per successful run. Best-effort: a CloudWatch failure
 * is logged and swallowed, never thrown, so it cannot fail a finished catalog
 * sync. The missing datapoint is what raises citadel-model-prices-stale. The
 * sync's role limits PutMetricData to the Citadel/CostReconciler namespace
 * (lib/backend-stack.ts).
 */
import {
  CloudWatchClient,
  PutMetricDataCommand,
  StandardUnit,
} from "@aws-sdk/client-cloudwatch";
import {
  METRIC_MODEL_PRICES_REFRESHED,
  MODEL_PRICE_METRIC_DIMENSION_ENVIRONMENT,
  MODEL_PRICE_METRIC_NAMESPACE,
} from "../../utils/model-price-metrics-constants";

const cwClient = new CloudWatchClient({});

export async function publishModelPricesRefreshed(
  pricedRows: number,
): Promise<void> {
  const environment = process.env.ENVIRONMENT || "dev";
  try {
    await cwClient.send(
      new PutMetricDataCommand({
        Namespace: MODEL_PRICE_METRIC_NAMESPACE,
        MetricData: [
          {
            MetricName: METRIC_MODEL_PRICES_REFRESHED,
            Value: Number.isFinite(pricedRows) ? pricedRows : 0,
            Unit: StandardUnit.Count,
            Timestamp: new Date(),
            Dimensions: [
              {
                Name: MODEL_PRICE_METRIC_DIMENSION_ENVIRONMENT,
                Value: environment,
              },
            ],
          },
        ],
      }),
    );
  } catch (err) {
    console.error("[model-catalog-sync] failed to publish price metric:", err);
  }
}
