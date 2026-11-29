/**
 * BACKEND-ONLY best-effort reachability probe for imported-agent endpoints
 * (US-IMP-017b).
 *
 * The import-resolver Lambda runs OUTSIDE any customer VPC, so it can only
 * verify PUBLIC endpoints. A private / cross-account target is therefore
 * classified 'unverifiable_private' with an honest note (NOT falsely
 * 'unreachable') — a peered-VPC prober is a deferred add-on. The probe:
 *   - is BEST-EFFORT: it NEVER throws and always returns a classified result;
 *   - is BOUNDED by a request timeout so a hanging endpoint cannot stall the
 *     Lambda;
 *   - issues a plain unauthenticated GET through the SSRF-safe fetch (HTTPS
 *     only, every resolved address must be public, connection pinned to the
 *     validated address, redirects refused) and NEVER returns or logs the
 *     response body, so no body/secret is ever exfiltrated.
 */
import {
  classifyIp,
  resolveAndPin,
  safeFetch,
  UrlRejectedError,
} from "./url-safety";
import type { DnsLookupFn, SafeFetchTransport } from "./url-safety";

/** How a probed endpoint was classified. */
export type ReachabilityClassification =
  "reachable" | "unreachable" | "unverifiable_private" | "no_endpoint";

/** Whether an endpoint host is reachable from this (non-VPC) Lambda. */
export type EndpointHostClass = "public" | "private";

/** Result of a best-effort reachability probe. Never thrown — always returned. */
export interface ReachabilityResult {
  reachable: boolean;
  classification: ReachabilityClassification;
  detail?: string;
}

/** Options for {@link probeReachability}. `lookup`/`transport` are test seams. */
export interface ProbeReachabilityOptions {
  /** Request timeout in ms (default 5000). */
  timeoutMs?: number;
  /** Injectable DNS lookup used to validate the resolved addresses. */
  lookup?: DnsLookupFn;
  /** Injectable transport for the SSRF-safe fetch. */
  transport?: SafeFetchTransport;
}

const DEFAULT_TIMEOUT_MS = 5000;
/** The probe never reads the body; a small cap bounds buffering. */
const MAX_BODY_BYTES = 65_536;

const PLAIN_HTTP_DETAIL = "plain-HTTP endpoint not probed";
const BODY_CAP_DETAIL = "response body exceeds max size";

const PRIVATE_DETAIL =
  "endpoint resolves to a private/internal host; not reachable from the " +
  "non-VPC import Lambda — needs VPC peering/PrivateLink (out of scope)";

/**
 * Classifies an endpoint's host as 'private' (unreachable-and-unverifiable from
 * this non-VPC Lambda) or 'public'. Private covers:
 *   - every non-public IP literal (IPv4 and IPv6): RFC1918, loopback,
 *     link-local (incl. the EC2 IMDS address), 0/8, 100.64/10, multicast and
 *     reserved ranges, IPv6 ULA / link-local / unspecified / IPv4-mapped
 *   - the `localhost`/`::1` names
 *   - internal DNS suffixes: `.internal`, `.local`, `.localhost`
 *   - AWS internal ALB/NLB DNS: `internal-*.<...>.elb.amazonaws.com`
 *
 * Unparseable input cannot be proven private, so it defaults to 'public'
 * ({@link probeReachability} validates the URL separately before classifying).
 */
export function classifyEndpointHost(url: string): EndpointHostClass {
  const host = extractHostname(url);
  if (!host) return "public";

  // Strip IPv6 brackets and lowercase for suffix/name comparisons.
  const h = host.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();

  // Loopback / internal DNS names + suffixes.
  if (
    h === "localhost" ||
    h === "::1" ||
    h.endsWith(".localhost") ||
    h.endsWith(".internal") ||
    h.endsWith(".local")
  ) {
    return "private";
  }

  // AWS internal ALB/NLB DNS (e.g. internal-foo-123.us-east-1.elb.amazonaws.com).
  if (h.startsWith("internal-") && h.endsWith(".elb.amazonaws.com")) {
    return "private";
  }

  // Any non-public IP literal (IPv4 or IPv6). Non-IP hostnames classify as
  // public here; their resolved addresses are checked by resolveAndPin().
  if (classifyIp(h) !== "public") return "private";

  return "public";
}

