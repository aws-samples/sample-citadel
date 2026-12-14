/**
 * cap-mcp-broker.test.ts — CIT-788: the deployed handler end to end, from the
 * signed request context to the (faked) socket. DynamoDB, Secrets Manager, DNS
 * and the HTTPS client are all faked: no test makes an AWS call or opens a
 * connection.
 *
 * The cases that matter most: a caller of another organisation gets nothing of
 * this organisation's, a tool that is not listed is not called, and each
 * unsafe target is refused with no secret read and no request sent.
 */
import { EventEmitter } from "node:events";
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { mockClient } from "aws-sdk-client-mock";

const lookupMock = jest.fn();
jest.mock("node:dns/promises", () => ({
  lookup: (...args: unknown[]) => lookupMock(...args),
}));
const httpsRequestMock = jest.fn();
// Only `request` is replaced: the AWS SDK clients still need https.Agent.
jest.mock("node:https", () => ({
  ...jest.requireActual("node:https"),
  request: (...args: unknown[]) => httpsRequestMock(...args),
}));

import { handler } from "../cap-mcp-broker";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const FUNCTION_ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-mcp-dev`;
const INT_A = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const INT_B = "7c2d9a44-1e5b-4f08-b6a3-52d8e0c4f711";
const secretArn = (org: string) =>
  `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:/citadel/integrations/${org}/cap-mcp/mail-AbCdEf`;

interface Row {
  PK: string;
  SK: string;
  integrationId: string;
  integrationType: string;
  status: string;
  orgId: string;
  config: Record<string, unknown>;
}

function integration(
  id: string,
  org: string,
  endpoints?: unknown,
  lambdaArn = FUNCTION_ARN,
): Row {
  return {
    PK: `ORG#${org}`,
    SK: `INTEGRATION#AWS_LAMBDA#${id}`,
    integrationId: id,
    integrationType: "AWS_LAMBDA",
    status: "CONFIGURED",
    orgId: org,
    config: {
      lambdaArn,
      region: REGION,
      toolSchema: "{}",
      ...(endpoints ? { endpoints } : {}),
    },
  };
}

const MAIL = (org: string) => ({
  mail: {
    baseUrl: "https://mcp.example.com/mcp",
    tools: ["list_messages"],
    secretArn: secretArn(org),
  },
});

const ddbMock = mockClient(DynamoDBDocumentClient);
const smMock = mockClient(SecretsManagerClient);
let rows: Row[];
let ledger: Record<string, unknown>[];

function signed(integrationId: string | undefined, body: unknown) {
  return {
    requestContext: {
      authorizer: integrationId
        ? {
            iam: {
              userArn: `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${integrationId}/agent-1`,
              accountId: ACCOUNT,
            },
          }
        : undefined,
    },
    body: JSON.stringify(body),
    isBase64Encoded: false,
  };
}

const lambdaContext = { invokedFunctionArn: FUNCTION_ARN, awsRequestId: "r-1" };

async function invoke(integrationId: string | undefined, body: unknown) {
  const res = await handler(signed(integrationId, body), lambdaContext);
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

interface Sent {
  options: { method: string; path: string; headers: Record<string, string> };
  body: string;
}
let sent: Sent[];

/** One scripted MCP server behind the faked socket. */
function mcpServer(
  options: Sent["options"],
  override?: { status: number; headers: Record<string, string>; body: string },
) {
  let body = "";
  const req = Object.assign(new EventEmitter(), {
    write: jest.fn((chunk: Buffer) => {
      body += chunk.toString("utf8");
    }),
    end: jest.fn(() => {
      sent.push({ options, body });
      const rpc = body ? JSON.parse(body) : undefined;
      let reply = override ?? {
        status: 200,
        headers: { "content-type": "application/json" },
        body: "",
      };
      if (!override) {
        if (options.method === "DELETE") {
          reply = { status: 200, headers: {}, body: "" };
        } else if (rpc.method === "initialize") {
          reply = {
            status: 200,
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "sess-1",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { protocolVersion: "2025-06-18", capabilities: {} },
            }),
          };
        } else if (rpc.method === "notifications/initialized") {
          reply = { status: 202, headers: {}, body: "" };
        } else {
          reply = {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              result: { content: [{ type: "text", text: "3 messages" }] },
            }),
          };
        }
      }
      const res = Object.assign(new EventEmitter(), {
        statusCode: reply.status,
        headers: reply.headers,
        destroy: jest.fn(),
      });
      setImmediate(() => {
        req.emit("response", res);
        res.emit("data", Buffer.from(reply.body));
        res.emit("end");
      });
    }),
    destroy: jest.fn(),
  });
  return req;
}

function untouched() {
  expect(lookupMock).not.toHaveBeenCalled();
  expect(smMock.commandCalls(GetSecretValueCommand)).toHaveLength(0);
  expect(httpsRequestMock).not.toHaveBeenCalled();
}

const CALL = { endpoint: "mail", tool: "list_messages", arguments: {} };

