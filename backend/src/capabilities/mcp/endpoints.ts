/**
 * endpoints.ts — the MCP endpoints registered on an integration (CIT-788).
 *
 * The operator registers the customer's MCP server in the integration's
 * configuration, beside the cap-http endpoints but under their own key:
 *
 *   config.endpoints = {
 *     "<name>": {
 *       baseUrl:    "https://mcp.example.com/mcp",   // https, host and the MCP path
 *       tools:      ["list_messages", "read_message"],
 *       secretArn:  "arn:aws:secretsmanager:<region>:<account>:secret:/citadel/integrations/<org>/cap-mcp/<name>-XXXXXX",
 *       authHeader: "Authorization"                  // optional, this is the default
 *     }
 *   }
 *
 * The agent passes an endpoint name and a tool name. It never passes a URL, a
 * host, a port, a path or a header, so a call can only go where the operator
 * said, and can only run a tool the operator listed. Every registration is
 * validated again on each call, whatever wrote it. The base URL, the auth
 * header and the secret are checked by the same functions as the cap-http
 * endpoints (../http/endpoints.ts), with the secret under `cap-mcp/` instead
 * of `cap-http/`: one broker cannot be pointed at the other's secrets.
 */
import { CapabilityError } from "../broker";
import {
  ENDPOINT_NAME_RE,
  parseAuthHeader,
  parseBaseUrl,
  secretRefUnder,
} from "../http/endpoints";

/** A tool name as MCP servers name them, capped at 64 characters here. */
export const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_TOOLS_PER_ENDPOINT = 64;

/** Headers the broker sets itself for the session, so no credential may use them. */
const SESSION_HEADERS: ReadonlySet<string> = new Set([
  "mcp-session-id",
  "mcp-protocol-version",
]);

export interface RegisteredMcpEndpoint {
  /** Lower-case DNS name. Never an IP literal, never with a port. */
  readonly host: string;
  /** The MCP endpoint's path: `/` or `/segment...` with no trailing slash. */
  readonly path: string;
  /** The tools an agent may call on this endpoint. */
  readonly tools: ReadonlySet<string>;
  /** ARN of the secret holding the credential, if the endpoint has one. */
  readonly secretRef?: string;
  readonly authHeader: string;
}

const invalidEndpoint = () => new CapabilityError(403, "endpoint_invalid");

/** The name prefix of the secrets an organisation's MCP endpoints may use. */
export function secretNamePrefix(orgId: string): string {
  return `/citadel/integrations/${orgId}/cap-mcp/`;
}

function toolsOf(raw: unknown): ReadonlySet<string> {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_TOOLS_PER_ENDPOINT ||
    !raw.every((t) => typeof t === "string" && TOOL_NAME_RE.test(t))
  ) {
    throw invalidEndpoint();
  }
  return new Set(raw as string[]);
}

/**
 * The registered endpoint `name` of an integration's configuration. Throws a
 * CapabilityError: 400 for a name that is not a plain name, 403 when nothing
 * is registered under it or what is registered is unsafe.
 */
export function resolveMcpEndpoint(
  config: Readonly<Record<string, unknown>>,
  name: unknown,
  orgId: string,
): RegisteredMcpEndpoint {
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
  const tools = toolsOf(reg.tools);
  const authHeader = parseAuthHeader(reg.authHeader, SESSION_HEADERS);
  const secretRef =
    reg.secretArn === undefined
      ? undefined
      : secretRefUnder(reg.secretArn, orgId, secretNamePrefix(orgId));

  return Object.freeze({
    host,
    path: basePath === "" ? "/" : basePath,
    tools,
    secretRef,
    authHeader,
  });
}
