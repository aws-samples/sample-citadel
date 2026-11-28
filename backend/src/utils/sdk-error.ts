/**
 * Helpers for catch blocks around AWS SDK reads.
 *
 * Two classes of read, two helpers:
 *
 *  - Class 1 (data-correctness reads): the caller treats "absent" as a real
 *    answer (no approval row, no SSM value, no watermark). Only a name on the
 *    CALLER'S per-call allowlist of genuine not-found errors may be mapped to
 *    that answer; everything else (AccessDeniedException, ThrottlingException,
 *    ValidationException, ...) is logged with its name and rethrown.
 *    `surfaceUnlessNotFound` implements this.
 *
 *    NOTE for DynamoDB: a missing ITEM is not an error (GetItem returns no
 *    `Item`), so DynamoDB reads normally pass an EMPTY allowlist.
 *    `ResourceNotFoundException` means the TABLE is missing and
 *    `ConditionalCheckFailedException` is a write conflict; neither is a
 *    not-found answer, so never allowlist them as one.
 *
 *  - Class 2 (best-effort aggregation): the caller keeps degrading to a safe
 *    value, but the failure must be visible. `reportDegradedRead` logs at
 *    error with error.name + source and emits an EMF metric.
 */
import { emitMetrics } from "./emf";
import {
  DIMENSION_SOURCE,
  METRIC_BEST_EFFORT_READ_FAILED,
  METRIC_NAMESPACE_BACKEND,
  UNIT_COUNT,
} from "./metrics-constants";

/** Best-effort error name; never throws, even for hostile objects. */
export function sdkErrorName(err: unknown): string {
  try {
    const name = (err as { name?: unknown } | null | undefined)?.name;
    return typeof name === "string" && name.length > 0 ? name : "UnknownError";
  } catch {
    return "UnknownError";
  }
}

/**
 * Class 1. Returns normally (after a warn log carrying error.name) only when
 * the error's name is on `notFoundNames`; otherwise logs at warn with the
 * name and rethrows `err` unchanged.
 */
export function surfaceUnlessNotFound(
  err: unknown,
  notFoundNames: readonly string[],
  context: string,
  details: Record<string, unknown> = {},
): void {
  const name = sdkErrorName(err);
  if (notFoundNames.includes(name)) {
    console.warn(`${context}: not found`, { ...details, errorName: name });
    return;
  }
  console.warn(`${context}: unexpected error, rethrowing`, {
    ...details,
    errorName: name,
    error: err instanceof Error ? err.message : String(err),
  });
  throw err;
}

/**
 * Class 2. Logs at error with error.name and `source`, and emits one
 * `BestEffortReadFailed` EMF datapoint dimensioned by `source`. Never throws.
 */
export function reportDegradedRead(
  source: string,
  err: unknown,
  context: string,
  details: Record<string, unknown> = {},
): void {
  try {
    const name = sdkErrorName(err);
    console.error(`${context}: degraded read`, {
      ...details,
      source,
      errorName: name,
      error: err instanceof Error ? err.message : String(err),
    });
    emitMetrics({
      namespace: METRIC_NAMESPACE_BACKEND,
      dimensions: { [DIMENSION_SOURCE]: source },
      metrics: [
        { name: METRIC_BEST_EFFORT_READ_FAILED, value: 1, unit: UNIT_COUNT },
      ],
      properties: { errorName: name },
    });
  } catch (reportErr) {
    console.error("sdk-error: reportDegradedRead failed", reportErr);
  }
}
