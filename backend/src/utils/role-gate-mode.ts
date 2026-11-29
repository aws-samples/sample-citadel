/**
 * Role-gate enforcement mode reader.
 *
 * Reads the SSM parameter named by `ROLE_GATE_PARAMETER`
 * (`/citadel/authz/role-gate/<ENVIRONMENT>`), whose value is one of
 * 'permissive' | 'shadow' | 'strict'. This is deliberately NOT the
 * governance flag: the role gate is a new control that must observe before it
 * enforces, so an unresolved read falls back to the last-known-good value or
 * 'shadow' (never 'strict'). Strict applies only when the parameter says so.
 *
 * Every unresolved read emits `RoleGateModeUnresolved` (namespace
 * `Citadel/Authz`, dimension `Reason` = ssm_error | invalid_value |
 * not_configured). Successful reads are cached for 300 s; an unresolved read
 * is retried after 30 s.
 */
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { emitMetrics } from "./emf";

export type RoleGateMode = "permissive" | "shadow" | "strict";

export const DEFAULT_ROLE_GATE_MODE: RoleGateMode = "shadow";
export const ROLE_GATE_CACHE_TTL_SECONDS = 300;
export const ROLE_GATE_FAILURE_RETRY_TTL_SECONDS = 30;
export const ROLE_GATE_METRIC_NAMESPACE = "Citadel/Authz";
export const ROLE_GATE_MODE_UNRESOLVED_METRIC = "RoleGateModeUnresolved";

interface CacheEntry {
  mode: RoleGateMode;
  loadedAt: number;
  degraded: boolean;
  /** Last value from a SUCCESSFUL read (never a fallback). */
  good?: RoleGateMode;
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
  const previous = cache.get(name);
  let value: string | undefined;
  let failure: Reason | null = null;

  if (!name) {
    failure = "not_configured";
  } else {
    try {
      const resp = await ssm().send(new GetParameterCommand({ Name: name }));
      value = resp.Parameter?.Value;
      if (!isValidMode(value)) failure = "invalid_value";
    } catch (err) {
      console.warn(`role-gate-mode: SSM read failed for "${name}":`, err);
      failure = "ssm_error";
    }
  }

  let entry: CacheEntry;
  if (!failure && isValidMode(value)) {
    entry = {
      mode: value,
      loadedAt: Date.now(),
      degraded: false,
      good: value,
    };
  } else {
    const good = previous?.good;
    const mode = good ?? DEFAULT_ROLE_GATE_MODE;
    console.warn(
      `role-gate-mode: mode unresolved (${failure}); using "${mode}" (${good ? "last-known-good" : "default"}).`,
    );
    emitUnresolved(failure ?? "invalid_value");
    entry = { mode, loadedAt: Date.now(), degraded: true, good };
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
