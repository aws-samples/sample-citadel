/**
 * cap-http-broker.test.ts — CIT-785: the deployed handler end to end, from the
 * signed request context to the (faked) socket. DynamoDB, Secrets Manager, DNS
 * and the HTTPS client are all faked: no test makes an AWS call or opens a
 * connection.
 *
 * The cases that matter most: a caller of another organisation gets nothing of
 * this organisation's, and each unsafe target is refused with no secret read
 * and no request sent.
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

import { handler } from "../cap-http-broker";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const FUNCTION_ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-dev`;
const INT_A = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const INT_B = "7c2d9a44-1e5b-4f08-b6a3-52d8e0c4f711";
const secretArn = (org: string) =>
  `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:/citadel/integrations/${org}/cap-http/billing-AbCdEf`;

interface Row {
  PK: string;
  SK: string;
  integrationId: string;
  integrationType: string;
  status: string;
  orgId: string;
  config: Record<string, unknown>;
}

function integration(id: string, org: string, endpoints?: unknown): Row {
  return {
    PK: `ORG#${org}`,
    SK: `INTEGRATION#AWS_LAMBDA#${id}`,
    integrationId: id,
    integrationType: "AWS_LAMBDA",
    status: "CONFIGURED",
    orgId: org,
    config: {
      lambdaArn: FUNCTION_ARN,
      region: REGION,
      toolSchema: "{}",
      ...(endpoints ? { endpoints } : {}),
    },
  };
}

const BILLING = (org: string) => ({
  billing: {
    baseUrl: "https://api.example.com/v1",
    methods: ["GET"],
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

function fakeSocket(
  status: number,
  headers: Record<string, string>,
  body: string,
) {
  const req = Object.assign(new EventEmitter(), {
    write: jest.fn(),
    end: jest.fn(() => {
      const res = Object.assign(new EventEmitter(), {
        statusCode: status,
        headers,
        destroy: jest.fn(),
      });
      setImmediate(() => {
        req.emit("response", res);
        res.emit("data", Buffer.from(body));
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

beforeEach(() => {
  rows = [
    integration(INT_A, "org-a", BILLING("org-a")),
    integration(INT_B, "org-b"),
  ];
  ledger = [];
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
  httpsRequestMock.mockImplementation(() =>
    fakeSocket(200, { "content-type": "application/json" }, '{"ok":true}'),
  );
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("a registered call", () => {
  test("goes through under the signed caller's integration and returns the answer", async () => {
    const out = await invoke(INT_A, { endpoint: "billing", path: "/invoices" });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ status: 200, body: '{"ok":true}' });

    expect(lookupMock).toHaveBeenCalledWith("api.example.com", { all: true });
    expect(smMock.commandCalls(GetSecretValueCommand)[0].args[0].input).toEqual(
      {
        SecretId: secretArn("org-a"),
      },
    );
    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    const options = httpsRequestMock.mock.calls[0][0];
    expect(options).toMatchObject({
      host: "api.example.com",
      port: 443,
      path: "/v1/invoices",
      headers: { Authorization: "Bearer s3cr3t" },
    });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ orgId: "org-a" });
  });
});

describe("a caller of another organisation", () => {
  test("cannot reach an endpoint that another organisation registered", async () => {
    // Integration B belongs to org-b and registered nothing. "billing" is org-a's.
    const out = await invoke(INT_B, { endpoint: "billing", path: "/invoices" });
    expect(out).toEqual({
      status: 403,
      body: { error: "endpoint_not_registered" },
    });
    untouched();
    expect(ledger[0]).toMatchObject({ orgId: "org-b" });
  });

  test("a payload that names another integration or organisation is served as the signed caller", async () => {
    const out = await invoke(INT_B, {
      endpoint: "billing",
      path: "/invoices",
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
    rows[1] = integration(INT_B, "org-b", BILLING("org-a"));
    const out = await invoke(INT_B, { endpoint: "billing", path: "/invoices" });
    expect(out).toEqual({ status: 403, body: { error: "endpoint_invalid" } });
    untouched();
  });
});

describe("an unsigned call", () => {
  test("is refused and nothing is looked up or sent", async () => {
    const out = await invoke(undefined, { endpoint: "billing", path: "/x" });
    expect(out.status).toBe(403);
    untouched();
  });
});

describe("unsafe targets", () => {
  test.each([
    ["a private address", "10.0.0.5"],
    ["loopback", "127.0.0.1"],
    ["the instance metadata address", "169.254.169.254"],
  ])(
    "a host that resolves to %s is refused, with no secret read and no request",
    async (_label, address) => {
      lookupMock.mockResolvedValue([{ address, family: 4 }]);
      const out = await invoke(INT_A, {
        endpoint: "billing",
        path: "/invoices",
      });
      expect(out).toEqual({ status: 403, body: { error: "target_blocked" } });
      expect(smMock.commandCalls(GetSecretValueCommand)).toHaveLength(0);
      expect(httpsRequestMock).not.toHaveBeenCalled();
    },
  );

  test("an unregistered endpoint is refused", async () => {
    const out = await invoke(INT_A, { endpoint: "payroll", path: "/x" });
    expect(out).toEqual({
      status: 403,
      body: { error: "endpoint_not_registered" },
    });
    untouched();
  });

  test("a URL in place of the endpoint name is refused", async () => {
    const out = await invoke(INT_A, {
      endpoint: "https://169.254.169.254/",
      path: "/x",
    });
    expect(out.status).toBe(400);
    untouched();
  });

  test("a redirect is refused and not followed", async () => {
    httpsRequestMock.mockImplementation(() =>
      fakeSocket(
        302,
        { location: "http://169.254.169.254/latest/meta-data/" },
        "",
      ),
    );
    const out = await invoke(INT_A, { endpoint: "billing", path: "/invoices" });
    expect(out).toEqual({ status: 502, body: { error: "redirect_refused" } });
    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(out)).not.toContain("169.254");
  });
});

describe("the per-integration caps are the framework's", () => {
  test("a call takes a minute slot and a day slot keyed by capability http and the integration", async () => {
    await invoke(INT_A, { endpoint: "billing", path: "/invoices" });
    const minute = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect((minute.Key as { pk: string }).pk).toMatch(
      new RegExp(`^CAP#http#INT#${INT_A}#MIN#`),
    );
    expect(minute.ExpressionAttributeValues).toMatchObject({ ":limit": 60 });
    const day =
      ddbMock.commandCalls(TransactWriteCommand)[0].args[0].input
        .TransactItems?.[0].Update;
    expect((day?.Key as { pk: string }).pk).toMatch(
      new RegExp(`^CAP#http#INT#${INT_A}#DAY#`),
    );
    expect(day?.ExpressionAttributeValues).toMatchObject({ ":limit": 5000 });
  });
});
