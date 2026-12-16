/**
 * endpoints.test.ts — CIT-785: the endpoints registered on an integration, and
 * the path an agent may ask for on one of them. The agent names an endpoint and
 * a path; it never supplies a URL, a host, a port or a scheme.
 */
import { CapabilityError } from "../../broker";
import {
  buildOutboundPath,
  resolveEndpoint,
  secretNamePrefix,
} from "../endpoints";

const ORG = "org-a";
const REGION = "us-east-1";
const SECRET_ARN = `arn:aws:secretsmanager:${REGION}:123456789012:secret:/citadel/integrations/${ORG}/cap-http/billing-AbCdEf`;

// describe-time setup below resolves endpoints, so the environment is set first.
process.env.AWS_REGION = REGION;
process.env.ACCOUNT_ID = "123456789012";

function config(endpoint: Record<string, unknown>, name = "billing") {
  return { lambdaArn: "x", endpoints: { [name]: endpoint } };
}

const GOOD = {
  baseUrl: "https://api.example.com/v1",
  methods: ["GET", "POST"],
  secretArn: SECRET_ARN,
};

function refusal(fn: () => unknown): { status: number; code: string } {
  try {
    fn();
  } catch (err) {
    if (err instanceof CapabilityError) {
      return { status: err.status, code: err.code };
    }
    throw err;
  }
  throw new Error("expected a CapabilityError");
}

beforeEach(() => {
  process.env.AWS_REGION = REGION;
  process.env.ACCOUNT_ID = "123456789012";
});

describe("resolveEndpoint: what is registered", () => {
  test("resolves a registered endpoint to its host, base path, methods and auth", () => {
    const e = resolveEndpoint(config(GOOD), "billing", ORG);
    expect(e.host).toBe("api.example.com");
    expect(e.basePath).toBe("/v1");
    expect([...e.methods].sort()).toEqual(["GET", "POST"]);
    expect(e.secretRef).toBe(SECRET_ARN);
    expect(e.authHeader).toBe("Authorization");
  });

  test("an endpoint with no secret and no base path resolves", () => {
    const e = resolveEndpoint(
      config({ baseUrl: "https://api.example.com", methods: ["GET"] }),
      "billing",
      ORG,
    );
    expect(e.basePath).toBe("");
    expect(e.secretRef).toBeUndefined();
  });

  test("a trailing slash on the base path is dropped", () => {
    const e = resolveEndpoint(
      config({ ...GOOD, baseUrl: "https://api.example.com/v1/" }),
      "billing",
      ORG,
    );
    expect(e.basePath).toBe("/v1");
  });

  test("the host is lower-cased", () => {
    const e = resolveEndpoint(
      config({ ...GOOD, baseUrl: "https://API.Example.COM/v1" }),
      "billing",
      ORG,
    );
    expect(e.host).toBe("api.example.com");
  });

  test("a custom auth header name is used", () => {
    const e = resolveEndpoint(
      config({ ...GOOD, authHeader: "X-Api-Key" }),
      "billing",
      ORG,
    );
    expect(e.authHeader).toBe("X-Api-Key");
  });

  test.each([[undefined], [null], ["billing"], [[]], [{}], [{ other: GOOD }]])(
    "an unregistered endpoint (config.endpoints = %j) is refused 403",
    (eps) => {
      expect(
        refusal(() =>
          resolveEndpoint({ lambdaArn: "x", endpoints: eps }, "billing", ORG),
        ),
      ).toEqual({ status: 403, code: "endpoint_not_registered" });
    },
  );

  test("no config.endpoints at all is refused", () => {
    expect(
      refusal(() => resolveEndpoint({ lambdaArn: "x" }, "billing", ORG)),
    ).toEqual({ status: 403, code: "endpoint_not_registered" });
  });

  test.each([["__proto__"], ["toString"], ["hasOwnProperty"]])(
    "an endpoint name that is an Object.prototype member (%s) is refused 400",
    (name) => {
      expect(refusal(() => resolveEndpoint(config(GOOD), name, ORG))).toEqual({
        status: 400,
        code: "invalid_request",
      });
    },
  );

  test("a lower-case Object.prototype member name is not registered (own properties only)", () => {
    expect(
      refusal(() => resolveEndpoint(config(GOOD), "constructor", ORG)),
    ).toEqual({ status: 403, code: "endpoint_not_registered" });
  });

  test.each([
    [""],
    ["Billing"],
    ["a b"],
    ["../x"],
    ["billing/x"],
    ["x".repeat(49)],
    [7],
    [undefined],
  ])(
    "an endpoint name that is not a plain name (%j) is refused 400",
    (name) => {
      expect(
        refusal(() => resolveEndpoint(config(GOOD), name as string, ORG)),
      ).toEqual({ status: 400, code: "invalid_request" });
    },
  );
});

