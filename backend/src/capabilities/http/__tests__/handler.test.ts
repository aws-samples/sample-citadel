/**
 * handler.test.ts — CIT-785: the cap-http capability, behind a fake resolver,
 * a fake secret store and a fake transport. Each refusal is shown to happen
 * before the step after it: before the DNS lookup, before the secret read, and
 * before any request is sent.
 */
import { CapabilityError, type CapabilityContext } from "../../broker";
import {
  createHttpHandler,
  HTTP_CAPABILITY,
  HTTP_LIMITS,
  type HttpCapabilityDeps,
} from "../handler";
import type { TransportRequest, TransportResponse } from "../transport";

const REGION = "us-east-1";
const ACCOUNT = "123456789012";
const ORG_A = "org-a";
const ORG_B = "org-b";
const secretArn = (org: string, name = "billing") =>
  `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:/citadel/integrations/${org}/cap-http/${name}-AbCdEf`;

function ctx(
  endpoints: Record<string, unknown> | undefined,
  orgId = ORG_A,
): CapabilityContext {
  return {
    capability: HTTP_CAPABILITY,
    integrationId: "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10",
    orgId,
    config: { lambdaArn: "x", ...(endpoints ? { endpoints } : {}) },
    requestId: "req-1",
  };
}

const BILLING = {
  baseUrl: "https://api.example.com/v1",
  methods: ["GET", "POST"],
  secretArn: secretArn(ORG_A),
};

interface Fakes {
  deps: HttpCapabilityDeps;
  resolve: jest.Mock;
  secret: jest.Mock;
  send: jest.Mock;
}

function fakes(
  opts: {
    answers?: { address: string; family: 4 | 6 }[] | Error;
    secret?: string | undefined | Error;
    response?: Partial<TransportResponse> | Error;
  } = {},
): Fakes {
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
  const send = jest.fn(async (_req: TransportRequest) => {
    if (opts.response instanceof Error) throw opts.response;
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: Buffer.from('{"ok":true}'),
      ...opts.response,
    } as TransportResponse;
  });
  return {
    deps: { resolveHost: resolve, readSecret: secret, transport: send },
    resolve,
    secret,
    send,
  };
}

async function call(
  f: Fakes,
  request: Record<string, unknown>,
  context: CapabilityContext = ctx({ billing: BILLING }),
) {
  return createHttpHandler(f.deps)(context, request);
}

