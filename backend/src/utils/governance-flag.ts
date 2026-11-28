/**
 * Governance rollout flag reader.
 *
 * Reads two SSM parameters that control governance enforcement:
 *   /citadel/governance/enforce/{env}       → 'permissive' | 'shadow' | 'strict'
 *   /citadel/governance/effective_at/{env}  → ISO-8601 string or '' (empty)
 *
 * Strict allowlist on enforce values per QT2A-6; any value outside the three
 * literals is treated as unresolved.
 *
 * FAIL-CLOSED DEFAULT ('strict'). When the enforcement mode cannot be
 * resolved (SSM error, missing parameter, out-of-allowlist value) the reader
 * returns the LAST-KNOWN-GOOD value from this container's cache if there is
 * one, and otherwise DEFAULT_ENFORCEMENT_MODE = 'strict'. A weaker fallback
 * ('shadow' or 'permissive') would turn an SSM outage into an unnoticed
 * bypass of the gate verdict. Every unresolved read emits the
 * `GovernanceModeUnresolved` metric (namespace `Citadel/Workflows`,
 * dimension `Reason` = ssm_error | invalid_value) and logs a warning; the
 * ArbiterStack `GovernanceModeUnresolvedAlarm` pages on it. The failure is
 * cached for only FAILURE_RETRY_TTL_SECONDS (30 s), not the success TTL.
 *
 * This mirrors `arbiter/governance/hierarchy.py` (`_DEFAULT_ENFORCEMENT_MODE
 * = "strict"`, `_MODE_FAILURE_RETRY_TTL_SECONDS = 30`, same metric name,
 * namespace and Reason values). The cross-runtime contract tests in this
 * file's suite and in `test_hierarchy_enforcement_mode.py` pin both sides to
 * the same literals.
 *
 * effective_at (grandfathering cutoff):
 *   - ParameterNotFound, '' or '__EMPTY__' -> null (no cutoff yet; everyone
 *     is grandfathered, legitimate pre-flip state).
 *   - transport error / invalid timestamp -> last-known-good value if any,
 *     otherwise EFFECTIVE_AT_UNRESOLVED, which `isGrandfatheredPure` treats
 *     as NOT grandfathered, so an unreadable cutoff never grandfathers
 *     everyone.
 *
 * Per QT3-8, effective_at is auto-written on the first permissive -> shadow
 * flip by a CDK custom resource (defined in backend/lib/).
 *
 * Cache TTL defaults to 60 seconds (process-local, per-Lambda-container),
 * overridable via the GOVERNANCE_FLAG_CACHE_TTL_SECONDS env variable.
 */

import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { emitMetrics } from "./emf";
import { EFFECTIVE_AT_UNRESOLVED } from "./is-grandfathered";

export { EFFECTIVE_AT_UNRESOLVED };

export type GovernanceEnforce = "permissive" | "shadow" | "strict";

/**
 * Fail-closed fallback used when the enforcement mode cannot be resolved and
 * no last-known-good value exists. Kept as a single named constant so the
 * cross-runtime contract test can assert this exact binding equals Python's
 * `_DEFAULT_ENFORCEMENT_MODE`.
 */
export const DEFAULT_ENFORCEMENT_MODE: GovernanceEnforce = "strict";

/** Mirrors Python's `_MODE_FAILURE_RETRY_TTL_SECONDS`. */
export const FAILURE_RETRY_TTL_SECONDS = 30;

/** Metric identity, shared with arbiter/governance/hierarchy.py. */
export const GOVERNANCE_MODE_UNRESOLVED_METRIC = "GovernanceModeUnresolved";
export const GOVERNANCE_METRIC_NAMESPACE = "Citadel/Workflows";

const DEFAULT_CACHE_TTL_SECONDS = 60;

function cacheTtlMs(): number {
  const envVal = process.env.GOVERNANCE_FLAG_CACHE_TTL_SECONDS;
  if (envVal !== undefined) {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed > 0) return parsed * 1000;
  }
  return DEFAULT_CACHE_TTL_SECONDS * 1000;
}

interface CacheEntry {
  enforce: GovernanceEnforce;
  effectiveAt: string | null;
  loadedAt: number;
  /** True when at least one parameter could not be resolved on this read. */
  degraded: boolean;
  /** Last value from a SUCCESSFUL read (never a fallback). */
  goodEnforce?: GovernanceEnforce;
  /** Last cutoff from a SUCCESSFUL read; `null` is a valid good value. */
  goodEffectiveAt?: string | null;
}

const cache: Map<string, CacheEntry> = new Map();

let _client: SSMClient | null = null;
function ssm(): SSMClient {
  if (!_client) _client = new SSMClient({});
  return _client;
}

type Fetched =
  | { status: "ok"; value: string | null }
  | { status: "not_found" }
  | { status: "error" };

async function fetchOne(name: string): Promise<Fetched> {
  try {
    const resp = await ssm().send(new GetParameterCommand({ Name: name }));
    return { status: "ok", value: resp.Parameter?.Value ?? null };
  } catch (err) {
    if ((err as { name?: string } | null)?.name === "ParameterNotFound") {
      console.warn(`governance-flag: SSM parameter "${name}" not found.`);
      return { status: "not_found" };
    }
    // Mirrors Python's `logger.warning` on the SSM-failure branch in
    // `hierarchy.py::_resolve_enforcement_mode`.
    console.warn(`governance-flag: SSM read failed for "${name}":`, err);
    return { status: "error" };
  }
}