describe("resolveEndpoint: a registration that is unsafe is refused", () => {
  test.each([
    ["http scheme", { baseUrl: "http://api.example.com/v1" }],
    ["ftp scheme", { baseUrl: "ftp://api.example.com/v1" }],
    ["no scheme", { baseUrl: "api.example.com/v1" }],
    ["file scheme", { baseUrl: "file:///etc/passwd" }],
    ["a port", { baseUrl: "https://api.example.com:8443/v1" }],
    [
      "the default port spelled out",
      { baseUrl: "https://api.example.com:443/v1" },
    ],
    ["credentials in the URL", { baseUrl: "https://u:p@api.example.com/v1" }],
    ["a query string", { baseUrl: "https://api.example.com/v1?x=1" }],
    ["a fragment", { baseUrl: "https://api.example.com/v1#x" }],
    ["an IPv4 literal", { baseUrl: "https://93.184.216.34/v1" }],
    ["the metadata address", { baseUrl: "https://169.254.169.254/latest" }],
    ["a decimal IPv4 literal", { baseUrl: "https://2130706433/" }],
    ["a hex IPv4 literal", { baseUrl: "https://0x7f000001/" }],
    ["an IPv6 literal", { baseUrl: "https://[2606:4700::1111]/" }],
    ["localhost", { baseUrl: "https://localhost/" }],
    ["a name with no dot", { baseUrl: "https://intranet/" }],
    ["a trailing-dot name", { baseUrl: "https://api.example.com./v1" }],
    [
      "a dot-dot in the base path",
      { baseUrl: "https://api.example.com/a/../b" },
    ],
    [
      "an encoded dot-dot in the base path",
      { baseUrl: "https://api.example.com/a/%2e%2e/b" },
    ],
    ["a backslash", { baseUrl: "https://api.example.com\\@evil.example/v1" }],
    [
      "a semicolon segment in the base path",
      { baseUrl: "https://api.example.com/a/..;/b" },
    ],
    [
      "an encoded semicolon in the base path",
      { baseUrl: "https://api.example.com/a/..%3b/b" },
    ],
    [
      "an encoded percent in the base path",
      { baseUrl: "https://api.example.com/a/%252e%252e/b" },
    ],
    ["a missing baseUrl", { baseUrl: undefined }],
    ["a non-string baseUrl", { baseUrl: 7 }],
    ["no methods", { methods: [] }],
    ["methods that is not a list", { methods: "GET" }],
    ["a method that is not allowed", { methods: ["GET", "TRACE"] }],
    ["a CONNECT method", { methods: ["CONNECT"] }],
    ["a lower-case method", { methods: ["get"] }],
    ["an auth header with a space", { authHeader: "X Api Key" }],
    ["an auth header that is Host", { authHeader: "Host" }],
    ["an auth header that is Cookie", { authHeader: "cookie" }],
    ["an auth header that is Content-Length", { authHeader: "Content-Length" }],
    ["an auth header that is Content-Type", { authHeader: "content-type" }],
    [
      "an auth header that is Transfer-Encoding",
      { authHeader: "Transfer-Encoding" },
    ],
  ])("%s is refused 403 endpoint_invalid", (_label, patch) => {
    expect(
      refusal(() =>
        resolveEndpoint(config({ ...GOOD, ...patch }), "billing", ORG),
      ),
    ).toEqual({ status: 403, code: "endpoint_invalid" });
  });
});