beforeEach(() => {
  rows = [
    integration(INT_A, "org-a", MAIL("org-a")),
    integration(INT_B, "org-b"),
  ];
  ledger = [];
  sent = [];
  process.env.INTEGRATIONS_TABLE = "citadel-integrations-dev";
  process.env.CAPABILITY_COUNTERS_TABLE = "citadel-capability-counters-dev";
  process.env.GOVERNANCE_LEDGER_TABLE = "citadel-governance-ledger-dev";
  process.env.AWS_REGION = REGION;
  process.env.ACCOUNT_ID = ACCOUNT;
  ddbMock.reset();
  ddbMock.on(QueryCommand).callsFake((input) => ({
    Items: rows.filter(
      (r) => r.integrationId === input.ExpressionAttributeValues[":id"],
    ),
  }));
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(TransactWriteCommand).callsFake((input) => {
    ledger.push(input.TransactItems[1].Put.Item);
    return {};
  });
  ddbMock.on(PutCommand).callsFake((input) => {
    ledger.push(input.Item);
    return {};
  });
  smMock.reset();
  smMock
    .on(GetSecretValueCommand)
    .resolves({ SecretString: JSON.stringify({ value: "Bearer s3cr3t" }) });
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  httpsRequestMock.mockReset();
  httpsRequestMock.mockImplementation((options: Sent["options"]) =>
    mcpServer(options),
  );
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("a registered call", () => {
  test("goes through under the signed caller's integration, runs the session and returns the tool's result", async () => {
    const out = await invoke(INT_A, CALL);
    expect(out.status).toBe(200);
    expect(out.body).toEqual({
      result: { content: [{ type: "text", text: "3 messages" }] },
    });

    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(lookupMock).toHaveBeenCalledWith("mcp.example.com", { all: true });
    expect(smMock.commandCalls(GetSecretValueCommand)[0].args[0].input).toEqual(
      {
        SecretId: secretArn("org-a"),
      },
    );
    expect(sent.map((s) => s.options.method)).toEqual([
      "POST",
      "POST",
      "POST",
      "DELETE",
    ]);
    for (const s of sent) {
      expect(s.options).toMatchObject({
        host: "mcp.example.com",
        port: 443,
        path: "/mcp",
        headers: { Authorization: "Bearer s3cr3t" },
      });
    }
    expect(JSON.stringify(out)).not.toContain("s3cr3t");
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ orgId: "org-a" });
  });
});

describe("a caller of another organisation", () => {
  test("cannot reach an endpoint that another organisation registered", async () => {
    const out = await invoke(INT_B, CALL);
    expect(out).toEqual({
      status: 403,
      body: { error: "endpoint_not_registered" },
    });
    untouched();
    expect(ledger[0]).toMatchObject({ orgId: "org-b" });
  });

  test("a payload that names another integration or organisation is served as the signed caller", async () => {
    const out = await invoke(INT_B, {
      ...CALL,
      integrationId: INT_A,
      orgId: "org-a",
    });
    expect(out).toEqual({
      status: 403,
      body: { error: "endpoint_not_registered" },
    });
    untouched();
  });

  test("cannot use another organisation's secret, even when its own integration names it", async () => {
    rows[1] = integration(INT_B, "org-b", MAIL("org-a"));
    const out = await invoke(INT_B, CALL);
    expect(out).toEqual({ status: 403, body: { error: "endpoint_invalid" } });
    untouched();
  });

  test("an integration that names the HTTP broker is not served by this one", async () => {
    rows[0] = integration(
      INT_A,
      "org-a",
      MAIL("org-a"),
      FUNCTION_ARN.replace("cap-mcp", "cap-http"),
    );
    const out = await invoke(INT_A, CALL);
    expect(out.status).toBe(403);
    untouched();
  });
});

describe("an unsigned call", () => {
  test("is refused and nothing is looked up or sent", async () => {
    const out = await invoke(undefined, CALL);
    expect(out.status).toBe(403);
    untouched();
  });
});

describe("the tools and the targets", () => {
  test("a tool that is not listed is refused before any lookup", async () => {
    const out = await invoke(INT_A, { ...CALL, tool: "delete_message" });
    expect(out).toEqual({ status: 403, body: { error: "tool_not_allowed" } });
    untouched();
  });

  test("a URL, a host or a session id in the request is refused before any lookup", async () => {
    for (const extra of [
      { url: "https://169.254.169.254/" },
      { host: "evil.example" },
      { sessionId: "x" },
    ]) {
      const out = await invoke(INT_A, { ...CALL, ...extra });
      expect(out).toEqual({ status: 400, body: { error: "invalid_request" } });
    }
    untouched();
  });

  test.each([
    ["a private address", "10.0.0.5"],
    ["loopback", "127.0.0.1"],
    ["the instance metadata address", "169.254.169.254"],
  ])(
    "a host that resolves to %s is refused, with no secret read and no request",
    async (_label, address) => {
      lookupMock.mockResolvedValue([{ address, family: 4 }]);
      const out = await invoke(INT_A, CALL);
      expect(out).toEqual({ status: 403, body: { error: "target_blocked" } });
      expect(smMock.commandCalls(GetSecretValueCommand)).toHaveLength(0);
      expect(httpsRequestMock).not.toHaveBeenCalled();
    },
  );

  test("a redirect is refused and not followed", async () => {
    httpsRequestMock.mockImplementation((options: Sent["options"]) =>
      mcpServer(options, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
        body: "",
      }),
    );
    const out = await invoke(INT_A, CALL);
    expect(out).toEqual({ status: 502, body: { error: "redirect_refused" } });
    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(out)).not.toContain("169.254");
  });
});

describe("the per-integration caps are the framework's", () => {
  test("a call takes a minute slot and a day slot keyed by capability mcp and the integration", async () => {
    await invoke(INT_A, CALL);
    const minute = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect((minute.Key as { pk: string }).pk).toMatch(
      new RegExp(`^CAP#mcp#INT#${INT_A}#MIN#`),
    );
    expect(minute.ExpressionAttributeValues).toMatchObject({ ":limit": 30 });
    const day =
      ddbMock.commandCalls(TransactWriteCommand)[0].args[0].input
        .TransactItems?.[0].Update;
    expect((day?.Key as { pk: string }).pk).toMatch(
      new RegExp(`^CAP#mcp#INT#${INT_A}#DAY#`),
    );
    expect(day?.ExpressionAttributeValues).toMatchObject({ ":limit": 2000 });
  });
});
