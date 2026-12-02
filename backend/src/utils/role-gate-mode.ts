/**
 * Role-gate enforcement mode reader.
 *
 * Reads the SSM parameter named by `ROLE_GATE_PARAMETER`
 * (`/citadel/authz/role-gate/<ENVIRONMENT>`), whose value is one of
 * 'permissive' | 'shadow' | 'strict'. The role gate fails closed (decision
 * f647f92d): a read error, a missing or out-of-allowlist value, or an unset
 * `ROLE_GATE_PARAMETER` resolves to 'strict', whatever an earlier read
 * returned, so a broken configuration path can never silently relax the gate.
 * The seed value ('shadow') is written by CDK only when the parameter is
 * absent, so a missing parameter is an operational fault, not a mode.
 *
 * Every unresolved read emits `RoleGateModeUnresolved` (namespace
 * `Citadel/Authz`, dimension `Reason` = ssm_error | invalid_value |
 * not_configured) and one structured `role_gate_mode_unresolved` log line.
 * Successful reads are cached for 300 s; an unresolved read is cached for 30 s
 * and retried after that, never per call.
 */
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { emitMetrics } from "./emf";

export type RoleGateMode = "permissive" | "shadow" | "strict";

/** Mode used whenever the parameter cannot be resolved (fail closed). */
export const UNRESOLVED_ROLE_GATE_MODE: RoleGateMode = "strict";
export const ROLE_GATE_CACHE_TTL_SECONDS = 300;
export const ROLE_GATE_FAILURE_RETRY_TTL_SECONDS = 30;
export const ROLE_GATE_METRIC_NAMESPACE = "Citadel/Authz";
export const ROLE_GATE_MODE_UNRESOLVED_METRIC = "RoleGateModeUnresolved";

interface CacheEntry {
  mode: RoleGateMode;
  loadedAt: number;
  degraded: boolean;
}

const cache = new Map<string, CacheEntry>();

let _client: SSMClient | null = null;
function ssm(): SSMClient {
  if (!_client) _client = new SSMClient({});
  return _client;
}

function isValidMode(v: string | undefined | null): v is RoleGateMode {
  return v === "permissive" || v === "shadow" || v === "strict";
}

type Reason = "ssm_error" | "invalid_value" | "not_configured";

function emitUnresolved(reason: Reason): void {
  emitMetrics({
    namespace: ROLE_GATE_METRIC_NAMESPACE,
    metrics: [
      { name: ROLE_GATE_MODE_UNRESOLVED_METRIC, value: 1, unit: "Count" },
    ],
    dimensions: { Reason: reason },
  });
}

async function refresh(name: string): Promise<CacheEntry> {
  let value: string | undefined;
  let failure: Reason | null = null;
  let errorMessage: string | undefined;

  if (!name) {
    failure = "not_configured";
  } else {
    try {
      const resp = await ssm().send(new GetParameterCommand({ Name: name }));
      value = resp.Parameter?.Value;
      if (!isValidMode(value)) failure = "invalid_value";
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      failure = "ssm_error";
    }
  }

  let entry: CacheEntry;
  if (!failure && isValidMode(value)) {
    entry = { mode: value, loadedAt: Date.now(), degraded: false };
  } else {
    const reason: Reason = failure ?? "invalid_value";
    console.warn(
      JSON.stringify({
        event: "role_gate_mode_unresolved",
        reason,
        parameter: name,
        mode: UNRESOLVED_ROLE_GATE_MODE,
        ...(errorMessage ? { error: errorMessage } : {}),
      }),
    );
    emitUnresolved(reason);
    entry = {
      mode: UNRESOLVED_ROLE_GATE_MODE,
      loadedAt: Date.now(),
      degraded: true,
    };
  }
  cache.set(name, entry);
  return entry;
}

export async function getRoleGateMode(): Promise<RoleGateMode> {
  const name = process.env.ROLE_GATE_PARAMETER ?? "";
  const existing = cache.get(name);
  if (existing) {
    const ttlSeconds = existing.degraded
      ? ROLE_GATE_FAILURE_RETRY_TTL_SECONDS
      : ROLE_GATE_CACHE_TTL_SECONDS;
    if (Date.now() - existing.loadedAt < ttlSeconds * 1000) {
      return existing.mode;
    }
  }
  return (await refresh(name)).mode;
}

/** Test-only: reset the internal cache. Do not call from production code. */
export function __resetRoleGateModeForTest(): void {
  cache.clear();
  _client = null;
}
