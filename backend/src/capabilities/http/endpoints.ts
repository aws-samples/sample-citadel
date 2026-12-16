/**
 * endpoints.ts — the endpoints registered on an integration, and the path an
 * agent may ask for on one of them (CIT-785).
 *
 * The operator registers endpoints in the integration's configuration:
 *
 *   config.endpoints = {
 *     "<name>": {
 *       baseUrl:    "https://api.example.com/v1",   // https, host and base path
 *       methods:    ["GET", "POST"],
 *       secretArn:  "arn:aws:secretsmanager:<region>:<account>:secret:/citadel/integrations/<org>/cap-http/<name>-XXXXXX",
 *       authHeader: "Authorization"                  // optional, this is the default
 *     }
 *   }
 *
 * The agent passes an endpoint name and a path. It never passes a URL, a host,
 * a port or a scheme, so the request can only go where the operator said. Every
 * registration is validated again on each call, whatever wrote it: the
 * configuration is data, not a promise. Anything unsafe is refused, and the
 * refusal happens before any DNS lookup, any AWS call and any request.
 *
 * Text is checked as written, not as a URL parser would normalise it: a parser
 * folds `%2e%2e`, `\` and decimal or hex hosts into other forms, which is how a
 * check on the normalised text gets bypassed.
 */
import { CapabilityError } from "../broker";
import { assertSecretRefInOrgNamespace } from "../../utils/secret-ref-safety";

export const ALLOWED_METHODS: readonly string[] = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
];

export const ENDPOINT_NAME_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const DEFAULT_AUTH_HEADER = "Authorization";
const MAX_PATH_LENGTH = 1024;
const MAX_QUERY_PARAMS = 32;
const MAX_QUERY_KEY_LENGTH = 64;
const MAX_QUERY_VALUE_LENGTH = 512;

/** `https://<host><path>`: no port, credentials, query, fragment or backslash. */
const BASE_URL_RE = /^https:\/\/([A-Za-z0-9.-]{1,253})(\/[^?#\\\s]*)?$/;
/** Dotted labels that end in an alphabetic label: no IP literal fits this. */
const HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const PATH_CHARS_RE = /^[A-Za-z0-9\-._~!$&'()*+,=:@%/]*$/;
const AUTH_HEADER_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const QUERY_KEY_RE = /^[A-Za-z0-9_.[\]-]{1,64}$/;
const SECRET_ARN_RE =
  /^arn:aws[a-z-]*:secretsmanager:([a-z0-9-]+):(\d{12}):secret:(\/citadel\/integrations\/[A-Za-z0-9/_+=.@-]+)$/;

/** Headers an operator may not use for the credential: the request's own framing and identity. */
const FORBIDDEN_AUTH_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "content-type",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "cookie",
  "set-cookie",
  "upgrade",
  "te",
  "trailer",
  "expect",
  "accept",
  "accept-language",
  "user-agent",
  "proxy-authorization",
  "proxy-connection",
]);

export interface RegisteredEndpoint {
  /** Lower-case DNS name. Never an IP literal, never with a port. */
  readonly host: string;
  /** Empty, or `/segment...` with no trailing slash. */
  readonly basePath: string;
  readonly methods: ReadonlySet<string>;
  /** ARN of the secret holding the credential, if the endpoint has one. */
  readonly secretRef?: string;
  readonly authHeader: string;
}

const invalidEndpoint = () => new CapabilityError(403, "endpoint_invalid");
const invalidPath = () => new CapabilityError(400, "invalid_path");
const invalidQuery = () => new CapabilityError(400, "invalid_query");

/** The name prefix of the secrets an organisation's HTTP endpoints may use. */
export function secretNamePrefix(orgId: string): string {
  return `/citadel/integrations/${orgId}/cap-http/`;
}

/**
 * True when `path` ("/a/b", "/a/", "/") has only plain segments: no empty
 * segment in the middle, no `.` or `..` even when percent-encoded, no encoded
 * separator or control character, no bad escape, and nothing an upstream may
 * decode a second time or read as a path parameter: no `;` (also as `%3b`) and
 * no `%25`. `/..;/x` and `/%252e%252e/x` pass a single decode as plain
 * segments, yet a server that strips `;x` or decodes twice reads `..` (CIT-838).
 */
export function hasOnlyPlainSegments(path: string): boolean {
  if (!PATH_CHARS_RE.test(path) || !path.startsWith("/")) return false;
  if (path.includes("%25")) return false;
  const segments = path.slice(1).split("/");
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === "") {
      if (i !== segments.length - 1) return false;
      continue;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (decoded === "." || decoded === "..") return false;
    if (decoded.includes(";")) return false;
    // eslint-disable-next-line no-control-regex
    if (/[/\\\x00-\x1f\x7f]/.test(decoded)) return false;
  }
  return true;
}

/**
 * A secret ARN of this account and region whose name is under `prefix` (the
 * organisation's own path of one broker) and under no other. Throws the
 * `endpoint_invalid` refusal.
 */
