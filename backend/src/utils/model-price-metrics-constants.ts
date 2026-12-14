/**
 * Metric contract of the model price refresh (CIT-816).
 *
 * The daily model-catalog sync publishes one ModelPricesRefreshed datapoint
 * (Count: the catalog rows it priced from the AWS Price List API) per run that
 * read the API successfully. A failed price step publishes nothing, and the
 * citadel-model-prices-stale alarm in lib/telemetry-stack.ts treats the absence
 * as the failure. Import these constants at the emission and the alarm site;
 * never retype the strings.
 */

/** Same namespace as the cost-ledger reconciler's metrics. */
export const MODEL_PRICE_METRIC_NAMESPACE = "Citadel/CostReconciler";

export const METRIC_MODEL_PRICES_REFRESHED = "ModelPricesRefreshed";

export const MODEL_PRICE_METRIC_DIMENSION_ENVIRONMENT = "Environment";