describe("resolveEndpoint: the secret of an endpoint stays in its own organisation", () => {
  test("the name prefix of an organisation's cap-http secrets", () => {
    expect(secretNamePrefix("org-a")).toBe(
      "/citadel/integrations/org-a/cap-http/",
    );
  });

  test.each([["AWS_REGION"], ["ACCOUNT_ID"]])(
    "a secret is refused when %s is not configured (fail closed)",
    (name) => {
      delete process.env[name];
      expect(
        refusal(() => resolveEndpoint(config(GOOD), "billing", ORG)),
      ).toEqual({ status: 403, code: "endpoint_invalid" });
    },
  );

  test("a secret of another organisation is refused", () => {
    const other = SECRET_ARN.replace(`/${ORG}/`, "/org-b/");
    expect(
      refusal(() =>
        resolveEndpoint(config({ ...GOOD, secretArn: other }), "billing", ORG),
      ),
    ).toEqual({ status: 403, code: "endpoint_invalid" });
  });

  test("a secret of the organisation that is not under cap-http is refused (a connector's credentials)", () => {
    const connector = `arn:aws:secretsmanager:${REGION}:123456789012:secret:/citadel/integrations/${ORG}/jira-1234-AbCdEf`;
    expect(
      refusal(() =>
        resolveEndpoint(
          config({ ...GOOD, secretArn: connector }),
          "billing",
          ORG,
        ),
      ),
    ).toEqual({ status: 403, code: "endpoint_invalid" });
  });

  test.each([
    [
      "an agent secret",
      `arn:aws:secretsmanager:${REGION}:123456789012:secret:/citadel/agents/${ORG}/cap-http/x-AbCdEf`,
    ],
    [
      "another account",
      `arn:aws:secretsmanager:${REGION}:999999999999:secret:/citadel/integrations/${ORG}/cap-http/x-AbCdEf`,
    ],
    [
      "another region",
      `arn:aws:secretsmanager:eu-west-1:123456789012:secret:/citadel/integrations/${ORG}/cap-http/x-AbCdEf`,
    ],
    ["a bare name", `/citadel/integrations/${ORG}/cap-http/x`],
    [
      "a traversal",
      `arn:aws:secretsmanager:${REGION}:123456789012:secret:/citadel/integrations/${ORG}/cap-http/../../org-b/x`,
    ],
    [
      "a name that only starts like the organisation",
      `arn:aws:secretsmanager:${REGION}:123456789012:secret:/citadel/integrations/${ORG}x/cap-http/x`,
    ],
    [
      "an empty secret name",
      `arn:aws:secretsmanager:${REGION}:123456789012:secret:/citadel/integrations/${ORG}/cap-http/`,
    ],
    ["a non-string", 7],
    ["whitespace", `${SECRET_ARN} `],
  ])("%s is refused", (_label, secretArn) => {
    expect(
      refusal(() =>
        resolveEndpoint(config({ ...GOOD, secretArn }), "billing", ORG),
      ),
    ).toEqual({ status: 403, code: "endpoint_invalid" });
  });
});