export function secretRefUnder(
  raw: unknown,
  orgId: string,
  prefix: string,
): string {
  if (typeof raw !== "string") throw invalidEndpoint();
  const region = process.env.AWS_REGION;
  const account = process.env.ACCOUNT_ID;
  if (!region || !account) throw invalidEndpoint();
  const m = SECRET_ARN_RE.exec(raw);
  if (!m || m[1] !== region || m[2] !== account) throw invalidEndpoint();
  try {
    assertSecretRefInOrgNamespace(raw, orgId, { type: "integrations" });
  } catch {
    throw invalidEndpoint();
  }
  const name = m[3];
  if (
    !name.startsWith(prefix) ||
    name.length === prefix.length ||
    name.includes("..") ||
    name.includes("//")
  ) {
    throw invalidEndpoint();
  }
  return raw;
}

/**
 * The validated host and base path of a registered `baseUrl`: https, a DNS
 * name, no port, no query, and plain path segments. Throws `endpoint_invalid`.
 */
export function parseBaseUrl(raw: unknown): { host: string; basePath: string } {
  if (typeof raw !== "string") throw invalidEndpoint();
  const m = BASE_URL_RE.exec(raw);
  if (!m) throw invalidEndpoint();
  const host = m[1].toLowerCase();
  if (!HOST_RE.test(host) || host.length > 253) throw invalidEndpoint();
  const rawPath = m[2] ?? "";
  const basePath = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  if (basePath !== "" && !hasOnlyPlainSegments(basePath)) {
    throw invalidEndpoint();
  }
  return { host, basePath };
}

/**
 * The header that carries the credential. `extraForbidden` are lower-case
 * names a broker reserves for itself. Throws `endpoint_invalid`.
 */
export function parseAuthHeader(
  raw: unknown,
  extraForbidden: ReadonlySet<string> = new Set(),
): string {
  const authHeader = raw === undefined ? DEFAULT_AUTH_HEADER : raw;
  if (
    typeof authHeader !== "string" ||
    !AUTH_HEADER_RE.test(authHeader) ||
    FORBIDDEN_AUTH_HEADERS.has(authHeader.toLowerCase()) ||
    extraForbidden.has(authHeader.toLowerCase())
  ) {
    throw invalidEndpoint();
  }
  return authHeader;
}

/**
 * The registered endpoint `name` of an integration's configuration. Throws a
 * CapabilityError: 400 for a name that is not a plain name, 403 when nothing
 * is registered under it or what is registered is unsafe.
 */
export function resolveEndpoint(
  config: Readonly<Record<string, unknown>>,
  name: unknown,
  orgId: string,
): RegisteredEndpoint {
  if (typeof name !== "string" || !ENDPOINT_NAME_RE.test(name)) {
    throw new CapabilityError(400, "invalid_request");
  }
  const endpoints = config.endpoints;
  if (
    endpoints === null ||
    typeof endpoints !== "object" ||
    Array.isArray(endpoints) ||
    !Object.hasOwn(endpoints, name)
  ) {
    throw new CapabilityError(403, "endpoint_not_registered");
  }
  const raw = (endpoints as Record<string, unknown>)[name];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalidEndpoint();
  }
  const reg = raw as Record<string, unknown>;

  const { host, basePath } = parseBaseUrl(reg.baseUrl);

  const methods = reg.methods;
  if (
    !Array.isArray(methods) ||
    methods.length === 0 ||
    methods.length > ALLOWED_METHODS.length ||
    !methods.every((x) => typeof x === "string" && ALLOWED_METHODS.includes(x))
  ) {
    throw invalidEndpoint();
  }

  const authHeader = parseAuthHeader(reg.authHeader);

  const secretRef =
    reg.secretArn === undefined
      ? undefined
      : secretRefUnder(reg.secretArn, orgId, secretNamePrefix(orgId));

  return Object.freeze({
    host,
    basePath,
    methods: new Set(methods as string[]),
    secretRef,
    authHeader,
  });
}

/**
 * The path and query to send: the base path, then the agent's path, then the
 * query. Throws 400 `invalid_path` or `invalid_query`.
 */
export function buildOutboundPath(
  endpoint: RegisteredEndpoint,
  path: unknown,
  query: unknown,
): string {
  if (
    typeof path !== "string" ||
    path.length > MAX_PATH_LENGTH ||
    !hasOnlyPlainSegments(path)
  ) {
    throw invalidPath();
  }
  let out = `${endpoint.basePath}${path}`;
  if (query === undefined) return out;

  if (query === null || typeof query !== "object" || Array.isArray(query)) {
    throw invalidQuery();
  }
  const entries = Object.entries(query as Record<string, unknown>);
  if (entries.length > MAX_QUERY_PARAMS) throw invalidQuery();
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (!QUERY_KEY_RE.test(key) || key.length > MAX_QUERY_KEY_LENGTH) {
      throw invalidQuery();
    }
    if (typeof value === "string") {
      if (value.length > MAX_QUERY_VALUE_LENGTH) throw invalidQuery();
      params.append(key, value);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      params.append(key, String(value));
    } else if (typeof value === "boolean") {
      params.append(key, String(value));
    } else {
      throw invalidQuery();
    }
  }
  const encoded = params.toString();
  if (encoded !== "") out += `?${encoded}`;
  return out;
}
