/**
 * Result cache TTL (seconds) of the per-app API Gateway Lambda authorizer.
 *
 * 0 turns the cache off, so every request runs `app-api-authorizer` and reads
 * the key row: revoking, rotating or expiring an app API key takes effect on
 * the next request. A non-zero value lets API Gateway answer from a cached
 * allow decision, keyed on the raw `x-api-key` value, without reading the key
 * row, so a revoked key would keep starting executions until the entry
 * expired (CIT-773).
 *
 * Used by `provisionApiGateway` (new publishes) and by
 * `backend/scripts/set-app-authorizer-ttl.ts` (apps published earlier).
 */
export const APP_AUTHORIZER_RESULT_TTL_SECONDS = 0;