describe("buildOutboundPath: the path an agent may ask for", () => {
  const e = resolveEndpoint(config(GOOD), "billing", ORG);

  test("joins the base path and the requested path", () => {
    expect(buildOutboundPath(e, "/invoices/42", undefined)).toBe(
      "/v1/invoices/42",
    );
  });

  test("the root of the base path is allowed", () => {
    expect(buildOutboundPath(e, "/", undefined)).toBe("/v1/");
  });

  test("with no base path the path stands as given", () => {
    const bare = resolveEndpoint(
      config({ ...GOOD, baseUrl: "https://api.example.com" }),
      "billing",
      ORG,
    );
    expect(buildOutboundPath(bare, "/x", undefined)).toBe("/x");
  });

  test("query parameters are encoded and appended", () => {
    expect(
      buildOutboundPath(e, "/search", { q: "a b&c", n: 3, on: true }),
    ).toBe("/v1/search?q=a+b%26c&n=3&on=true");
  });

  test("percent-escapes that are not traversal are accepted", () => {
    expect(buildOutboundPath(e, "/files/a%20b", undefined)).toBe(
      "/v1/files/a%20b",
    );
  });

  test.each([
    ["a full URL", "https://evil.example/x"],
    ["a scheme-relative URL", "//evil.example/x"],
    ["no leading slash", "invoices"],
    ["an empty path", ""],
    ["a dot-dot segment", "/../admin"],
    ["a dot-dot in the middle", "/a/../../admin"],
    ["a single dot segment", "/a/./b"],
    ["an encoded dot-dot", "/%2e%2e/admin"],
    ["an upper-case encoded dot-dot", "/%2E%2E/admin"],
    ["a half-encoded dot-dot", "/.%2e/admin"],
    ["a dot-dot with a path parameter", "/..;/x"],
    ["a dot-dot with an encoded path parameter", "/..%3b/x"],
    ["a dot-dot with an upper-case encoded path parameter", "/..%3B/x"],
    ["an encoded dot-dot with a path parameter", "/%2e%2e;/x"],
    ["a double-encoded dot-dot", "/%252e%252e/x"],
    ["a semicolon in a segment", "/a;b"],
    ["an encoded semicolon in a segment", "/a%3bb"],
    ["an encoded percent", "/a%25b"],
    ["an encoded slash", "/a%2fb"],
    ["an encoded backslash", "/a%5cb"],
    ["an encoded NUL", "/a%00b"],
    ["an encoded newline", "/a%0ab"],
    ["a bad percent escape", "/a%zzb"],
    ["a trailing percent", "/a%"],
    ["a question mark", "/a?x=1"],
    ["a fragment", "/a#x"],
    ["a backslash", "/a\\b"],
    ["a space", "/a b"],
    ["a newline", "/a\nb"],
    ["a carriage return", "/a\rb"],
    ["a tab", "/a\tb"],
    ["a non-ASCII character", "/caf\u00e9"],
    ["a double slash", "/a//b"],
    ["a non-string", 7 as unknown as string],
    ["a path over 1024 characters", "/" + "a".repeat(1024)],
  ])("%s is refused 400", (_label, path) => {
    expect(refusal(() => buildOutboundPath(e, path, undefined))).toEqual({
      status: 400,
      code: "invalid_path",
    });
  });

  test.each([
    ["a nested object", { a: { b: 1 } }],
    ["an array", [1, 2]],
    ["a null value", { a: null }],
    ["an object value", { a: {} }],
    ["a key with a space", { "a b": "1" }],
    ["an empty key", { "": "1" }],
    ["a long key", { ["k".repeat(65)]: "1" }],
    ["a long value", { a: "v".repeat(513) }],
    [
      "too many parameters",
      Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, "v"])),
    ],
    ["a string instead of an object", "a=1"],
  ])("a query that is %s is refused 400", (_label, query) => {
    expect(refusal(() => buildOutboundPath(e, "/x", query))).toEqual({
      status: 400,
      code: "invalid_query",
    });
  });

  test("the result never changes the host: it is always a path under the base path", () => {
    const out = buildOutboundPath(e, "/a/b", { x: "1" });
    const url = new URL(out, "https://api.example.com");
    expect(url.origin).toBe("https://api.example.com");
    expect(url.pathname.startsWith("/v1/")).toBe(true);
  });
});
