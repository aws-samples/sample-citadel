/**
 * endpoints.test.ts — CIT-788: the MCP endpoints registered on an integration.
 * The agent names an endpoint and a tool; it never supplies a URL, a host, a
 * port or a scheme, and the endpoint lists the tools it may call.
 */
import { CapabilityError } from "../../broker";
import { resolveMcpEndpoint, secretNamePrefix } from "../endpoints";

const ORG = "org-a";
const REGION = "us-east-1";
const ACCOUNT = "123456789012";
const secretArn = (org = ORG, family = "cap-mcp", name = "mail") =>
  `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:/citadel/integrations/${org}/${family}/${name}-AbCdEf`;

const GOOD = {
  baseUrl: "https://mcp.example.com/mcp",
  tools: ["list_messages", "read_message"],
  secretArn: secretArn(),
};

function config(endpoint: unknown, name = "mail") {
  return { lambdaArn: "x", endpoints: { [name]: endpoint } };
}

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

const resolve = (endpoint: unknown, org = ORG) =>
  resolveMcpEndpoint(config(endpoint), "mail", org);

beforeEach(() => {
  process.env.AWS_REGION = REGION;
  process.env.ACCOUNT_ID = ACCOUNT;
});

describe("secretNamePrefix", () => {
  test("is the organisation's own cap-mcp path, not the cap-http one", () => {
    expect(secretNamePrefix("org-a")).toBe(
      "/citadel/integrations/org-a/cap-mcp/",
    );
  });
});

describe("resolveMcpEndpoint: what is registered", () => {
  test("resolves host, path, tools, secret and the default auth header", () => {
    const e = resolve(GOOD);
    expect(e.host).toBe("mcp.example.com");
    expect(e.path).toBe("/mcp");
    expect([...e.tools].sort()).toEqual(["list_messages", "read_message"]);
    expect(e.secretRef).toBe(secretArn());
    expect(e.authHeader).toBe("Authorization");
  });

  test("a base URL with no path is the root, and a trailing slash is dropped", () => {
    expect(resolve({ ...GOOD, baseUrl: "https://mcp.example.com" }).path).toBe(
      "/",
    );
    expect(
      resolve({ ...GOOD, baseUrl: "https://mcp.example.com/mcp/" }).path,
    ).toBe("/mcp");
  });

  test("an endpoint with no secret resolves with none", () => {
    const { secretArn: _drop, ...noSecret } = GOOD;
    expect(resolve(noSecret).secretRef).toBeUndefined();
  });

  test("a custom auth header is kept", () => {
    expect(resolve({ ...GOOD, authHeader: "X-Api-Key" }).authHeader).toBe(
      "X-Api-Key",
    );
  });

  test("a name that is not a plain name is a 400", () => {
    for (const name of [
      undefined,
      7,
      "",
      "Mail",
      "a b",
      "https://x.example/",
      "../x",
    ]) {
      expect(
        refusal(() => resolveMcpEndpoint(config(GOOD), name, ORG)),
      ).toEqual({ status: 400, code: "invalid_request" });
    }
  });

  test("a name nothing is registered under is a 403, and inherited names are not registered", () => {
    for (const name of ["payroll", "constructor", "valueof", "tostring"]) {
      expect(
        refusal(() => resolveMcpEndpoint(config(GOOD), name, ORG)),
      ).toEqual({ status: 403, code: "endpoint_not_registered" });
    }
    expect(
      refusal(() => resolveMcpEndpoint({ lambdaArn: "x" }, "mail", ORG)),
    ).toEqual({ status: 403, code: "endpoint_not_registered" });
  });
});

