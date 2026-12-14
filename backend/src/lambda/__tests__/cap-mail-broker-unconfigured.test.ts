/**
 * cap-mail-broker-unconfigured.test.ts — CIT-786: a broker whose sender is
 * not configured (the state of an environment with no verified sender
 * identity) answers `not_configured` and makes no SES call. DynamoDB and SES
 * are faked: no test makes an AWS call.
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

const ddbMock = mockClient(DynamoDBDocumentClient);
const sesMock = mockClient(SESv2Client);
let handler: (
  event: unknown,
  context: unknown,
) => Promise<{ statusCode: number; body: string }>;

beforeAll(async () => {
  delete process.env.CAP_MAIL_FROM_ADDRESS;
  delete process.env.CAP_MAIL_CONFIGURATION_SET;
  ({ handler } = (await import("../cap-mail-broker")) as unknown as {
    handler: typeof handler;
  });
});

beforeEach(() => {
  process.env.INTEGRATIONS_TABLE = "citadel-integrations-dev";
  process.env.CAPABILITY_COUNTERS_TABLE = "citadel-capability-counters-dev";
  process.env.GOVERNANCE_LEDGER_TABLE = "citadel-governance-ledger-dev";
  process.env.AWS_REGION = REGION;
  ddbMock.reset();
  ddbMock.on(QueryCommand).resolves({
    Items: [
      {
        PK: "ORG#org-a",
        SK: `INTEGRATION#AWS_LAMBDA#${INT_A}`,
        integrationId: INT_A,
        integrationType: "AWS_LAMBDA",
        status: "CONFIGURED",
        orgId: "org-a",
        config: {
          lambdaArn: FUNCTION_ARN,
          region: REGION,
          toolSchema: "{}",
          allowedRecipientDomains: ["example.com"],
        },
      },
    ],
  });
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(TransactWriteCommand).resolves({});
  ddbMock.on(PutCommand).resolves({});
  sesMock.reset();
  sesMock.on(SendEmailCommand).resolves({ MessageId: "ses-id-1" });
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

test("a valid request is answered not_configured and no SES call is made", async () => {
  const res = await handler(
    {
      requestContext: {
        authorizer: {
          iam: {
            userArn: `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${INT_A}/agent-1`,
            accountId: ACCOUNT,
          },
        },
      },
      body: JSON.stringify({
        to: ["jane@example.com"],
        subject: "Hello",
        text: "Body",
      }),
      isBase64Encoded: false,
    },
    { invokedFunctionArn: FUNCTION_ARN, awsRequestId: "r-1" },
  );
  expect(res.statusCode).toBe(503);
  expect(JSON.parse(res.body)).toEqual({ error: "not_configured" });
  expect(sesMock.commandCalls(SendEmailCommand)).toHaveLength(0);
});
