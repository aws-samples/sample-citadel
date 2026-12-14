/**
 * Separation-of-duties enforcement mode reader (CIT-697).
 *
 * Reads the SSM parameter named by `SEPARATION_OF_DUTIES_PARAMETER`
 * (`/citadel/governance/separation-of-duties/<ENVIRONMENT>`), whose value is
 * one of 'permissive' | 'shadow' | 'strict'. It stages the rule that the
 * requester of an execution specification, and the author of a release
 * promoted under strict governance, may not approve it
 * (utils/separation-of-duties.ts). It is deliberately separate from
 * `/citadel/governance/enforce/<env>`: dev's enforce mode is already strict,
 * so reusing it would turn the rule on at once.
 *
 * The rule fails closed, as the role gate does: a read error, a missing or
 * out-of-allowlist value, or an unset `SEPARATION_OF_DUTIES_PARAMETER`
 * resolves to 'strict', whatever an earlier read returned. The seed value is
 * written by CDK only when the parameter is absent, so a missing parameter is
 * an operational fault, not a mode.
 *
 * Every unresolved read emits `SeparationOfDutiesModeUnresolved` (namespace
 * `Citadel/Authz`, dimension `Reason` = ssm_error | invalid_value |
 * not_configured) and one structured `separation_of_duties_mode_unresolved`
 * log line. Good reads are cached for 300 s; an unresolved read is cached for
 * 30 s and retried after that, never per call. Same shape as
 * utils/role-gate-mode.ts.
 */
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { emitMetrics } from "./emf";
import {
  METRIC_NAMESPACE_AUTHZ,
  METRIC_SEPARATION_OF_DUTIES_MODE_UNRESOLVED,
} from "./metrics-constants";

export type SeparationOfDutiesMode = "permissive" | "shadow" | "strict";

/** Mode used whenever the parameter cannot be resolved (fail closed). */
export const UNRESOLVED_SEPARATION_OF_DUTIES_MODE: SeparationOfDutiesMode =
  "strict";
export const SEPARATION_OF_DUTIES_CACHE_TTL_SECONDS = 300;
export const SEPARATION_OF_DUTIES_FAILURE_RETRY_TTL_SECONDS = 30;

interface CacheEntry {
  mode: SeparationOfDutiesMode;
  loadedAt: number;
  degraded: boolean;
}

const cache = new Map<string, CacheEntry>();

let _client: SSMClient | null = null;
function ssm(): SSMClient {
  if (!_client) _client = new SSMClient({});
  return _client;
}

function isValidMode(
  v: string | undefined | null,
): v is SeparationOfDutiesMode {
  return v === "permissive" || v === "shadow" || v === "strict";
}

type Reason = "ssm_error" | "invalid_value" | "not_configured";

function emitUnresolved(reason: Reason): void {
  emitMetrics({
    namespace: METRIC_NAMESPACE_AUTHZ,
    metrics: [
      {
        name: METRIC_SEPARATION_OF_DUTIES_MODE_UNRESOLVED,
        value: 1,
        unit: "Count",
      },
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
        event: "separation_of_duties_mode_unresolved",
        reason,
        parameter: name,
        mode: UNRESOLVED_SEPARATION_OF_DUTIES_MODE,
        ...(errorMessage ? { error: errorMessage } : {}),
      }),
    );
    emitUnresolved(reason);
    entry = {
      mode: UNRESOLVED_SEPARATION_OF_DUTIES_MODE,
      loadedAt: Date.now(),
      degraded: true,
    };
  }
  cache.set(name, entry);
  return entry;
}

export async function getSeparationOfDutiesMode(): Promise<SeparationOfDutiesMode> {
  const name = process.env.SEPARATION_OF_DUTIES_PARAMETER ?? "";
  const existing = cache.get(name);
  if (existing) {
    const ttlSeconds = existing.degraded
      ? SEPARATION_OF_DUTIES_FAILURE_RETRY_TTL_SECONDS
      : SEPARATION_OF_DUTIES_CACHE_TTL_SECONDS;
    if (Date.now() - existing.loadedAt < ttlSeconds * 1000) {
      return existing.mode;
    }
  }
  return (await refresh(name)).mode;
}

/** Test-only: reset the internal cache. Do not call from production code. */
export function __resetSeparationOfDutiesModeForTest(): void {
  cache.clear();
  _client = null;
}
