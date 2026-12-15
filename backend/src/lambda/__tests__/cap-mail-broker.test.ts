/**
 * cap-mail-broker.test.ts — CIT-786: the deployed handler end to end, from the
 * signed request context to the (faked) SES client. DynamoDB and SES are
 * faked: no test makes an AWS call.
 *
 * The cases that matter most: a caller of another organisation is served as
 * itself and gets nothing of this organisation's, a recipient domain that is
 * not on the caller's own allowlist is refused with no SES call, and the daily
 * cap holds.
 */
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { mockClient } from "aws-sdk-client-mock";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const FUNCTION_ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-mail-dev`;
const INT_A = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const INT_B = "7c2d9a44-1e5b-4f08-b6a3-52d8e0c4f711";
const INT_C = "5e1a7b20-3c4d-4e6f-8a9b-0c1d2e3f4a5b";

interface Row {
  PK: string;
  SK: string;
  integrationId: string;
  integrationType: string;
  status: string;
  orgId: string;
  config: Record<string, unknown>;
}

function integration(id: string, org: string, domains?: string[]): Row {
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
      ...(domains ? { allowedRecipientDomains: domains } : {}),
    },
  };
}

const ddbMock = mockClient(DynamoDBDocumentClient);
const sesMock = mockClient(SESv2Client);
let rows: Row[];
let ledger: Record<string, unknown>[];
let handler: (
  event: unknown,
  context: unknown,
) => Promise<{ statusCode: number; body: string }>;

beforeAll(async () => {
  process.env.CAP_MAIL_FROM_ADDRESS = "noreply@mail.example.org";
  process.env.CAP_MAIL_CONFIGURATION_SET = "citadel-cap-mail-dev";
  ({ handler } = (await import("../cap-mail-broker")) as unknown as {
    handler: typeof handler;
  });
});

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

const MAIL = { to: ["jane@example.com"], subject: "Hello", text: "Body" };

beforeEach(() => {
  rows = [
    integration(INT_A, "org-a", ["example.com"]),
    integration(INT_B, "org-b", ["other.example.net"]),
    integration(INT_C, "org-c"),
  ];
  ledger = [];
  process.env.INTEGRATIONS_TABLE = "citadel-integrations-dev";
  process.env.CAPABILITY_COUNTERS_TABLE = "citadel-capability-counters-dev";
  process.env.GOVERNANCE_LEDGER_TABLE = "citadel-governance-ledger-dev";
  process.env.AWS_REGION = REGION;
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
  sesMock.reset();
  sesMock.on(SendEmailCommand).resolves({ MessageId: "ses-id-1" });
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const sent = () => sesMock.commandCalls(SendEmailCommand);

describe("a permitted call", () => {
  test("is sent from the configured sender under the signed caller's integration", async () => {
    const out = await invoke(INT_A, MAIL);
    expect(out).toEqual({ status: 200, body: { messageId: "ses-id-1" } });
    expect(sent()).toHaveLength(1);
    expect(sent()[0].args[0].input).toMatchObject({
      FromEmailAddress: "noreply@mail.example.org",
      ConfigurationSetName: "citadel-cap-mail-dev",
      Destination: { ToAddresses: ["jane@example.com"] },
    });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ orgId: "org-a" });
  });
});

describe("a caller of another organisation", () => {
  test("is held to its own allowlist, not another organisation's", async () => {
    // org-b's integration allows only other.example.net; example.com is org-a's.
    const out = await invoke(INT_B, MAIL);
    expect(out).toEqual({
      status: 403,
      body: { error: "recipient_domain_not_allowed" },
    });
    expect(sent()).toHaveLength(0);
    expect(ledger[0]).toMatchObject({ orgId: "org-b" });
  });

  test("a payload that names another integration or organisation is served as the signed caller", async () => {
    const out = await invoke(INT_B, {
      ...MAIL,
      integrationId: INT_A,
      orgId: "org-a",
    });
    expect(out).toEqual({
      status: 403,
      body: { error: "recipient_domain_not_allowed" },
    });
    expect(sent()).toHaveLength(0);
  });

  test("an integration with no allowlist cannot send to anyone", async () => {
    const out = await invoke(INT_C, MAIL);
    expect(out.status).toBe(403);
    expect(sent()).toHaveLength(0);
  });
});

describe("an unsigned call", () => {
  test("is refused and nothing is sent", async () => {
    const out = await invoke(undefined, MAIL);
    expect(out.status).toBe(403);
    expect(sent()).toHaveLength(0);
  });
});

describe("unsafe requests", () => {
  test("a From, a Bcc and a header in the request are refused with no send", async () => {
    for (const extra of [
      { from: "ceo@example.com" },
      { bcc: ["x@example.com"] },
      { headers: { "X-A": "b" } },
    ]) {
      const out = await invoke(INT_A, { ...MAIL, ...extra });
      expect(out).toEqual({ status: 400, body: { error: "invalid_request" } });
    }
    expect(sent()).toHaveLength(0);
  });

  test("CR and LF in the subject or a recipient are refused with no send", async () => {
    const a = await invoke(INT_A, {
      ...MAIL,
      subject: "Hi\r\nBcc: x@example.com",
    });
    const b = await invoke(INT_A, {
      ...MAIL,
      to: ["jane@example.com\r\nBcc: x@example.com"],
    });
    expect(a.status).toBe(400);
    expect(b.status).toBe(400);
    expect(sent()).toHaveLength(0);
  });

  test("an address that hides another domain is refused with no send", async () => {
    for (const to of [
      "jane@evil.com@example.com",
      '"jane@evil.com"@example.com',
      "jane@example.com.evil.com",
      "jane@EXAMPLE.com.evil.com.",
    ]) {
      const out = await invoke(INT_A, { ...MAIL, to: [to] });
      expect(out.status).toBeGreaterThanOrEqual(400);
    }
    expect(sent()).toHaveLength(0);
  });

  test("a request over the size limit is refused with no send", async () => {
    const out = await invoke(INT_A, { ...MAIL, text: "x".repeat(140 * 1024) });
    expect(out.status).toBe(413);
    expect(sent()).toHaveLength(0);
  });

  test("a failure at SES is a 502 and shows nothing of the cause", async () => {
    sesMock.on(SendEmailCommand).rejects(
      Object.assign(new Error("Email address is not verified: secret"), {
        name: "MessageRejected",
      }),
    );
    const out = await invoke(INT_A, MAIL);
    expect(out).toEqual({ status: 502, body: { error: "send_failed" } });
  });
});

describe("the per-integration caps are the framework's", () => {
  test("a call takes a minute slot and a day slot keyed by capability mail and the integration", async () => {
    await invoke(INT_A, MAIL);
    const minute = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect((minute.Key as { pk: string }).pk).toMatch(
      new RegExp(`^CAP#mail#INT#${INT_A}#MIN#`),
    );
    expect(minute.ExpressionAttributeValues).toMatchObject({ ":limit": 10 });
    const day =
      ddbMock.commandCalls(TransactWriteCommand)[0].args[0].input
        .TransactItems?.[0].Update;
    expect((day?.Key as { pk: string }).pk).toMatch(
      new RegExp(`^CAP#mail#INT#${INT_A}#DAY#`),
    );
    expect(day?.ExpressionAttributeValues).toMatchObject({ ":limit": 200 });
  });

  test("the daily cap holds: when the day slot is refused nothing is sent", async () => {
    ddbMock.on(TransactWriteCommand).rejects(
      Object.assign(new Error("cap"), {
        name: "TransactionCanceledException",
        CancellationReasons: [
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
        ],
      }),
    );
    const out = await invoke(INT_A, MAIL);
    expect(out).toEqual({ status: 429, body: { error: "daily_cap" } });
    expect(sent()).toHaveLength(0);
  });

  test("the minute cap holds: when the minute slot is refused nothing is sent", async () => {
    ddbMock.on(UpdateCommand).rejects(
      Object.assign(new Error("cap"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    const out = await invoke(INT_A, MAIL);
    expect(out).toEqual({ status: 429, body: { error: "rate_limited" } });
    expect(sent()).toHaveLength(0);
  });
});
