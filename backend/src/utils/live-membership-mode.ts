/**
 * Live-membership enforcement mode reader (CIT-463).
 *
 * Reads the SSM parameter named by `LIVE_MEMBERSHIP_PARAMETER`
 * (`/citadel/authz/live-membership/<ENVIRONMENT>`), whose value is one of
 * 'permissive' | 'shadow' | 'strict'. It governs the privileged-resolver
 * check (utils/live-authz.ts) and which role the role gate judges, the
 * token's claim or the live role on the membership row (utils/write-gate.ts,
 * CIT-551). The subscription authorizer is always strict and never reads it. It is deliberately separate from the role-gate
 * parameter so the two rollouts flip independently.
 *
 * An unresolved read falls back to the last-known-good value or 'shadow'
 * (never 'strict'), and emits `LiveMembershipModeUnresolved` (namespace
 * `Citadel/Authz`, dimension `Reason` = ssm_error | invalid_value |
 * not_configured). Good reads are cached for 300 s; an unresolved read is
 * retried after 30 s. Same shape as utils/role-gate-mode.ts.
 */
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { emitMetrics } from "./emf";

export type LiveMembershipMode = "permissive" | "shadow" | "strict";

export const DEFAULT_LIVE_MEMBERSHIP_MODE: LiveMembershipMode = "shadow";
export const LIVE_MEMBERSHIP_CACHE_TTL_SECONDS = 300;
export const LIVE_MEMBERSHIP_FAILURE_RETRY_TTL_SECONDS = 30;
export const LIVE_MEMBERSHIP_METRIC_NAMESPACE = "Citadel/Authz";
export const LIVE_MEMBERSHIP_MODE_UNRESOLVED_METRIC =
  "LiveMembershipModeUnresolved";

interface CacheEntry {
  mode: LiveMembershipMode;
  loadedAt: number;
  degraded: boolean;
  /** Last value from a SUCCESSFUL read (never a fallback). */
  good?: LiveMembershipMode;
}

const cache = new Map<string, CacheEntry>();

let _client: SSMClient | null = null;
function ssm(): SSMClient {
  if (!_client) _client = new SSMClient({});
  return _client;
}

function isValidMode(v: string | undefined | null): v is LiveMembershipMode {
  return v === "permissive" || v === "shadow" || v === "strict";
}

type Reason = "ssm_error" | "invalid_value" | "not_configured";

function emitUnresolved(reason: Reason): void {
  emitMetrics({
    namespace: LIVE_MEMBERSHIP_METRIC_NAMESPACE,
    metrics: [
      {
        name: LIVE_MEMBERSHIP_MODE_UNRESOLVED_METRIC,
        value: 1,
        unit: "Count",
      },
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
      console.warn(`live-membership-mode: SSM read failed for "${name}":`, err);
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
    const mode = good ?? DEFAULT_LIVE_MEMBERSHIP_MODE;
    console.warn(
      `live-membership-mode: mode unresolved (${failure}); using "${mode}" (${good ? "last-known-good" : "default"}).`,
    );
    emitUnresolved(failure ?? "invalid_value");
    entry = { mode, loadedAt: Date.now(), degraded: true, good };
  }
  cache.set(name, entry);
  return entry;
}

export async function getLiveMembershipMode(): Promise<LiveMembershipMode> {
  const name = process.env.LIVE_MEMBERSHIP_PARAMETER ?? "";
  const existing = cache.get(name);
  if (existing) {
    const ttlSeconds = existing.degraded
      ? LIVE_MEMBERSHIP_FAILURE_RETRY_TTL_SECONDS
      : LIVE_MEMBERSHIP_CACHE_TTL_SECONDS;
    if (Date.now() - existing.loadedAt < ttlSeconds * 1000) {
      return existing.mode;
    }
  }
  return (await refresh(name)).mode;
}

/** Test-only: reset the internal cache. Do not call from production code. */
export function __resetLiveMembershipModeForTest(): void {
  cache.clear();
  _client = null;
}