async function refusal(
  f: Fakes,
  request: Record<string, unknown>,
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

beforeEach(() => {
  process.env.AWS_REGION = REGION;
  process.env.ACCOUNT_ID = ACCOUNT;
});

describe("the broker's definition", () => {
  test("the capability is named http and its caps are per integration", () => {
    expect(HTTP_CAPABILITY).toBe("http");
    expect(HTTP_LIMITS).toEqual({ perMinute: 60, perDay: 5000 });
  });
});

describe("a registered call", () => {
  test("sends the request to the checked address, under the registered host and base path", async () => {
    const f = fakes();
    const out = (await call(f, {
      endpoint: "billing",
      path: "/invoices/42",
      query: { expand: "lines" },
    })) as Record<string, unknown>;

    expect(f.resolve).toHaveBeenCalledWith("api.example.com");
    expect(f.send).toHaveBeenCalledTimes(1);
    const sent = f.send.mock.calls[0][0] as TransportRequest;
    expect(sent.hostname).toBe("api.example.com");
    expect(sent.address).toBe("93.184.216.34");
    expect(sent.family).toBe(4);
    expect(sent.method).toBe("GET");
    expect(sent.path).toBe("/v1/invoices/42?expand=lines");
    expect(sent.headers["user-agent"]).toBe("citadel-cap-http/1");
    expect(sent.body).toBeUndefined();
    expect(sent.timeoutMs).toBeGreaterThan(0);
    expect(sent.maxResponseBytes).toBeGreaterThan(0);
    expect(out).toEqual({
      status: 200,
      headers: { contentType: "application/json" },
      bodyEncoding: "utf8",
      body: '{"ok":true}',
    });
  });

  test("the credential from the secret goes in the registered header", async () => {
    const f = fakes();
    await call(f, { endpoint: "billing", path: "/x" });
    expect(f.secret).toHaveBeenCalledWith(secretArn(ORG_A));
    const sent = f.send.mock.calls[0][0] as TransportRequest;
    expect(sent.headers.Authorization).toBe("Bearer s3cr3t-token");
  });

  test("a registered header name other than Authorization is used", async () => {
    const f = fakes({ secret: JSON.stringify({ value: "key-123" }) });
    await call(
      f,
      { endpoint: "billing", path: "/x" },
      ctx({ billing: { ...BILLING, authHeader: "X-Api-Key" } }),
    );
    const sent = f.send.mock.calls[0][0] as TransportRequest;
    expect(sent.headers["X-Api-Key"]).toBe("key-123");
    expect(sent.headers.Authorization).toBeUndefined();
  });

  test("an endpoint with no secret sends no credential and reads no secret", async () => {
    const f = fakes();
    const { secretArn: _drop, ...open } = BILLING;
    await call(f, { endpoint: "open", path: "/x" }, ctx({ open }));
    expect(f.secret).not.toHaveBeenCalled();
    const sent = f.send.mock.calls[0][0] as TransportRequest;
    expect(Object.keys(sent.headers).map((k) => k.toLowerCase())).not.toContain(
      "authorization",
    );
  });

  test("a POST with an object body is sent as JSON", async () => {
    const f = fakes();
    await call(f, {
      endpoint: "billing",
      method: "POST",
      path: "/invoices",
      body: { amount: 5 },
    });
    const sent = f.send.mock.calls[0][0] as TransportRequest;
    expect(sent.method).toBe("POST");
    expect(sent.headers["content-type"]).toBe("application/json");
    expect(sent.body?.toString()).toBe('{"amount":5}');
  });

  test("a string body keeps the content type the agent names", async () => {
    const f = fakes();
    await call(f, {
      endpoint: "billing",
      method: "POST",
      path: "/invoices",
      body: "a=1",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    const sent = f.send.mock.calls[0][0] as TransportRequest;
    expect(sent.headers["content-type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(sent.body?.toString()).toBe("a=1");
  });

  test("an upstream error status is returned as data, not thrown", async () => {
    const f = fakes({ response: { status: 503, body: Buffer.from("down") } });
    const out = (await call(f, { endpoint: "billing", path: "/x" })) as {
      status: number;
      body: string;
    };
    expect(out.status).toBe(503);
    expect(out.body).toBe("down");
  });

  test("a body that is not UTF-8 is returned base64", async () => {
    const f = fakes({
      response: {
        headers: { "content-type": "application/pdf" },
        body: Buffer.from([0xff, 0xfe, 0x00, 0x80]),
      },
    });
    const out = (await call(f, { endpoint: "billing", path: "/x" })) as {
      body: string;
      bodyEncoding: string;
    };
    expect(out.bodyEncoding).toBe("base64");
    expect(Buffer.from(out.body, "base64")).toEqual(
      Buffer.from([0xff, 0xfe, 0x00, 0x80]),
    );
  });

  test("only a short list of response headers reaches the agent", async () => {
    const f = fakes({
      response: {
        headers: {
          "content-type": "text/plain",
          etag: '"v1"',
          "last-modified": "Wed, 01 Jan 2026 00:00:00 GMT",
          "retry-after": "5",
          "set-cookie": ["session=abc"],
          "x-internal": "yes",
          location: "http://internal/",
        },
      },
    });
    const out = (await call(f, { endpoint: "billing", path: "/x" })) as {
      headers: Record<string, string>;
    };
    expect(out.headers).toEqual({
      contentType: "text/plain",
      etag: '"v1"',
      lastModified: "Wed, 01 Jan 2026 00:00:00 GMT",
      retryAfter: "5",
    });
  });
});

describe("a request that names more than an endpoint and a path is refused before anything goes out", () => {
  test.each([
    [
      "a url key",
      { endpoint: "billing", path: "/x", url: "https://evil.example/" },
    ],
    ["a host key", { endpoint: "billing", path: "/x", host: "evil.example" }],
    ["a port key", { endpoint: "billing", path: "/x", port: 8080 }],
    ["an auth key", { endpoint: "billing", path: "/x", secretArn: "x" }],
  ])("%s", async (_label, request) => {
    const f = fakes();
    expect(await refusal(f, request)).toEqual({
      status: 400,
      code: "invalid_request",
    });
    nothingWentOut(f);
  });

  test.each([
    [
      "a full URL as the endpoint",
      { endpoint: "https://evil.example/", path: "/x" },
    ],
    ["a missing endpoint", { path: "/x" }],
    ["a non-string endpoint", { endpoint: 7, path: "/x" }],
    ["a missing path", { endpoint: "billing" }],
    ["a lower-case method", { endpoint: "billing", path: "/x", method: "get" }],
    [
      "a method that is not a string",
      { endpoint: "billing", path: "/x", method: 7 },
    ],
    ["an unknown method", { endpoint: "billing", path: "/x", method: "TRACE" }],
  ])("%s", async (_label, request) => {
    const f = fakes();
    const r = await refusal(f, request);
    expect(r.status).toBe(400);
    nothingWentOut(f);
  });

  test("a full URL as the path", async () => {
    const f = fakes();
    expect(
      await refusal(f, { endpoint: "billing", path: "https://evil.example/x" }),
    ).toEqual({ status: 400, code: "invalid_path" });
    nothingWentOut(f);
  });

  test("a path that climbs out of the base path", async () => {
    const f = fakes();
    expect(
      await refusal(f, { endpoint: "billing", path: "/../../admin" }),
    ).toEqual({ status: 400, code: "invalid_path" });
    nothingWentOut(f);
  });
});

describe("unregistered and unsafe targets are refused before anything goes out", () => {
  test("an endpoint that is not registered on the integration", async () => {
    const f = fakes();
    expect(await refusal(f, { endpoint: "payroll", path: "/x" })).toEqual({
      status: 403,
      code: "endpoint_not_registered",
    });
    nothingWentOut(f);
  });

  test("an integration with no endpoints at all", async () => {
    const f = fakes();
    expect(
      await refusal(f, { endpoint: "billing", path: "/x" }, ctx(undefined)),
    ).toEqual({ status: 403, code: "endpoint_not_registered" });
    nothingWentOut(f);
  });

  test("an endpoint of another integration's organisation is not visible: only this integration's endpoints count", async () => {
    const f = fakes();
    // The integration of org-b registered nothing; org-a's "billing" is not reachable from it.
    expect(
      await refusal(
        f,
        { endpoint: "billing", path: "/x" },
        ctx({ other: BILLING }, ORG_B),
      ),
    ).toEqual({ status: 403, code: "endpoint_not_registered" });
    nothingWentOut(f);
  });

  test("a method the endpoint does not allow", async () => {
    const f = fakes();
    expect(
      await refusal(f, { endpoint: "billing", method: "DELETE", path: "/x" }),
    ).toEqual({ status: 405, code: "method_not_allowed" });
    nothingWentOut(f);
  });

  test.each([
    ["plain http", { baseUrl: "http://api.example.com/v1" }],
    ["a registered IP literal", { baseUrl: "https://10.0.0.5/v1" }],
    [
      "the metadata address as a host",
      { baseUrl: "https://169.254.169.254/latest" },
    ],
    ["a registered port", { baseUrl: "https://api.example.com:8443/v1" }],
  ])("a registration with %s", async (_label, patch) => {
    const f = fakes();
    expect(
      await refusal(
        f,
        { endpoint: "billing", path: "/x" },
        ctx({ billing: { ...BILLING, ...patch } }),
      ),
    ).toEqual({ status: 403, code: "endpoint_invalid" });
    nothingWentOut(f);
  });

  test("a secret of another organisation named in this organisation's integration", async () => {
    const f = fakes();
    expect(
      await refusal(
        f,
        { endpoint: "billing", path: "/x" },
        ctx({ billing: { ...BILLING, secretArn: secretArn(ORG_A) } }, ORG_B),
      ),
    ).toEqual({ status: 403, code: "endpoint_invalid" });
    nothingWentOut(f);
  });
});

describe("a host that resolves somewhere private is refused before the secret is read and before any request", () => {
  test.each([
    ["a private address", [{ address: "10.1.2.3", family: 4 as const }]],
    ["loopback", [{ address: "127.0.0.1", family: 4 as const }]],
    [
      "the instance metadata address",
      [{ address: "169.254.169.254", family: 4 as const }],
    ],
    [
      "the container credentials address",
      [{ address: "169.254.170.2", family: 4 as const }],
    ],
    [
      "the IPv6 metadata address",
      [{ address: "fd00:ec2::254", family: 6 as const }],
    ],
    [
      "an IPv4-mapped IPv6 address",
      [{ address: "::ffff:10.0.0.1", family: 6 as const }],
    ],
    [
      "a public and a private address together",
      [
        { address: "93.184.216.34", family: 4 as const },
        { address: "10.0.0.5", family: 4 as const },
      ],
    ],
    ["an empty answer", []],
  ])("%s", async (_label, answers) => {
    const f = fakes({ answers });
    expect(await refusal(f, { endpoint: "billing", path: "/x" })).toEqual({
      status: 403,
      code: "target_blocked",
    });
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.secret).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  test("a lookup that fails is 502 dns_failed and its message is not passed on", async () => {
    const f = fakes({
      answers: new Error("getaddrinfo ENOTFOUND api.example.com"),
    });
    const r = await refusal(f, { endpoint: "billing", path: "/x" });
    expect(r).toEqual({ status: 502, code: "dns_failed" });
    expect(f.secret).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
});

describe("a redirect is refused", () => {
  test.each([[301], [302], [303], [307], [308]])(
    "status %i is 502 redirect_refused and the location is not followed or shown",
    async (status) => {
      const f = fakes({
        response: {
          status,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
          body: Buffer.from("moved"),
        },
      });
      const err = await call(f, { endpoint: "billing", path: "/x" }).catch(
        (e) => e,
      );
      expect(err).toBeInstanceOf(CapabilityError);
      expect(err).toMatchObject({ status: 502, code: "redirect_refused" });
      expect(JSON.stringify(err)).not.toContain("169.254");
      expect(f.send).toHaveBeenCalledTimes(1);
    },
  );

  test("a 304 is not a redirect that can be followed, and is refused the same way", async () => {
    const f = fakes({ response: { status: 304, headers: {} } });
    await expect(
      call(f, { endpoint: "billing", path: "/x" }),
    ).rejects.toMatchObject({ code: "redirect_refused" });
  });
});

describe("the agent cannot set what the broker owns", () => {
  test.each([
    ["authorization"],
    ["Authorization"],
    ["host"],
    ["cookie"],
    ["content-length"],
    ["transfer-encoding"],
    ["x-forwarded-for"],
    ["x-api-key"],
    ["user-agent"],
    ["connection"],
  ])("the header %s is refused", async (name) => {
    const f = fakes();
    expect(
      await refusal(f, {
        endpoint: "billing",
        path: "/x",
        headers: { [name]: "v" },
      }),
    ).toEqual({ status: 400, code: "header_not_allowed" });
    nothingWentOut(f);
  });

  test.each([
    ["a value with a newline", { accept: "a\r\nX-Evil: 1" }],
    ["a value that is not a string", { accept: 7 }],
    ["a value over 256 characters", { accept: "a".repeat(257) }],
    ["a repeated name in two cases", { accept: "a", Accept: "b" }],
  ])("%s", async (_label, headers) => {
    const f = fakes();
    expect(
      (await refusal(f, { endpoint: "billing", path: "/x", headers })).status,
    ).toBe(400);
    nothingWentOut(f);
  });

  test("headers that is not an object is refused", async () => {
    const f = fakes();
    expect(
      (await refusal(f, { endpoint: "billing", path: "/x", headers: ["a"] }))
        .status,
    ).toBe(400);
    nothingWentOut(f);
  });

  test("an allowed header is passed on in lower case", async () => {
    const f = fakes();
    await call(f, {
      endpoint: "billing",
      path: "/x",
      headers: { Accept: "text/csv" },
    });
    expect((f.send.mock.calls[0][0] as TransportRequest).headers.accept).toBe(
      "text/csv",
    );
  });
});

describe("bodies", () => {
  test.each([["GET"], ["HEAD"], ["DELETE"]])(
    "a body on %s is refused",
    async (method) => {
      const f = fakes();
      const cx = ctx({
        billing: { ...BILLING, methods: ["GET", "HEAD", "DELETE", "POST"] },
      });
      expect(
        await refusal(
          f,
          { endpoint: "billing", method, path: "/x", body: "a" },
          cx,
        ),
      ).toEqual({ status: 400, code: "body_not_allowed" });
      nothingWentOut(f);
    },
  );

  test.each([
    ["a number", 7],
    ["null", null],
    ["a boolean", true],
  ])("a body that is %s is refused", async (_label, body) => {
    const f = fakes();
    expect(
      (
        await refusal(f, {
          endpoint: "billing",
          method: "POST",
          path: "/x",
          body,
        })
      ).status,
    ).toBe(400);
    nothingWentOut(f);
  });
});

describe("the credential", () => {
  test("a secret that cannot be read stops the call before any request", async () => {
    const f = fakes({
      secret: new Error("AccessDenied: arn:aws:secretsmanager:..."),
    });
    const err = await call(f, { endpoint: "billing", path: "/x" }).catch(
      (e) => e,
    );
    expect(err).toMatchObject({ status: 502, code: "auth_secret_unavailable" });
    expect(String(err.message)).not.toContain("arn:");
    expect(f.send).not.toHaveBeenCalled();
  });

  test("a secret that does not exist stops the call before any request", async () => {
    const f = fakes({ secret: undefined });
    await expect(
      call(f, { endpoint: "billing", path: "/x" }),
    ).rejects.toMatchObject({ status: 502, code: "auth_secret_unavailable" });
    expect(f.send).not.toHaveBeenCalled();
  });

  test.each([
    ["not JSON", "Bearer abc"],
    ["a JSON array", "[]"],
    ["an object without value", JSON.stringify({ apiToken: "x" })],
    ["a value that is not a string", JSON.stringify({ value: 7 })],
    ["an empty value", JSON.stringify({ value: "" })],
    ["a value with a newline", JSON.stringify({ value: "a\r\nX-Evil: 1" })],
    [
      "a value over 4096 characters",
      JSON.stringify({ value: "a".repeat(4097) }),
    ],
  ])(
    "a secret that is %s is refused before any request",
    async (_label, secret) => {
      const f = fakes({ secret });
      await expect(
        call(f, { endpoint: "billing", path: "/x" }),
      ).rejects.toMatchObject({ status: 502, code: "auth_secret_invalid" });
      expect(f.send).not.toHaveBeenCalled();
    },
  );

  test("the secret value never appears in a result or an error", async () => {
    const ok = fakes();
    const out = await call(ok, { endpoint: "billing", path: "/x" });
    expect(JSON.stringify(out)).not.toContain("s3cr3t-token");

    const failing = fakes({
      response: new CapabilityError(502, "upstream_unreachable"),
    });
    const err = await call(failing, { endpoint: "billing", path: "/x" }).catch(
      (e) => e,
    );
    expect(JSON.stringify(err)).not.toContain("s3cr3t-token");
    expect(String(err.message)).not.toContain("s3cr3t-token");
  });
});

describe("failures of the exchange", () => {
  test("an error of the transport is passed on as it is", async () => {
    const f = fakes({ response: new CapabilityError(504, "upstream_timeout") });
    await expect(
      call(f, { endpoint: "billing", path: "/x" }),
    ).rejects.toMatchObject({ status: 504, code: "upstream_timeout" });
  });

  test("a transport that fails with another kind of error is 502 upstream_unreachable", async () => {
    const f = fakes({ response: new Error("socket hang up 10.0.0.1:443") });
    const err = await call(f, { endpoint: "billing", path: "/x" }).catch(
      (e) => e,
    );
    expect(err).toMatchObject({ status: 502, code: "upstream_unreachable" });
    expect(String(err.message)).not.toContain("10.0.0.1");
  });
});