/**
 * Best-effort reachability probe. Classification rules:
 *   - no / invalid / non-http(s) endpoint → 'no_endpoint' (no fetch);
 *   - private/internal host, plain http://, or a hostname resolving to any
 *     non-public address → 'unverifiable_private' (no request — honest, not a
 *     false 'unreachable');
 *   - public host → bounded GET via safeFetch: ANY HTTP response (even non-2xx)
 *     → 'reachable'; a network error, a refused redirect or the timeout →
 *     'unreachable'.
 *
 * NEVER throws (a rejection/timeout is caught and classified). NEVER returns
 * the response body.
 */
export async function probeReachability(
  url: string | undefined,
  options: ProbeReachabilityOptions = {},
): Promise<ReachabilityResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // 1. No / invalid / non-http(s) endpoint → nothing to probe.
  const parsed = parseHttpUrl(url);
  if (!parsed) {
    return {
      reachable: false,
      classification: "no_endpoint",
      detail: "no HTTP(S) endpoint to probe",
    };
  }

  // 2. Private / internal host → unverifiable from this non-VPC Lambda. Do NOT
  //    fetch a private host blindly (it would falsely read as 'unreachable').
  if (classifyEndpointHost(parsed.href) === "private") {
    return {
      reachable: false,
      classification: "unverifiable_private",
      detail: PRIVATE_DETAIL,
    };
  }

  // 3. Plain HTTP is never probed: the SSRF-safe fetch is HTTPS-only.
  if (parsed.protocol === "http:") {
    return {
      reachable: false,
      classification: "unverifiable_private",
      detail: PLAIN_HTTP_DETAIL,
    };
  }

  // 4. Every resolved address must be public. A hostname that resolves to a
  //    private/loopback/link-local address cannot be verified from here.
  try {
    await resolveAndPin(parsed, { lookup: options.lookup });
  } catch (err) {
    if (err instanceof UrlRejectedError) {
      return {
        reachable: false,
        classification: "unverifiable_private",
        detail: PRIVATE_DETAIL,
      };
    }
    return {
      reachable: false,
      classification: "unreachable",
      detail: errMessage(err),
    };
  }

  // 5. Public host → bounded GET. Any HTTP response means the host is
  //    reachable; a network error, refused redirect or timeout means it is not.
  try {
    const res = await safeFetch(
      parsed.href,
      { method: "GET" },
      {
        lookup: options.lookup,
        transport: options.transport,
        timeoutMs,
        maxBodyBytes: MAX_BODY_BYTES,
      },
    );
    // Only the status line is inspected — the body is never returned.
    return {
      reachable: true,
      classification: "reachable",
      detail: `HTTP ${res.status}`,
    };
  } catch (err) {
    // A body larger than the cap still proves a response arrived.
    if (rejectionDetail(err) === BODY_CAP_DETAIL) {
      return {
        reachable: true,
        classification: "reachable",
        detail: "HTTP response received (body not read)",
      };
    }
    return {
      reachable: false,
      classification: "unreachable",
      detail: errMessage(err),
    };
  }
}

// --- helpers ---------------------------------------------------------------

/** Parse an http(s) URL; undefined for empty/invalid/non-http(s) input. */
function parseHttpUrl(url: string | undefined): URL | undefined {
  if (typeof url !== "string" || url.trim() === "") return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    return undefined;
  return parsed;
}

/**
 * Extract a hostname from a URL string, tolerating a scheme-less host so the
 * classifier can be called directly with a bare host. Undefined when neither
 * parse succeeds.
 */
function extractHostname(url: string): string | undefined {
  if (typeof url !== "string" || url.trim() === "") return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    try {
      return new URL(`http://${url}`).hostname;
    } catch {
      return undefined;
    }
  }
}

/** Internal detail carried by a {@link UrlRejectedError}, if any. */
function rejectionDetail(err: unknown): string | undefined {
  if (!(err instanceof UrlRejectedError)) return undefined;
  const detail = (err as unknown as Record<string, unknown>)["_detail"];
  return typeof detail === "string" ? detail : undefined;
}

/** Network/timeout error → a short, secret-free detail string. */
function errMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "AbortError") return "request timed out";
    return err.message;
  }
  return String(err);
}
