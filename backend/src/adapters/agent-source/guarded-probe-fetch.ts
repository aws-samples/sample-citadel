/**
 * The fetch the EC2, ECS and EKS agent-source health checks use (CIT-860).
 *
 * The probe URL is caller-supplied: it comes from a `citadel:endpoint` tag or
 * from a load balancer name in the scanned account. A bare `fetch` would send a
 * request to whatever that text names, including loopback, a private address or
 * the instance metadata address. The default here is `safeFetch`: https only,
 * every DNS answer judged by the shared destination guard, the connection made
 * to the address that was judged, no redirect followed, and a time limit.
 *
 * The caller gets "Invalid endpoint" for a refused destination and learns
 * nothing of the reason.
 *
 * `fetchFn` is a test seam. Production never sets it.
 */
import {
  safeFetch,
  type DnsLookupFn,
  type SafeFetchTransport,
} from "../../utils/url-safety";

/** What a probe needs from a response. */
export interface ProbeResponse {
  ok: boolean;
  status: number;
}

export type ProbeFetchFn = (
  url: string,
  init: { method: string },
) => Promise<ProbeResponse>;

export interface GuardedProbeDeps {
  /** Test seam replacing the whole call. Omitted in production. */
  fetchFn?: ProbeFetchFn;
  /** Injectable DNS lookup for the default guarded fetch (test seam). */
  dnsLookup?: DnsLookupFn;
  /** Transport injected into the default safeFetch (test seam). */
  transport?: SafeFetchTransport;
}

/** Time limit of one health probe, connect to last byte. */
export const PROBE_TIMEOUT_MS = 5_000;

/** A probe reads the status line; it does not need a large body. */
export const PROBE_MAX_BODY_BYTES = 64 * 1024;

export function resolveProbeFetch(deps: GuardedProbeDeps): ProbeFetchFn {
  if (deps.fetchFn) return deps.fetchFn;
  return (url, init) =>
    safeFetch(url, init, {
      lookup: deps.dnsLookup,
      transport: deps.transport,
      timeoutMs: PROBE_TIMEOUT_MS,
      maxBodyBytes: PROBE_MAX_BODY_BYTES,
    });
}
