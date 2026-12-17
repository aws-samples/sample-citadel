/**
 * The data-store egress allowlist (CIT-858), read from the environment at synth
 * time. An invalid value fails the synth, like the ledger settings: a silent
 * default on a network-egress setting would hide a typo until a connection test
 * for a private database fails, or worse, until it admits the wrong range.
 *
 *   DATASTORE_EGRESS_ALLOWLIST   JSON array, default empty (public destinations only)
 *
 * Each entry is `{"host": "db.corp.example", "ports": [5432]}` (an exact DNS
 * name) or `{"cidr": "10.20.0.0/24", "ports": [5432, 6379]}` (a prefix). An entry
 * admits a destination that is in RFC 1918, 100.64.0.0/10 or fc00::/7 (minus
 * fd00:ec2::254) on a listed port, and nothing else: loopback, link-local and
 * instance metadata, multicast and the other special-purpose ranges are never
 * admitted. The grammar and the checks are in `src/utils/destination-guard.ts`,
 * which the Lambda reads at run time. See docs/DATASTORES_INTEGRATIONS.md.
 *
 * The setting is an environment variable of the two functions that run the
 * data-store connection tests, the data store resolver (BackendStack) and the
 * health monitor (ServicesStack), through `datastoreEgressEnv()`. A tenant
 * cannot set it.
 */
import {
  EGRESS_ALLOWLIST_ENV,
  parseEgressAllowlist,
} from "../src/utils/destination-guard";

/**
 * The environment entry of a connection-test function. Spread it into the
 * function's `environment`. Unset or empty gives `[]`.
 */
export function datastoreEgressEnv(
  env: Record<string, string | undefined> = process.env,
): { DATASTORE_EGRESS_ALLOWLIST: string } {
  const raw = env[EGRESS_ALLOWLIST_ENV];
  const parsed = parseEgressAllowlist(raw);
  if (parsed.error !== undefined) {
    throw new Error(
      `${EGRESS_ALLOWLIST_ENV} is invalid: ${parsed.error}. Expected a JSON ` +
        `array of {"host": "<dns name>", "ports": [<1-65535>]} or ` +
        `{"cidr": "<address>/<bits>", "ports": [<1-65535>]} entries, at most ` +
        `100 entries and 2000 characters; unset it for public destinations only.`,
    );
  }
  return {
    DATASTORE_EGRESS_ALLOWLIST:
      raw === undefined || raw.trim() === "" ? "[]" : raw.trim(),
  };
}
