/**
 * handler.test.ts — CIT-788: the cap-mcp capability, behind a fake resolver, a
 * fake secret store and a scripted MCP server in place of the transport. Each
 * refusal is shown to happen before the step after it: before the DNS lookup,
 * before the secret read, and before any request is sent.
 */
import { CapabilityError, type CapabilityContext } from "../../broker";
import {
  createMcpHandler,
  MCP_CAPABILITY,
  MCP_LIMITS,
  type McpCapabilityDeps,
} from "../handler";
import type { TransportRequest, TransportResponse } from "../../http/transport";

const REGION = "us-east-1";
const ACCOUNT = "123456789012";
const ORG_A = "org-a";
const ORG_B = "org-b";
const secretArn = (org: string) =>
  `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:/citadel/integrations/${org}/cap-mcp/mail-AbCdEf`;

const MAIL = {
  baseUrl: "https://mcp.example.com/mcp",
  tools: ["list_messages", "read_message"],
  secretArn: secretArn(ORG_A),
};

function ctx(
  endpoints: Record<string, unknown> | undefined,
  orgId = ORG_A,
): CapabilityContext {
  return {
    capability: MCP_CAPABILITY,
    integrationId: "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10",
    orgId,
    config: { lambdaArn: "x", ...(endpoints ? { endpoints } : {}) },
    requestId: "req-1",
  };
}

interface Rpc {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: { name?: string; arguments?: unknown; protocolVersion?: string };
}
interface Wire {
  /** The JSON-RPC method, or the HTTP method for a request with no body. */
  label: string;
  rpc?: Rpc;
  req: TransportRequest;
}
type Reply = Partial<TransportResponse> | Error;

