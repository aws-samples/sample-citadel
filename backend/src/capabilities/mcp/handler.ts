/**
 * handler.ts — the cap-mcp capability (CIT-788).
 *
 * An agent asks for `{ endpoint, tool, arguments? }`. The endpoint is a name
 * registered on the agent's own integration (endpoints.ts), together with the
 * tools it may call; there is no field for a URL, a host, a path, a header or
 * a session. In this order, and each step refuses before the next one runs:
 *
 *   1. the request has only the keys above and well-formed values;
 *   2. the endpoint is registered and its registration is safe (https, a DNS
 *      name, no port, a secret of this organisation under cap-mcp/), and the
 *      tool is one the endpoint lists;
 *   3. the host resolves to public addresses only (../http/ip-guard.ts): one
 *      private, loopback, link-local (instance metadata) or reserved address
 *      in the answer refuses the call;
 *   4. the credential is read from Secrets Manager and goes into one header;
 *   5. one MCP session (streamable HTTP) runs on the address that was checked:
 *      `initialize`, the `initialized` notification, one `tools/call`, and a
 *      `DELETE` that ends the session. Each request is sent through the same
 *      pinned transport as cap-http, with no redirect followed, a size cap and
 *      a time cap, and the whole session runs under one time budget.
 *
 * Steps 1 to 3 make no AWS call and open no connection. The credential goes
 * only into the header of requests to the registered host. The agent never
 * sees it, and no mailbox credential passes through this broker: the server
 * the customer runs holds that. Rate and daily caps per integration are the
 * framework's (../broker.ts), set by MCP_LIMITS. One agent call sends at most
 * four requests to the server.
 *
 * Not covered: servers that need OAuth2 (the credential is one static header
 * value), and streams that stay open after the answer (the response is read
 * to its end under the time cap, so a server that never closes the stream
 * ends in 504).
 */
import {
  CapabilityError,
  type CapabilityContext,
  type CapabilityHandler,
} from "../broker";
import {
  credentialOf,
  utf8OrNull,
  type HttpCapabilityDeps,
} from "../http/handler";
import { assertPublicAddresses, type ResolvedAddress } from "../http/ip-guard";
import type { TransportResponse } from "../http/transport";
import { MCP_CAPABILITY } from "./constants";
import { resolveMcpEndpoint, TOOL_NAME_RE } from "./endpoints";

export { MCP_CAPABILITY };

/** Per integration. The framework applies both. A call sends up to four requests. */
export const MCP_LIMITS = { perMinute: 30, perDay: 2000 } as const;

const REQUEST_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 3_000;
/** From the first request to the last. The broker's own time limit is 30 s. */
const SESSION_BUDGET_MS = 18_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_UPSTREAM_REQUESTS = 4;
const MAX_ERROR_MESSAGE = 512;
const USER_AGENT = "citadel-cap-mcp/1";

/** The version this broker asks for, and the ones it accepts in the answer. */
const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS: ReadonlySet<string> = new Set([
  PROTOCOL_VERSION,
  "2025-03-26",
]);
const SESSION_ID_RE = /^[\x21-\x7e]{1,256}$/;

const REQUEST_KEYS: ReadonlySet<string> = new Set([
  "endpoint",
  "tool",
  "arguments",
]);

/** What the broker takes from the account; replaced by fakes in tests. */
export interface McpCapabilityDeps extends HttpCapabilityDeps {
  /** Milliseconds since the epoch, for the session's time budget. */
  now?: () => number;
}

const bad = (code = "invalid_request") => new CapabilityError(400, code);
const upstream = (code: string) => new CapabilityError(502, code);

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function firstHeader(h: string | string[] | undefined): string | undefined {
  return Array.isArray(h) ? h[0] : h;
}

/** The data of each event of a text/event-stream body that parses as JSON. */
function eventMessages(text: string): unknown[] {
  const out: unknown[] = [];
  for (const event of text.replace(/\r\n?/g, "\n").split("\n\n")) {
    const data = event
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data === "") continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // A comment or keep-alive that is not a message: it is not the answer.
    }
  }
  return out;
}

/**
 * The JSON-RPC response with `id` in an answer, which is one JSON object or an
 * event stream. Anything else, or no such message, is a bad upstream response.
 */
