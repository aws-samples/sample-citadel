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
 * dimension `Reason` = ssm_error | invalid_value | cutoff_missing) and logs a warning; the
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
 *   - ParameterNotFound, '' or '__EMPTY__' -> null (no cutoff yet; under
 *     permissive everyone is grandfathered, the legitimate pre-flip state.
 *     Under shadow/strict `decideGrandfathered` grandfathers nobody and
 *     `noteCutoffMissing` emits `GovernanceModeUnresolved{Reason=
 *     cutoff_missing}`; see is-grandfathered.ts).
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
 *
 * PER-ORGANISATION OVERRIDE (slice 1). An organisation row may carry
 * `enforcementMode` and `enforcementEffectiveAt` (set by the admin-only
 * `setOrganizationEnforcementMode` mutation). The override can only TIGHTEN
 * the deployment mode: `effectiveEnforcementMode` returns the stricter of
 * the two (permissive < shadow < strict), and
 * `effectiveGrandfatheringCutoff` returns the earliest non-null cutoff.
 * `resolveEnforcementModeForOrg` / `resolveEnforcementModeForOrgName` /
 * `resolveEffectiveAtForOrg` read the org row through a 60 s per-org cache.
 * ANY failure reading the org (missing table env, DynamoDB error, missing
 * or non-org row, out-of-allowlist value) yields the deployment value, the
 * floor, so an org read can never weaken enforcement. A failed read is
 * retried after FAILURE_RETRY_TTL_SECONDS. Mirrors
 * `effective_enforcement_mode` / `effective_grandfathering_cutoff` in
 * arbiter/governance/hierarchy.py; both are pinned to
 * backend/test/fixtures/governance-org-mode-parity.json.
 */

import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { emitMetrics } from "./emf";
import { CUTOFF_MISSING, EFFECTIVE_AT_UNRESOLVED } from "./is-grandfathered";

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
  reason: "ssm_error" | "invalid_value" | typeof CUTOFF_MISSING,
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

const cutoffMissingEmittedAt: Map<string, number> = new Map();

/**
 * Emit `GovernanceModeUnresolved{Reason=cutoff_missing}` for a caller whose
 * grandfathering decision was forced by a missing cutoff (shadow/strict with
 * an absent, "__EMPTY__" or unparseable `effective_at`; G27). Throttled to
 * once per `FAILURE_RETRY_TTL_SECONDS` per env, like the Python emitter in
 * arbiter/governance/hierarchy.py (`_note_cutoff_missing`), so a deployment
 * that stays in this state pages without one datapoint per request. Never
 * throws.
 */
