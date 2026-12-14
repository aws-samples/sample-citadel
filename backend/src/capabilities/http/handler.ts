/**
 * handler.ts — the cap-http capability (CIT-785).
 *
 * An agent asks for `{ endpoint, method?, path, query?, headers?, body? }`. The
 * endpoint is a name registered on the agent's own integration
 * (endpoints.ts); there is no field for a URL, a host or a port. In this
 * order, and each step refuses before the next one runs:
 *
 *   1. the request has only the keys above and well-formed values;
 *   2. the endpoint is registered and its registration is safe (https, a DNS
 *      name, no port, a secret of this organisation under cap-http/);
 *   3. the method is one the endpoint allows, and the path and query are plain;
 *   4. the host resolves to public addresses only (ip-guard.ts): one private,
 *      loopback, link-local (instance metadata) or reserved address in the
 *      answer refuses the call;
 *   5. the credential is read from Secrets Manager and goes into one header;
 *   6. the request is sent to the address that was checked (transport.ts), with
 *      a size cap and a time cap, and no redirect is followed: a 3xx answer is
 *      refused, not shown.
 *
 * Steps 1 to 4 make no AWS call and open no connection. Rate and daily caps
 * per integration are the framework's (broker.ts), set by HTTP_LIMITS.
 */
import {
  CapabilityError,
  type CapabilityContext,
  type CapabilityHandler,
} from "../broker";
import {
  ALLOWED_METHODS,
  buildOutboundPath,
  resolveEndpoint,
} from "./endpoints";
import { assertPublicAddresses, type ResolvedAddress } from "./ip-guard";
import { HTTP_CAPABILITY } from "./constants";
import type { HttpTransport } from "./transport";

export { HTTP_CAPABILITY };

/** Per integration. The framework applies both. */
export const HTTP_LIMITS = { perMinute: 60, perDay: 5000 } as const;

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const USER_AGENT = "citadel-cap-http/1";

const REQUEST_KEYS: ReadonlySet<string> = new Set([
  "endpoint",
  "method",
  "path",
  "query",
  "headers",
  "body",
]);
const METHODS_WITH_BODY: ReadonlySet<string> = new Set([
  "POST",
  "PUT",
  "PATCH",
]);
/** The only headers an agent may set; the broker owns the rest. */
const AGENT_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-language",
  "content-type",
]);
const MAX_AGENT_HEADER_VALUE = 256;
const MAX_CREDENTIAL_LENGTH = 4096;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;

/** What the broker takes from the account; replaced by fakes in tests. */
export interface HttpCapabilityDeps {
  /** Every address a name resolves to. Throws when it does not resolve. */
  resolveHost(host: string): Promise<ResolvedAddress[]>;
  /** The SecretString of a secret, or undefined when there is none. */
  readSecret(secretRef: string): Promise<string | undefined>;
  transport: HttpTransport;
}

const bad = (code = "invalid_request") => new CapabilityError(400, code);

function agentHeaders(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw bad();
  }
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = name.toLowerCase();
    if (!AGENT_HEADERS.has(key)) throw bad("header_not_allowed");
    if (
      typeof value !== "string" ||
      value.length > MAX_AGENT_HEADER_VALUE ||
      !PRINTABLE_ASCII_RE.test(value) ||
      Object.hasOwn(out, key)
    ) {
      throw bad();
    }
    out[key] = value;
  }
  return out;
}

function outboundBody(
  method: string,
  raw: unknown,
  headers: Record<string, string>,
): Buffer | undefined {
  if (raw === undefined) return undefined;
  if (!METHODS_WITH_BODY.has(method)) throw bad("body_not_allowed");
  if (typeof raw === "string") {
    headers["content-type"] ??= "text/plain; charset=utf-8";
    return Buffer.from(raw, "utf8");
  }
  if (raw !== null && typeof raw === "object") {
    headers["content-type"] ??= "application/json";
    return Buffer.from(JSON.stringify(raw), "utf8");
  }
  throw bad();
}

export function credentialOf(secretString: string | undefined): string {
  if (secretString === undefined) {
    throw new CapabilityError(502, "auth_secret_unavailable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(secretString);
  } catch {
    throw new CapabilityError(502, "auth_secret_invalid");
  }
  const value =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { value?: unknown }).value
      : undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_CREDENTIAL_LENGTH ||
    !PRINTABLE_ASCII_RE.test(value)
  ) {
    throw new CapabilityError(502, "auth_secret_invalid");
  }
  return value;
}

function headerValue(h: string | string[] | undefined): string | undefined {
  const v = Array.isArray(h) ? h[0] : h;
  return typeof v === "string" && v.length <= 512 ? v : undefined;
}

export function utf8OrNull(body: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return null;
  }
}

export function createHttpHandler(deps: HttpCapabilityDeps): CapabilityHandler {
  return async (ctx: CapabilityContext, request) => {
    // 1. the shape of the request
    for (const key of Object.keys(request)) {
      if (!REQUEST_KEYS.has(key)) throw bad();
    }
    const method = request.method === undefined ? "GET" : request.method;
    if (typeof method !== "string" || !ALLOWED_METHODS.includes(method)) {
      throw bad();
    }

    // 2. and 3. the endpoint, the method, the path
    const endpoint = resolveEndpoint(ctx.config, request.endpoint, ctx.orgId);
    if (!endpoint.methods.has(method)) {
      throw new CapabilityError(405, "method_not_allowed");
    }
    const path = buildOutboundPath(endpoint, request.path, request.query);
    const headers = agentHeaders(request.headers);
    const body = outboundBody(method, request.body, headers);

    // 4. where the host really is
    let answers: ResolvedAddress[];
    try {
      answers = await deps.resolveHost(endpoint.host);
    } catch {
      throw new CapabilityError(502, "dns_failed");
    }
    const target = assertPublicAddresses(answers);

    // 5. the credential
    const outHeaders: Record<string, string> = {
      ...headers,
      "user-agent": USER_AGENT,
    };
    if (endpoint.secretRef !== undefined) {
      let secretString: string | undefined;
      try {
        secretString = await deps.readSecret(endpoint.secretRef);
      } catch {
        throw new CapabilityError(502, "auth_secret_unavailable");
      }
      outHeaders[endpoint.authHeader] = credentialOf(secretString);
    }

    // 6. the request
    let response;
    try {
      response = await deps.transport({
        hostname: endpoint.host,
        address: target.address,
        family: target.family,
        method,
        path,
        headers: outHeaders,
        body,
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxResponseBytes: MAX_RESPONSE_BYTES,
      });
    } catch (err) {
      if (err instanceof CapabilityError) throw err;
      throw new CapabilityError(502, "upstream_unreachable");
    }
    if (response.status >= 300 && response.status < 400) {
      throw new CapabilityError(502, "redirect_refused");
    }

    const text = utf8OrNull(response.body);
    const shown: Record<string, string> = {};
    const named: [string, string][] = [
      ["contentType", "content-type"],
      ["etag", "etag"],
      ["lastModified", "last-modified"],
      ["retryAfter", "retry-after"],
    ];
    for (const [out, header] of named) {
      const v = headerValue(response.headers[header]);
      if (v !== undefined) shown[out] = v;
    }
    return {
      status: response.status,
      headers: shown,
      bodyEncoding: text === null ? "base64" : "utf8",
      body: text === null ? response.body.toString("base64") : text,
    };
  };
}