describe("resolveMcpEndpoint: an unsafe registration is refused on every call", () => {
  test.each([
    ["plain http", "http://mcp.example.com/mcp"],
    ["an IPv4 literal", "https://10.0.0.5/mcp"],
    ["a decimal IPv4 literal", "https://2130706433/mcp"],
    ["an IPv6 literal", "https://[::1]/mcp"],
    ["localhost", "https://localhost/mcp"],
    ["a port", "https://mcp.example.com:8443/mcp"],
    ["credentials", "https://user:pw@mcp.example.com/mcp"],
    ["a query", "https://mcp.example.com/mcp?x=1"],
    ["a fragment", "https://mcp.example.com/mcp#x"],
    ["a backslash", "https://mcp.example.com\\@evil.example/mcp"],
    ["a dot segment", "https://mcp.example.com/a/../mcp"],
    ["an encoded dot segment", "https://mcp.example.com/a/%2e%2e/mcp"],
    ["a trailing dot host", "https://mcp.example.com./mcp"],
    ["no URL at all", 42],
  ])("%s", (_label, baseUrl) => {
    expect(refusal(() => resolve({ ...GOOD, baseUrl }))).toEqual({
      status: 403,
      code: "endpoint_invalid",
    });
  });

  test("a registration that is not an object", () => {
    for (const reg of [null, "x", 3, ["a"]]) {
      expect(refusal(() => resolve(reg))).toEqual({
        status: 403,
        code: "endpoint_invalid",
      });
    }
  });

  test.each([
    ["no tools", undefined],
    ["an empty list", []],
    ["a string", "list_messages"],
    ["a non-string tool", ["list_messages", 3]],
    ["a tool name with a space", ["list messages"]],
    ["a tool name with a slash", ["a/b"]],
    ["an empty tool name", [""]],
    ["a tool name over 64 characters", ["a".repeat(65)]],
    ["more than 64 tools", Array.from({ length: 65 }, (_, i) => `tool_${i}`)],
  ])("%s", (_label, tools) => {
    expect(refusal(() => resolve({ ...GOOD, tools }))).toEqual({
      status: 403,
      code: "endpoint_invalid",
    });
  });

  test.each([
    "host",
    "content-type",
    "Content-Length",
    "accept",
    "user-agent",
    "mcp-session-id",
    "MCP-Protocol-Version",
    "bad header",
  ])("an auth header of %s", (authHeader) => {
    expect(refusal(() => resolve({ ...GOOD, authHeader }))).toEqual({
      status: 403,
      code: "endpoint_invalid",
    });
  });
});

describe("resolveMcpEndpoint: the secret", () => {
  test("another organisation's cap-mcp secret is refused", () => {
    expect(
      refusal(() => resolve({ ...GOOD, secretArn: secretArn("org-b") })),
    ).toEqual({ status: 403, code: "endpoint_invalid" });
  });

  test("a secret under the organisation's cap-http path is refused: the two brokers do not share secrets", () => {
    expect(
      refusal(() =>
        resolve({ ...GOOD, secretArn: secretArn(ORG, "cap-http") }),
      ),
    ).toEqual({ status: 403, code: "endpoint_invalid" });
  });

  test("a connector secret outside any cap-mcp path is refused", () => {
    const arn = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:/citadel/integrations/${ORG}/mcp_server-abc-AbCdEf`;
    expect(refusal(() => resolve({ ...GOOD, secretArn: arn }))).toEqual({
      status: 403,
      code: "endpoint_invalid",
    });
  });

  test("another account or region is refused", () => {
    for (const arn of [
      secretArn().replace(ACCOUNT, "999999999999"),
      secretArn().replace(REGION, "eu-west-1"),
    ]) {
      expect(refusal(() => resolve({ ...GOOD, secretArn: arn }))).toEqual({
        status: 403,
        code: "endpoint_invalid",
      });
    }
  });

  test("a traversal or an empty name under the path is refused", () => {
    for (const arn of [
      secretArn(ORG, "cap-mcp", "../mail"),
      `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:/citadel/integrations/${ORG}/cap-mcp/`,
      secretArn(ORG, "cap-mcp", "a//b"),
    ]) {
      expect(refusal(() => resolve({ ...GOOD, secretArn: arn }))).toEqual({
        status: 403,
        code: "endpoint_invalid",
      });
    }
  });

  test("a secret that is not a string is refused", () => {
    expect(refusal(() => resolve({ ...GOOD, secretArn: 5 }))).toEqual({
      status: 403,
      code: "endpoint_invalid",
    });
  });

  test("with no region or account in the environment nothing resolves", () => {
    delete process.env.ACCOUNT_ID;
    expect(refusal(() => resolve(GOOD))).toEqual({
      status: 403,
      code: "endpoint_invalid",
    });
  });
});
