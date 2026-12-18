/**
 * Throttle limits for the per-app HTTP API `POST /invoke` route (CIT-570).
 *
 * AWS WAF cannot be associated with API Gateway HTTP APIs, so the per-app
 * APIs that app-publish-handler provisions are protected by route-level
 * throttling instead. GatewayStack sets the two environment variables below on
 * the publish handler; the handler applies the result to the stage default
 * when it creates the stage and to the route once the route exists. Both
 * stacks and handler read the same constants.
 *
 * Limits are per API stage and route (not per client): they cap what one
 * published app can push into EventBridge and the agent workflow behind it.
 */
export const APP_API_INVOKE_RATE_LIMIT_ENV = "APP_API_INVOKE_RATE_LIMIT";
export const APP_API_INVOKE_BURST_LIMIT_ENV = "APP_API_INVOKE_BURST_LIMIT";

/** Steady-state requests per second for POST /invoke on one app. */
export const DEFAULT_INVOKE_RATE_LIMIT = 100;
/** Token-bucket size for POST /invoke on one app. */
export const DEFAULT_INVOKE_BURST_LIMIT = 200;

export interface InvokeThrottle {
  rateLimit: number;
  burstLimit: number;
}

function positiveInteger(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Resolves the limits from the environment. Never throws: an absent or
 * unusable value falls back to the default, and a burst smaller than the rate
 * is raised to the rate (a bucket smaller than one second of traffic would
 * throttle below the configured rate).
 */
export function resolveInvokeThrottle(
  env: Record<string, string | undefined> = process.env,
): InvokeThrottle {
  const rateLimit =
    positiveInteger(env[APP_API_INVOKE_RATE_LIMIT_ENV]) ??
    DEFAULT_INVOKE_RATE_LIMIT;
  const burstLimit =
    positiveInteger(env[APP_API_INVOKE_BURST_LIMIT_ENV]) ??
    DEFAULT_INVOKE_BURST_LIMIT;
  return { rateLimit, burstLimit: Math.max(burstLimit, rateLimit) };
}