export function noteCutoffMissing(env: string): void {
  const now = Date.now();
  const last = cutoffMissingEmittedAt.get(env);
  if (last !== undefined && now - last < FAILURE_RETRY_TTL_SECONDS * 1000) {
    return;
  }
  cutoffMissingEmittedAt.set(env, now);
  console.warn(
    `governance-flag: cutoff missing for env="${env}": effective_at is absent, "__EMPTY__" or unparseable, so no project is grandfathered until it is stamped (run setGovernanceMode or put effective_at).`,
  );
  emitGovernanceModeUnresolved(env, CUTOFF_MISSING, "effective_at");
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

// ---------------------------------------------------------------------------
// Per-organisation override (can only tighten the deployment mode)
// ---------------------------------------------------------------------------

const ENFORCE_RANK: Record<GovernanceEnforce, number> = {
  permissive: 0,
  shadow: 1,
  strict: 2,
};

/** Retry delay after a failed org read; same floor as the SSM failure retry. */
export const ORG_FAILURE_RETRY_TTL_SECONDS = FAILURE_RETRY_TTL_SECONDS;

/**
 * The stricter of the deployment mode and an org override
 * (permissive < shadow < strict). A null, undefined or out-of-allowlist
 * override leaves the deployment mode unchanged. Pure; no I/O.
 */
export function effectiveEnforcementMode(
  deployment: GovernanceEnforce,
  orgOverride: string | null | undefined,
): GovernanceEnforce {
  if (!isValidEnforce(orgOverride ?? null)) return deployment;
  const override = orgOverride as GovernanceEnforce;
  return ENFORCE_RANK[override] > ENFORCE_RANK[deployment]
    ? override
    : deployment;
}

const ISO_CUTOFF_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isIsoCutoff(v: string | null | undefined): v is string {
  return (
    typeof v === "string" &&
    ISO_CUTOFF_RE.test(v) &&
    !Number.isNaN(Date.parse(v))
  );
}

/**
 * The effective grandfathering cutoff: the earliest non-null of the
 * deployment and org cutoffs. An earlier cutoff grandfathers fewer
 * subjects, so the org can only tighten. An empty or malformed org cutoff
 * counts as null. An unresolved deployment cutoff stays unresolved (an
 * unreadable cutoff never grandfathers everyone). Pure; no I/O.
 */
export function effectiveGrandfatheringCutoff(
  deployment: string | null,
  orgCutoff: string | null | undefined,
): string | null {
  if (deployment === EFFECTIVE_AT_UNRESOLVED) return deployment;
  const dep = deployment === "" ? null : deployment;
  const org = isIsoCutoff(orgCutoff) ? orgCutoff : null;
  if (dep === null) return org;
  if (org === null) return dep;
  return Date.parse(org) < Date.parse(dep) ? org : dep;
}

interface OrgOverrideEntry {
  mode: GovernanceEnforce | null;
  effectiveAt: string | null;
  loadedAt: number;
  /** True when the org read failed; the entry then holds no override. */
  failed: boolean;
}

const orgCache: Map<string, OrgOverrideEntry> = new Map();

let _doc: DynamoDBDocumentClient | null = null;
function orgDoc(): DynamoDBDocumentClient {
  if (!_doc) _doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return _doc;
}

function orgEntry(
  mode: GovernanceEnforce | null,
  effectiveAt: string | null,
  failed: boolean,
): OrgOverrideEntry {
  return { mode, effectiveAt, loadedAt: Date.now(), failed };
}

async function readOrgRow(
  orgId: string,
): Promise<Record<string, unknown> | undefined> {
  const table = process.env.ORGANIZATIONS_TABLE;
  if (!table) throw new Error("ORGANIZATIONS_TABLE is not set");
  const resp = await orgDoc().send(
    new GetCommand({ TableName: table, Key: { orgId } }),
  );
  return resp.Item as Record<string, unknown> | undefined;
}

async function loadOrgOverride(orgId: string): Promise<OrgOverrideEntry> {
  try {
    const item = await readOrgRow(orgId);
    // A reservation, tombstone or policy row shares the table but is not an
    // organisation row: it never carries an override.
    if (!item || item.itemType !== undefined) {
      return orgEntry(null, null, false);
    }
    const mode = isValidEnforce((item.enforcementMode as string) ?? null)
      ? (item.enforcementMode as GovernanceEnforce)
      : null;
    const at = item.enforcementEffectiveAt;
    return orgEntry(
      mode,
      isIsoCutoff(at as string) ? (at as string) : null,
      false,
    );
  } catch (err) {
    console.warn(
      `governance-flag: org override read failed for org="${orgId}"; using the deployment value; retrying in ${ORG_FAILURE_RETRY_TTL_SECONDS}s.`,
      err,
    );
    return orgEntry(null, null, true);
  }
}

async function loadOrgOverrideByName(name: string): Promise<OrgOverrideEntry> {
  try {
    const reservation = (await readOrgRow(`NAME#${name}`)) as
      { itemType?: string; reservedOrgId?: unknown } | undefined;
    // A tombstoned or unknown name has no live organisation.
    if (
      reservation?.itemType !== "name_reservation" ||
      typeof reservation.reservedOrgId !== "string" ||
      reservation.reservedOrgId === ""
    ) {
      return orgEntry(null, null, false);
    }
    return await getOrgOverride(reservation.reservedOrgId);
  } catch (err) {
    console.warn(
      `governance-flag: org name lookup failed for name="${name}"; using the deployment value; retrying in ${ORG_FAILURE_RETRY_TTL_SECONDS}s.`,
      err,
    );
    return orgEntry(null, null, true);
  }
}

async function cachedOrgOverride(
  key: string,
  load: () => Promise<OrgOverrideEntry>,
): Promise<OrgOverrideEntry> {
  const existing = orgCache.get(key);
  if (existing) {
    const ttl = existing.failed
      ? Math.min(cacheTtlMs(), ORG_FAILURE_RETRY_TTL_SECONDS * 1000)
      : cacheTtlMs();
    if (Date.now() - existing.loadedAt < ttl) return existing;
  }
  const fresh = await load();
  orgCache.set(key, fresh);
  return fresh;
}

function getOrgOverride(orgId: string): Promise<OrgOverrideEntry> {
  return cachedOrgOverride(`id:${orgId}`, () => loadOrgOverride(orgId));
}

function defaultEnv(): string {
  return process.env.ENVIRONMENT || "unknown";
}

/**
 * Enforcement mode for the organisation with this UUID: the stricter of the
 * deployment mode and the org's override. Never throws on an org read
 * failure (yields the deployment mode).
 */
export async function resolveEnforcementModeForOrg(
  orgId: string,
  env: string = defaultEnv(),
): Promise<GovernanceEnforce> {
  const deployment = await getGovernanceEnforce(env);
  // Nothing can tighten strict, so skip the org read.
  if (deployment === "strict") return deployment;
  const entry = await getOrgOverride(orgId);
  return effectiveEnforcementMode(deployment, entry.mode);
}

/**
 * Same as `resolveEnforcementModeForOrg` for callers that hold the org NAME
 * (the `custom:organization` claim, the tenancy key). The name is mapped to
 * the org UUID through its `NAME#<name>` reservation row.
 */
export async function resolveEnforcementModeForOrgName(
  orgName: string,
  env: string = defaultEnv(),
): Promise<GovernanceEnforce> {
  const deployment = await getGovernanceEnforce(env);
  if (deployment === "strict") return deployment;
  const entry = await cachedOrgOverride(`name:${orgName}`, () =>
    loadOrgOverrideByName(orgName),
  );
  return effectiveEnforcementMode(deployment, entry.mode);
}

/**
 * Grandfathering cutoff for the organisation with this UUID: the earliest
 * non-null of the deployment and org cutoffs.
 */
export async function resolveEffectiveAtForOrg(
  orgId: string,
  env: string = defaultEnv(),
): Promise<string | null> {
  const deployment = await getGovernanceEffectiveAt(env);
  const entry = await getOrgOverride(orgId);
  return effectiveGrandfatheringCutoff(deployment, entry.effectiveAt);
}

/**
 * Same as `resolveEffectiveAtForOrg` for callers that hold the org NAME.
 * Reuses the cached name lookup of `resolveEnforcementModeForOrgName`.
 */
export async function resolveEffectiveAtForOrgName(
  orgName: string,
  env: string = defaultEnv(),
): Promise<string | null> {
  const deployment = await getGovernanceEffectiveAt(env);
  const entry = await cachedOrgOverride(`name:${orgName}`, () =>
    loadOrgOverrideByName(orgName),
  );
  return effectiveGrandfatheringCutoff(deployment, entry.effectiveAt);
}

/** Test-only: reset the internal cache. Do not call from production code. */
export function __resetGovernanceFlagCacheForTest(): void {
  cache.clear();
  cutoffMissingEmittedAt.clear();
  orgCache.clear();
  _client = null;
  _doc = null;
}