function answerOf(response: TransportResponse, id: number): Json {
  const type = (firstHeader(response.headers["content-type"]) ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const text = utf8OrNull(response.body);
  if (text === null) throw upstream("bad_upstream_response");

  let messages: unknown[];
  if (type === "application/json") {
    try {
      messages = [JSON.parse(text)];
    } catch {
      throw upstream("bad_upstream_response");
    }
  } else if (type === "text/event-stream") {
    messages = eventMessages(text);
  } else {
    throw upstream("bad_upstream_response");
  }

  for (const m of messages) {
    if (!isObject(m) || m.jsonrpc !== "2.0" || m.id !== id) continue;
    const hasResult = "result" in m;
    const hasError = "error" in m;
    if (hasResult === hasError) continue;
    if (hasResult && !isObject(m.result)) continue;
    if (hasError && !isObject(m.error)) continue;
    return m;
  }
  throw upstream("bad_upstream_response");
}

/** Passes on a 2xx status; refuses any other with a short code. */
function expectSuccess(status: number, code: string): void {
  if (status >= 200 && status < 300) return;
  if (status === 401 || status === 403) throw upstream("upstream_unauthorized");
  throw upstream(code);
}

export function createMcpHandler(deps: McpCapabilityDeps): CapabilityHandler {
  const now = deps.now ?? Date.now;

  return async (ctx: CapabilityContext, request) => {
    // 1. the shape of the request
    for (const key of Object.keys(request)) {
      if (!REQUEST_KEYS.has(key)) throw bad();
    }
    const tool = request.tool;
    if (typeof tool !== "string" || !TOOL_NAME_RE.test(tool)) throw bad();
    const args = request.arguments === undefined ? {} : request.arguments;
    if (!isObject(args)) throw bad();

    // 2. the endpoint and the tool
    const endpoint = resolveMcpEndpoint(
      ctx.config,
      request.endpoint,
      ctx.orgId,
    );
    if (!endpoint.tools.has(tool)) {
      throw new CapabilityError(403, "tool_not_allowed");
    }

    // 3. where the host really is
    let answers: ResolvedAddress[];
    try {
      answers = await deps.resolveHost(endpoint.host);
    } catch {
      throw new CapabilityError(502, "dns_failed");
    }
    const target = assertPublicAddresses(answers);

    // 4. the credential
    const baseHeaders: Record<string, string> = {
      "user-agent": USER_AGENT,
      accept: "application/json, text/event-stream",
    };
    if (endpoint.secretRef !== undefined) {
      let secretString: string | undefined;
      try {
        secretString = await deps.readSecret(endpoint.secretRef);
      } catch {
        throw new CapabilityError(502, "auth_secret_unavailable");
      }
      baseHeaders[endpoint.authHeader] = credentialOf(secretString);
    }

    // 5. the session: every request goes to the address that was checked
    const deadline = now() + SESSION_BUDGET_MS;
    let sentCount = 0;

    async function send(
      method: "POST" | "DELETE",
      headers: Record<string, string>,
      message: unknown,
      capMs: number,
    ): Promise<TransportResponse> {
      if (sentCount >= MAX_UPSTREAM_REQUESTS) throw upstream("session_limit");
      const left = deadline - now();
      if (left <= 0) throw new CapabilityError(504, "upstream_timeout");
      sentCount += 1;
      let response: TransportResponse;
      try {
        response = await deps.transport({
          hostname: endpoint.host,
          address: target.address,
          family: target.family,
          method,
          path: endpoint.path,
          headers: { ...baseHeaders, ...headers },
          body:
            message === undefined
              ? undefined
              : Buffer.from(JSON.stringify(message), "utf8"),
          timeoutMs: Math.min(capMs, left),
          maxResponseBytes: MAX_RESPONSE_BYTES,
        });
      } catch (err) {
        if (err instanceof CapabilityError) throw err;
        throw upstream("upstream_unreachable");
      }
      if (response.status >= 300 && response.status < 400) {
        throw upstream("redirect_refused");
      }
      return response;
    }

    const post = (headers: Record<string, string>, message: unknown) =>
      send(
        "POST",
        { "content-type": "application/json", ...headers },
        message,
        REQUEST_TIMEOUT_MS,
      );

    let sessionHeaders: Record<string, string> = {};
    let sessionId: string | undefined;
    try {
      const initialized = await post(
        {},
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "citadel-cap-mcp", version: "1" },
          },
        },
      );
      expectSuccess(initialized.status, "initialize_failed");
      const init = answerOf(initialized, 1);
      if (init.error !== undefined) throw upstream("initialize_failed");
      const version = (init.result as Json).protocolVersion;
      if (typeof version !== "string" || !SUPPORTED_VERSIONS.has(version)) {
        throw upstream("protocol_unsupported");
      }
      const offered = firstHeader(initialized.headers["mcp-session-id"]);
      if (offered !== undefined) {
        if (!SESSION_ID_RE.test(offered))
          throw upstream("bad_upstream_response");
        sessionId = offered;
        sessionHeaders["mcp-session-id"] = offered;
      }
      sessionHeaders = { ...sessionHeaders, "mcp-protocol-version": version };

      const notified = await post(sessionHeaders, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      expectSuccess(notified.status, "initialize_failed");

      const called = await post(sessionHeaders, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: tool, arguments: args },
      });
      if (called.status === 404 && sessionId !== undefined) {
        throw upstream("session_expired");
      }
      expectSuccess(called.status, "upstream_error");
      const answer = answerOf(called, 2);

      if (answer.error !== undefined) {
        const e = answer.error as Json;
        return {
          error: {
            code:
              typeof e.code === "number" && Number.isFinite(e.code)
                ? e.code
                : 0,
            message:
              typeof e.message === "string"
                ? e.message.slice(0, MAX_ERROR_MESSAGE)
                : "",
          },
        };
      }
      return { result: answer.result };
    } finally {
      if (sessionId !== undefined) {
        try {
          await send("DELETE", sessionHeaders, undefined, CLOSE_TIMEOUT_MS);
        } catch {
          // Ending the session is best effort: the answer does not depend on it.
        }
      }
    }
  };
}
