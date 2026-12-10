/**
 * Redaction for credential-bearing fields in objects destined for logs.
 *
 * AppSync passes the caller's bearer token to Lambda resolvers inside
 * `event.request.headers.authorization`. Logging a whole event therefore
 * writes a live JWT to CloudWatch. `redactAuth` returns a deep copy in which
 * credential-named keys are masked and any JWT-shaped string value is
 * replaced, so an event can be logged without leaking the caller's session.
 * A string that holds a JSON object or array (up to the shared unwrap bound,
 * see `redact-json-string.ts`) is unwrapped, redacted the same way and encoded
 * again; a value wrapped deeper is replaced whole.
 */

import { redactJsonEncodedString } from "./redact-json-string";

const REDACTED = "[REDACTED]";

// Compared after lower-casing and stripping `-`/`_`.
const SENSITIVE_KEYS = new Set([
  "authorization",
  "idtoken",
  "accesstoken",
  "refreshtoken",
  "jwt",
  "token",
  "cookie",
  "setcookie",
  "xapikey",
  "password",
  "secret",
  // Covers externalId, external_id and external-id after normalisation.
  "externalid",
]);

const JWT_RE = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const MAX_DEPTH = 12;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase().replace(/[-_]/g, ""));
}

function redactString(value: string): string {
  return value
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(JWT_RE, REDACTED);
}

function redactValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    // A string that holds a JSON document is unwrapped, redacted by key and
    // value, and encoded again; plain text only gets the token masks.
    return (
      redactJsonEncodedString(
        value,
        depth,
        (container, d) => redactValue(container, d, seen),
        REDACTED,
      ) ?? redactString(value)
    );
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      stack: value.stack ? redactString(value.stack) : undefined,
    };
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactValue(v, depth + 1, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k) ? REDACTED : redactValue(v, depth + 1, seen);
  }
  return out;
}

/** Deep-copy `value`, masking credential keys and JWT/Bearer-shaped strings. */
export function redactAuth<T = unknown>(value: T): T {
  return redactValue(value, 0, new WeakSet()) as T;
}

type LogFn = (message: string, ...args: unknown[]) => void;

function emit(
  sink: (...a: unknown[]) => void,
  message: string,
  args: unknown[],
): void {
  sink(redactString(String(message)), ...args.map((a) => redactAuth(a)));
}

/**
 * Console-compatible logger that passes every argument through `redactAuth`.
 * Resolvers that handle caller tokens should log through this instead of
 * `console` directly.
 */
export const redactingLogger: { info: LogFn; warn: LogFn; error: LogFn } = {
  info: (message, ...args) => emit(console.log, message, args),
  warn: (message, ...args) => emit(console.warn, message, args),
  error: (message, ...args) => emit(console.error, message, args),
};

export interface AppSyncEventSummary {
  fieldName: string | undefined;
  typeName: string | undefined;
  userId: string | undefined;
  org: string | undefined;
  argumentKeys: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Minimal, log-safe view of an AppSync resolver event: the field, the caller's
 * sub and organisation, and the NAMES of the arguments. Headers (the bearer
 * token), claims and argument values (which may hold credentials or user
 * content) are never included. Resolvers log this instead of the raw event.
 */
export function summarizeAppSyncEvent(event: unknown): AppSyncEventSummary {
  const e = asRecord(event);
  const info = asRecord(e.info);
  const identity = asRecord(e.identity);
  const claims = asRecord(identity.claims);
  return {
    fieldName: str(info.fieldName),
    typeName: str(info.parentTypeName),
    userId:
      str(identity.sub) ??
      str(claims.sub) ??
      str(identity.username) ??
      undefined,
    org:
      str(identity["custom:organization"]) ??
      str(claims["custom:organization"]),
    argumentKeys: Object.keys(asRecord(e.arguments)),
  };
}