const json = (value: unknown, headers: Record<string, string> = {}): Reply => ({
  status: 200,
  headers: { "content-type": "application/json", ...headers },
  body: Buffer.from(JSON.stringify(value)),
});
const sse = (...messages: unknown[]): Reply => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: Buffer.from(
    messages
      .map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`)
      .join(""),
  ),
});
const accepted: Reply = { status: 202, headers: {}, body: Buffer.alloc(0) };
const INIT_OK = (version = "2025-06-18") => ({
  jsonrpc: "2.0",
  id: 1,
  result: {
    protocolVersion: version,
    capabilities: { tools: {} },
    serverInfo: { name: "imap", version: "1" },
  },
});
const CALL_OK = {
  jsonrpc: "2.0",
  id: 2,
  result: { content: [{ type: "text", text: "3 messages" }], isError: false },
};

interface Script {
  initialize?: Reply;
  initialized?: Reply;
  call?: Reply;
  close?: Reply;
}

interface Fakes {
  deps: McpCapabilityDeps;
  resolve: jest.Mock;
  secret: jest.Mock;
  send: jest.Mock;
  wire: Wire[];
}

function record(wire: Wire[], req: TransportRequest): Rpc | undefined {
  const rpc = req.body
    ? (JSON.parse(req.body.toString("utf8")) as Rpc)
    : undefined;
  wire.push({ label: rpc?.method ?? req.method, rpc, req });
  return rpc;
}

function fakes(
  opts: {
    answers?: { address: string; family: 4 | 6 }[] | Error;
    secret?: string | undefined | Error;
    script?: Script;
    now?: () => number;
  } = {},
): Fakes {
  const wire: Wire[] = [];
  const script = opts.script ?? {};
  const resolve = jest.fn(async () => {
    if (opts.answers instanceof Error) throw opts.answers;
    return opts.answers ?? [{ address: "93.184.216.34", family: 4 as const }];
  });
  const secret = jest.fn(async () => {
    if (opts.secret instanceof Error) throw opts.secret;
    return "secret" in opts
      ? (opts.secret as string | undefined)
      : JSON.stringify({ value: "Bearer s3cr3t-token" });
  });
  const send = jest.fn(async (req: TransportRequest) => {
    const rpc = record(wire, req);
    let reply: Reply;
    if (req.method === "DELETE") {
      reply = script.close ?? {
        status: 200,
        headers: {},
        body: Buffer.alloc(0),
      };
    } else if (rpc?.method === "initialize") {
      reply =
        script.initialize ?? json(INIT_OK(), { "mcp-session-id": "sess-1" });
    } else if (rpc?.method === "notifications/initialized") {
      reply = script.initialized ?? accepted;
    } else {
      reply = script.call ?? json(CALL_OK);
    }
    if (reply instanceof Error) throw reply;
    return {
      status: 200,
      headers: {},
      body: Buffer.alloc(0),
      ...reply,
    } as TransportResponse;
  });
  return {
    deps: {
      resolveHost: resolve,
      readSecret: secret,
      transport: send,
      ...(opts.now ? { now: opts.now } : {}),
    },
    resolve,
    secret,
    send,
    wire,
  };
}

const CALL = {
  endpoint: "mail",
  tool: "list_messages",
  arguments: { folder: "INBOX" },
};

async function call(
  f: Fakes,
  request: Record<string, unknown> = CALL,
  context: CapabilityContext = ctx({ mail: MAIL }),
) {
  return createMcpHandler(f.deps)(context, request);
}

async function refusal(
  f: Fakes,
  request: Record<string, unknown> = CALL,
  context?: CapabilityContext,
) {
  try {
    await call(f, request, context);
  } catch (err) {
    if (err instanceof CapabilityError) {
      return { status: err.status, code: err.code };
    }
    throw err;
  }
  throw new Error("expected a CapabilityError");
}

function nothingWentOut(f: Fakes) {
  expect(f.resolve).not.toHaveBeenCalled();
  expect(f.secret).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
}

const labels = (f: Fakes) => f.wire.map((w) => w.label);

beforeEach(() => {
  process.env.AWS_REGION = REGION;
  process.env.ACCOUNT_ID = ACCOUNT;
});

describe("the broker's definition", () => {
  test("the capability is named mcp and its caps are per integration", () => {
    expect(MCP_CAPABILITY).toBe("mcp");
    expect(MCP_LIMITS).toEqual({ perMinute: 30, perDay: 2000 });
  });
});

describe("a registered call", () => {
  test("runs initialize, initialized, tools/call and close on one pinned address, and returns the tool's result", async () => {
    const f = fakes();
    const out = await call(f);

    expect(out).toEqual({ result: CALL_OK.result });
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.resolve).toHaveBeenCalledWith("mcp.example.com");
    expect(f.secret).toHaveBeenCalledTimes(1);
    expect(f.secret).toHaveBeenCalledWith(secretArn(ORG_A));

    expect(labels(f)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
      "DELETE",
    ]);
    for (const { req } of f.wire) {
      expect(req.hostname).toBe("mcp.example.com");
      expect(req.address).toBe("93.184.216.34");
      expect(req.family).toBe(4);
      expect(req.path).toBe("/mcp");
      expect(req.headers.Authorization).toBe("Bearer s3cr3t-token");
      expect(req.headers["user-agent"]).toBe("citadel-cap-mcp/1");
      expect(req.maxResponseBytes).toBe(1024 * 1024);
      expect(req.timeoutMs).toBeLessThanOrEqual(10_000);
    }
  });

  test("the tool call carries the tool name and arguments, and the session and protocol headers", async () => {
    const f = fakes();
    await call(f);
    const [init, notified, tool, close] = f.wire;

    expect(init.rpc).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "citadel-cap-mcp" },
      },
    });
    expect(init.req.method).toBe("POST");
    expect(init.req.headers["content-type"]).toBe("application/json");
    expect(init.req.headers.accept).toBe("application/json, text/event-stream");
    expect(init.req.headers["mcp-session-id"]).toBeUndefined();

    expect(notified.rpc).toEqual({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(tool.rpc).toEqual({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_messages", arguments: { folder: "INBOX" } },
    });
    for (const w of [notified, tool, close]) {
      expect(w.req.headers["mcp-session-id"]).toBe("sess-1");
      expect(w.req.headers["mcp-protocol-version"]).toBe("2025-06-18");
    }
    expect(close.req.method).toBe("DELETE");
    expect(close.req.body).toBeUndefined();
  });

  test("arguments default to an empty object", async () => {
    const f = fakes();
    await call(f, { endpoint: "mail", tool: "list_messages" });
    expect(f.wire[2].rpc?.params?.arguments).toEqual({});
  });

  test("a server that gives no session id gets no session header and no close", async () => {
    const f = fakes({ script: { initialize: json(INIT_OK()) } });
    await call(f);
    expect(labels(f)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
    for (const w of f.wire) {
      expect(w.req.headers["mcp-session-id"]).toBeUndefined();
    }
  });

  test("an event-stream answer is read: the message with the call's id is the answer, other messages are ignored", async () => {
    const f = fakes({
      script: {
        call: sse(
          { jsonrpc: "2.0", method: "notifications/progress", params: {} },
          { jsonrpc: "2.0", id: 99, result: { not: "ours" } },
          CALL_OK,
        ),
      },
    });
    expect(await call(f)).toEqual({ result: CALL_OK.result });
  });

  test("an event-stream initialize answer is read too, with its own version and session", async () => {
    const f = fakes({
      script: {
        initialize: {
          ...(sse(INIT_OK("2025-03-26")) as Partial<TransportResponse>),
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "mcp-session-id": "sess-2",
          },
        },
      },
    });
    await call(f);
    expect(f.wire[1].req.headers["mcp-session-id"]).toBe("sess-2");
    expect(f.wire[1].req.headers["mcp-protocol-version"]).toBe("2025-03-26");
  });

  test("a JSON-RPC error from the tool is returned as data and the session is still closed", async () => {
    const f = fakes({
      script: {
        call: json({
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32602, message: "x".repeat(2000) },
        }),
      },
    });
    const out = (await call(f)) as { error: { code: number; message: string } };
    expect(out.error.code).toBe(-32602);
    expect(out.error.message).toHaveLength(512);
    expect(f.wire.at(-1)?.label).toBe("DELETE");
  });

  test("the credential is in the header of each request and nowhere in the answer, the body or the path", async () => {
    const f = fakes();
    const out = await call(f);
    expect(JSON.stringify(out)).not.toContain("s3cr3t");
    for (const w of f.wire) {
      expect(w.req.body?.toString("utf8") ?? "").not.toContain("s3cr3t");
      expect(w.req.path).not.toContain("s3cr3t");
    }
  });

  test("an endpoint with no secret sends no credential", async () => {
    const f = fakes();
    const noSecret = { baseUrl: MAIL.baseUrl, tools: MAIL.tools };
    await call(f, CALL, ctx({ mail: noSecret }));
    expect(f.secret).not.toHaveBeenCalled();
    expect(f.wire[0].req.headers.Authorization).toBeUndefined();
  });

  test("a custom auth header carries the credential", async () => {
    const f = fakes({ secret: JSON.stringify({ value: "key-123" }) });
    await call(f, CALL, ctx({ mail: { ...MAIL, authHeader: "X-Api-Key" } }));
    for (const w of f.wire) expect(w.req.headers["X-Api-Key"]).toBe("key-123");
  });

  test("a failed close does not change the answer", async () => {
    const f = fakes({ script: { close: new Error("boom") } });
    expect(await call(f)).toEqual({ result: CALL_OK.result });
  });

  test("a path-less base URL goes to the root", async () => {
    const f = fakes();
    await call(
      f,
      CALL,
      ctx({ mail: { ...MAIL, baseUrl: "https://mcp.example.com" } }),
    );
    expect(f.wire[0].req.path).toBe("/");
  });
});

describe("the request has exactly three keys", () => {
  test.each([
    ["a url", { ...CALL, url: "https://169.254.169.254/" }],
    ["a host", { ...CALL, host: "evil.example" }],
    ["a path", { ...CALL, path: "/other" }],
    ["a method", { ...CALL, method: "DELETE" }],
    ["headers", { ...CALL, headers: { authorization: "x" } }],
    ["a session id", { ...CALL, sessionId: "x" }],
    ["a body", { ...CALL, body: "x" }],
  ])("%s is refused before anything goes out", async (_label, request) => {
    const f = fakes();
    expect(await refusal(f, request)).toEqual({
      status: 400,
      code: "invalid_request",
    });
    nothingWentOut(f);
  });

  test.each([
    ["no tool", { endpoint: "mail" }],
    ["a tool that is not a string", { ...CALL, tool: 7 }],
    ["an empty tool", { ...CALL, tool: "" }],
    ["a tool with a slash", { ...CALL, tool: "a/b" }],
    ["a tool with a newline", { ...CALL, tool: "a\nb" }],
    ["a tool over 64 characters", { ...CALL, tool: "a".repeat(65) }],
    ["arguments that are an array", { ...CALL, arguments: [1] }],
    ["arguments that are null", { ...CALL, arguments: null }],
    ["arguments that are a string", { ...CALL, arguments: "x" }],
    ["no endpoint", { tool: "list_messages" }],
    [
      "an endpoint that is a URL",
      { ...CALL, endpoint: "https://169.254.169.254/" },
    ],
  ])("%s is a 400 before anything goes out", async (_label, request) => {
    const f = fakes();
    expect((await refusal(f, request)).status).toBe(400);
    nothingWentOut(f);
  });
});

describe("registration and tool allowlist", () => {
  test("an unregistered endpoint is refused before anything goes out", async () => {
    const f = fakes();
    expect(await refusal(f, { ...CALL, endpoint: "payroll" })).toEqual({
      status: 403,
      code: "endpoint_not_registered",
    });
    nothingWentOut(f);
  });

  test("a tool the endpoint does not list is refused before the DNS lookup", async () => {
    const f = fakes();
    expect(await refusal(f, { ...CALL, tool: "delete_message" })).toEqual({
      status: 403,
      code: "tool_not_allowed",
    });
    nothingWentOut(f);
  });

  test("a prototype name is not an allowed tool", async () => {
    const f = fakes();
    expect(await refusal(f, { ...CALL, tool: "__proto__" })).toEqual({
      status: 403,
      code: "tool_not_allowed",
    });
    nothingWentOut(f);
  });

  test("a caller of another organisation cannot use this organisation's secret, even when its own integration names it", async () => {
    const f = fakes();
    expect(await refusal(f, CALL, ctx({ mail: MAIL }, ORG_B))).toEqual({
      status: 403,
      code: "endpoint_invalid",
    });
    nothingWentOut(f);
  });

  test("an unsafe registration is refused before the DNS lookup", async () => {
    const f = fakes();
    expect(
      await refusal(
        f,
        CALL,
        ctx({ mail: { ...MAIL, baseUrl: "https://10.0.0.5/mcp" } }),
      ),
    ).toEqual({ status: 403, code: "endpoint_invalid" });
    nothingWentOut(f);
  });
});

describe("the target", () => {
  test.each([
    ["a private address", "10.0.0.5"],
    ["loopback", "127.0.0.1"],
    ["the instance metadata address", "169.254.169.254"],
    ["the container credentials address", "169.254.170.2"],
  ])(
    "a host that resolves to %s is refused with no secret read and no request",
    async (_l, address) => {
      const f = fakes({ answers: [{ address, family: 4 }] });
      expect(await refusal(f)).toEqual({ status: 403, code: "target_blocked" });
      expect(f.secret).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    },
  );

  test("one private address among public ones refuses the whole answer", async () => {
    const f = fakes({
      answers: [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ],
    });
    expect(await refusal(f)).toEqual({ status: 403, code: "target_blocked" });
    expect(f.send).not.toHaveBeenCalled();
  });

  test("a name that does not resolve is a 502 before the secret is read", async () => {
    const f = fakes({ answers: new Error("ENOTFOUND") });
    expect(await refusal(f)).toEqual({ status: 502, code: "dns_failed" });
    expect(f.secret).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  test("the name is resolved once and every request of the session goes to the one checked address", async () => {
    const f = fakes({
      answers: [
        { address: "93.184.216.34", family: 4 },
        { address: "93.184.216.35", family: 4 },
      ],
    });
    await call(f);
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(new Set(f.wire.map((w) => w.req.address)).size).toBe(1);
  });
});

describe("the credential", () => {
  test("a missing secret refuses before any request", async () => {
    const f = fakes({ secret: undefined });
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "auth_secret_unavailable",
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  test("a secret read that fails refuses before any request", async () => {
    const f = fakes({ secret: new Error("denied") });
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "auth_secret_unavailable",
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  test.each([
    ["not JSON", "token"],
    ["no value", JSON.stringify({ apiToken: "x" })],
    ["an empty value", JSON.stringify({ value: "" })],
    ["a value with a newline", JSON.stringify({ value: "a\nb" })],
  ])(
    "a secret that is %s is refused before any request",
    async (_l, secret) => {
      const f = fakes({ secret });
      expect(await refusal(f)).toEqual({
        status: 502,
        code: "auth_secret_invalid",
      });
      expect(f.send).not.toHaveBeenCalled();
    },
  );
});

describe("what the server may do", () => {
  test("a redirect on initialize is refused, not followed, and nothing else is sent", async () => {
    const f = fakes({
      script: {
        initialize: {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        },
      },
    });
    expect(await refusal(f)).toEqual({ status: 502, code: "redirect_refused" });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  test("a redirect on the tool call is refused, and the session is still closed on the same address", async () => {
    const f = fakes({
      script: {
        call: { status: 307, headers: { location: "https://other.example/" } },
      },
    });
    expect(await refusal(f)).toEqual({ status: 502, code: "redirect_refused" });
    expect(labels(f)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
      "DELETE",
    ]);
    expect(new Set(f.wire.map((w) => w.req.address)).size).toBe(1);
  });

  test("a redirect on close does not change the answer", async () => {
    const f = fakes({ script: { close: { status: 301, headers: {} } } });
    expect(await call(f)).toEqual({ result: CALL_OK.result });
  });

  test.each([
    ["401", 401, "upstream_unauthorized"],
    ["403", 403, "upstream_unauthorized"],
    ["500", 500, "initialize_failed"],
    ["404", 404, "initialize_failed"],
  ])(
    "an initialize answer of %s is refused as %s",
    async (_l, status, code) => {
      const f = fakes({ script: { initialize: { status, headers: {} } } });
      expect(await refusal(f)).toEqual({ status: 502, code });
      expect(f.send).toHaveBeenCalledTimes(1);
    },
  );

  test("a JSON-RPC error on initialize is refused", async () => {
    const f = fakes({
      script: {
        initialize: json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32600, message: "no" },
        }),
      },
    });
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "initialize_failed",
    });
  });

  test("a protocol version the broker does not speak is refused", async () => {
    const f = fakes({ script: { initialize: json(INIT_OK("2099-01-01")) } });
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "protocol_unsupported",
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["a header with a space", "a b"],
    ["a header over 256 characters", "a".repeat(257)],
  ])("a session id that is %s is refused", async (_l, id) => {
    const f = fakes({
      script: { initialize: json(INIT_OK(), { "mcp-session-id": id }) },
    });
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "bad_upstream_response",
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  test("a failed initialized notification is refused and the session is closed", async () => {
    const f = fakes({ script: { initialized: { status: 500, headers: {} } } });
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "initialize_failed",
    });
    expect(f.wire.at(-1)?.label).toBe("DELETE");
    expect(labels(f)).not.toContain("tools/call");
  });

  test.each([
    ["401", 401, "upstream_unauthorized"],
    ["404 (the session ended)", 404, "session_expired"],
    ["500", 500, "upstream_error"],
  ])("a tool call answer of %s is refused as %s", async (_l, status, code) => {
    const f = fakes({ script: { call: { status, headers: {} } } });
    expect(await refusal(f)).toEqual({ status: 502, code });
  });

  test.each([
    [
      "a content type that is neither JSON nor an event stream",
      {
        status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from("<html>"),
      },
    ],
    ["no content type", { status: 200, headers: {}, body: Buffer.from("{}") }],
    [
      "JSON that does not parse",
      {
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from("{nope"),
      },
    ],
    [
      "bytes that are not UTF-8",
      {
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from([0xff, 0xfe]),
      },
    ],
    ["a message with another id", json({ jsonrpc: "2.0", id: 7, result: {} })],
    ["a message that is not JSON-RPC 2.0", json({ id: 2, result: {} })],
    [
      "a message with neither result nor error",
      json({ jsonrpc: "2.0", id: 2 }),
    ],
    ["an event stream with no answer", sse({ jsonrpc: "2.0", method: "ping" })],
    ["a JSON array", json([CALL_OK])],
    [
      "a result that is not an object",
      json({ jsonrpc: "2.0", id: 2, result: 5 }),
    ],
  ])("%s is refused as a bad upstream response", async (_l, reply) => {
    const f = fakes({ script: { call: reply as Reply } });
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "bad_upstream_response",
    });
    expect(f.wire.at(-1)?.label).toBe("DELETE");
  });

  test("a transport failure is a 502 upstream_unreachable without the error's message", async () => {
    const f = fakes({
      script: { initialize: new Error("connect ECONNREFUSED 10.1.2.3:443") },
    });
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "upstream_unreachable",
    });
  });

  test("a transport timeout keeps its own code", async () => {
    const f = fakes({
      script: { call: new CapabilityError(504, "upstream_timeout") },
    });
    expect(await refusal(f)).toEqual({ status: 504, code: "upstream_timeout" });
  });

  test("a response over the byte cap keeps its own code", async () => {
    const f = fakes({
      script: { call: new CapabilityError(502, "response_too_large") },
    });
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "response_too_large",
    });
  });
});

describe("the caps of one call", () => {
  test("a call sends at most four requests, whatever the server answers", async () => {
    const scripts: Script[] = [
      {},
      { call: sse(CALL_OK) },
      { call: { status: 500, headers: {} } },
      { initialized: { status: 500, headers: {} } },
    ];
    for (const script of scripts) {
      const f = fakes({ script });
      await call(f).catch(() => undefined);
      expect(f.send.mock.calls.length).toBeLessThanOrEqual(4);
    }
  });

  test("the whole session runs under one 18 s budget: a request is given only what is left of it", async () => {
    let clock = 1_000_000;
    const f = fakes({ now: () => clock });
    f.send.mockImplementation(async (req: TransportRequest) => {
      const rpc = record(f.wire, req);
      clock += 7_000;
      return (
        rpc?.method === "initialize"
          ? json(INIT_OK(), { "mcp-session-id": "s" })
          : accepted
      ) as TransportResponse;
    });
    // Each answer takes 7 s. The tool call starts at 14 s with 4 s left and
    // gets no more than that. Its answer (a 202) is no tool result.
    expect(await refusal(f)).toEqual({
      status: 502,
      code: "bad_upstream_response",
    });
    expect(f.wire.map((w) => w.req.timeoutMs)).toEqual([10_000, 10_000, 4_000]);
    // The budget is spent by then, so the session is not closed.
    expect(labels(f)).not.toContain("DELETE");
  });

  test("once the budget is spent no further request is sent", async () => {
    let clock = 1_000_000;
    const f = fakes({ now: () => clock });
    f.send.mockImplementation(async (req: TransportRequest) => {
      const rpc = record(f.wire, req);
      clock += 30_000;
      return (
        rpc?.method === "initialize"
          ? json(INIT_OK(), { "mcp-session-id": "s" })
          : accepted
      ) as TransportResponse;
    });
    expect(await refusal(f)).toEqual({ status: 504, code: "upstream_timeout" });
    expect(f.send).toHaveBeenCalledTimes(1);
  });
});