function isValidEnforce(v: string | null): v is GovernanceEnforce {
  return v === "permissive" || v === "shadow" || v === "strict";
}

function isValidEffectiveAt(v: string): boolean {
  return v.length > 0 && !Number.isNaN(Date.parse(v));
}

/**
 * Emits `GovernanceModeUnresolved` so a degraded read is observably
 * different from a configured one. Namespace, metric name and the sole
 * `Reason` dimension match the Python emitter so one alarm covers both
 * runtimes. Uses the dependency-free EMF emitter; `emitMetrics` never
 * throws, so this cannot destabilize a caller of `getGovernanceEnforce`.
 */
function emitGovernanceModeUnresolved(
  env: string,
  reason: "ssm_error" | "invalid_value",
  param: "enforce" | "effective_at",
): void {
  emitMetrics({
    namespace: GOVERNANCE_METRIC_NAMESPACE,
    metrics: [
      { name: GOVERNANCE_MODE_UNRESOLVED_METRIC, value: 1, unit: "Count" },
    ],
    dimensions: { Reason: reason },
    properties: { environment: env, parameter: param },
  });
}

async function refresh(env: string): Promise<CacheEntry> {
  const previous = cache.get(env);

  const [enforceRes, effectiveAtRes] = await Promise.all([
    fetchOne(`/citadel/governance/enforce/${env}`),
    fetchOne(`/citadel/governance/effective_at/${env}`),
  ]);

  let degraded = false;

  // --- enforcement mode: last-known-good, else fail closed to 'strict'.
  let enforce: GovernanceEnforce;
  let goodEnforce = previous?.goodEnforce;
  if (enforceRes.status === "ok" && isValidEnforce(enforceRes.value)) {
    enforce = enforceRes.value;
    goodEnforce = enforceRes.value;
  } else {
    degraded = true;
    const reason = enforceRes.status === "ok" ? "invalid_value" : "ssm_error";
    enforce = goodEnforce ?? DEFAULT_ENFORCEMENT_MODE;
    console.warn(
      `governance-flag: enforcement mode unresolved (${reason}) for env="${env}"; using "${enforce}" (${goodEnforce ? "last-known-good" : "fail-closed default"}); retrying in ${FAILURE_RETRY_TTL_SECONDS}s.`,
    );
    emitGovernanceModeUnresolved(env, reason, "enforce");
  }

  // --- effective_at: absent means "no cutoff"; unreadable means "unresolved".
  let effectiveAt: string | null;
  let goodEffectiveAt = previous?.goodEffectiveAt;
  let effectiveAtFailure: "ssm_error" | "invalid_value" | null = null;
  if (effectiveAtRes.status === "not_found") {
    effectiveAt = null;
    goodEffectiveAt = null;
  } else if (effectiveAtRes.status === "ok") {
    const raw = effectiveAtRes.value;
    if (raw === null || raw === "" || raw === "__EMPTY__") {
      effectiveAt = null;
      goodEffectiveAt = null;
    } else if (isValidEffectiveAt(raw)) {
      effectiveAt = raw;
      goodEffectiveAt = raw;
    } else {
      effectiveAtFailure = "invalid_value";
      effectiveAt = null;
    }
  } else {
    effectiveAtFailure = "ssm_error";
    effectiveAt = null;
  }
  if (effectiveAtFailure) {
    degraded = true;
    effectiveAt =
      goodEffectiveAt !== undefined ? goodEffectiveAt : EFFECTIVE_AT_UNRESOLVED;
    console.warn(
      `governance-flag: effective_at unresolved (${effectiveAtFailure}) for env="${env}"; using ${goodEffectiveAt !== undefined ? "last-known-good" : "the unresolved sentinel (not grandfathered)"}; retrying in ${FAILURE_RETRY_TTL_SECONDS}s.`,
    );
    emitGovernanceModeUnresolved(env, effectiveAtFailure, "effective_at");
  }

  const entry: CacheEntry = {
    enforce,
    effectiveAt,
    loadedAt: Date.now(),
    degraded,
    goodEnforce,
    goodEffectiveAt,
  };
  cache.set(env, entry);
  return entry;
}

async function getOrRefresh(env: string): Promise<CacheEntry> {
  const existing = cache.get(env);
  if (existing) {
    const ttl = existing.degraded
      ? Math.min(cacheTtlMs(), FAILURE_RETRY_TTL_SECONDS * 1000)
      : cacheTtlMs();
    if (Date.now() - existing.loadedAt < ttl) return existing;
  }
  return refresh(env);
}

export async function getGovernanceEnforce(
  env: string,
): Promise<GovernanceEnforce> {
  return (await getOrRefresh(env)).enforce;
}

export async function getGovernanceEffectiveAt(
  env: string,
): Promise<string | null> {
  return (await getOrRefresh(env)).effectiveAt;
}

/** Test-only: reset the internal cache. Do not call from production code. */
export function __resetGovernanceFlagCacheForTest(): void {
  cache.clear();
  _client = null;
}
