/**
 * cap-docparse-broker.test.ts — CIT-787: the deployed handler end to end, from
 * the signed request context to the (faked) parser and Textract. DynamoDB,
 * Lambda and Textract are faked, and so is the object reader (the real one is
 * not wired, see capabilities/docparse/deps.ts): no test makes an AWS call.
 *
 * The cases that matter most: a caller of another organisation can read
 * nothing of this organisation's, and a refusal leaves the reader, the parser
 * and Textract untouched.
 */
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import {
  DetectDocumentTextCommand,
  TextractClient,
} from "@aws-sdk/client-textract";
import { mockClient } from "aws-sdk-client-mock";

const readMock = jest.fn();
jest.mock("../../capabilities/docparse/deps", () => {
  const actual = jest.requireActual("../../capabilities/docparse/deps");
  return {
    ...actual,
    defaultDocparseDeps: () => ({
      ...actual.defaultDocparseDeps(),
      reader: { read: (...args: unknown[]) => readMock(...args) },
    }),
  };
});

import { handler } from "../cap-docparse-broker";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const FUNCTION_ARN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-docparse-dev`;
const INT_A = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const INT_B = "7c2d9a44-1e5b-4f08-b6a3-52d8e0c4f711";
const PDF = Buffer.from("%PDF-1.7\nbody");
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(8),
]);

interface Row {
  PK: string;
  SK: string;
  integrationId: string;
  integrationType: string;
  status: string;
  orgId: string;
  config: Record<string, unknown>;
}

function integration(id: string, org: string): Row {
  return {
    PK: `ORG#${org}`,
    SK: `INTEGRATION#AWS_LAMBDA#${id}`,
    integrationId: id,
    integrationType: "AWS_LAMBDA",
    status: "CONFIGURED",
    orgId: org,
    config: { lambdaArn: FUNCTION_ARN, region: REGION, toolSchema: "{}" },
  };
}

const store = (id: string, org: string, bucket: string) => ({
  dataStoreId: id,
  orgId: org,
  type: "S3",
  status: "CONNECTED",
  config: JSON.stringify({ bucketName: bucket }),
});

const ddbMock = mockClient(DynamoDBDocumentClient);
const lambdaMock = mockClient(LambdaClient);
const textractMock = mockClient(TextractClient);
let rows: Row[];
let stores: ReturnType<typeof store>[];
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

function untouched() {
  expect(readMock).not.toHaveBeenCalled();
  expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
  expect(textractMock.commandCalls(DetectDocumentTextCommand)).toHaveLength(0);
}

const PDF_ANSWER = {
  kind: "pdf",
  pageCount: 1,
  pages: [{ page: 1, text: "hello" }],
  pagesWithoutText: [],
};

beforeEach(() => {
  rows = [integration(INT_A, "org-a"), integration(INT_B, "org-b")];
  stores = [
    store("ds-a", "org-a", "citadel-acme-docs"),
    store("ds-b", "org-b", "citadel-beta-docs"),
  ];
  ledger = [];
  process.env.INTEGRATIONS_TABLE = "citadel-integrations-dev";
  process.env.CAPABILITY_COUNTERS_TABLE = "citadel-capability-counters-dev";
  process.env.GOVERNANCE_LEDGER_TABLE = "citadel-governance-ledger-dev";
  process.env.DATASTORES_TABLE = "citadel-datastores-dev";
  process.env.DOCPARSE_PARSER_FUNCTION = "citadel-docparse-parser-dev";
  process.env.AWS_REGION = REGION;
  ddbMock.reset();
  ddbMock.on(QueryCommand).callsFake((input) =>
    input.IndexName === "OrgIndex"
      ? {
          Items: stores.filter(
            (s) => s.orgId === input.ExpressionAttributeValues[":org"],
          ),
        }
      : {
          Items: rows.filter(
            (r) => r.integrationId === input.ExpressionAttributeValues[":id"],
          ),
        },
  );
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(TransactWriteCommand).callsFake((input) => {
    ledger.push(input.TransactItems[1].Put.Item);
    return {};
  });
  ddbMock.on(PutCommand).callsFake((input) => {
    ledger.push(input.Item);
    return {};
  });
  lambdaMock.reset();
  lambdaMock.on(InvokeCommand).resolves({
    StatusCode: 200,
    Payload: Buffer.from(JSON.stringify(PDF_ANSWER)) as never,
  });
  textractMock.reset();
  textractMock.on(DetectDocumentTextCommand).resolves({
    Blocks: [{ BlockType: "LINE", Text: "scanned" }],
  });
  readMock.mockReset();
  readMock.mockResolvedValue(PDF);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("a call of the caller's own organisation", () => {
  test("reads the object through its data store, has the parser read it and returns the text", async () => {
    const out = await invoke(INT_A, {
      source: "s3://citadel-acme-docs/in/report.pdf",
    });

    expect(out.status).toBe(200);
    expect(out.body).toEqual({ ...PDF_ANSWER, ocr: false });
    expect(readMock).toHaveBeenCalledWith(
      {
        dataStoreId: "ds-a",
        bucket: "citadel-acme-docs",
        key: "in/report.pdf",
      },
      4 * 1024 * 1024,
    );
    const invoked = lambdaMock.commandCalls(InvokeCommand)[0].args[0].input;
    expect(invoked.FunctionName).toBe("citadel-docparse-parser-dev");
    expect(textractMock.commandCalls(DetectDocumentTextCommand)).toHaveLength(
      0,
    );
  });

  test("one ledger row is written for the call, before anything is read", async () => {
    await invoke(INT_A, { source: "s3://citadel-acme-docs/in/report.pdf" });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ orgId: "org-a" });
    expect(JSON.stringify(ledger[0])).toContain("capability-call");
  });

  test("an image is read by Textract after one daily page is counted for the integration", async () => {
    readMock.mockResolvedValue(PNG);

    const out = await invoke(INT_A, {
      source: "s3://citadel-acme-docs/scan.png",
    });

    expect(out.body).toMatchObject({
      kind: "image",
      pages: [{ page: 1, text: "scanned" }],
      ocr: true,
    });
    const keys = ddbMock
      .commandCalls(UpdateCommand)
      .map((c) => (c.args[0].input.Key as { pk: string }).pk);
    expect(keys.some((k) => k.includes(`#INT#${INT_A}#TEXTRACT#`))).toBe(true);
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
  });

  test("the daily Textract pages used up refuse the image with 429 and Textract is not called", async () => {
    readMock.mockResolvedValue(PNG);
    const full = new Error("full");
    full.name = "ConditionalCheckFailedException";
    ddbMock.on(UpdateCommand).callsFake((input) => {
      if (String(input.Key.pk).includes("#TEXTRACT#")) throw full;
      return {};
    });

    const out = await invoke(INT_A, {
      source: "s3://citadel-acme-docs/scan.png",
    });

    expect(out).toEqual({ status: 429, body: { error: "textract_daily_cap" } });
    expect(textractMock.commandCalls(DetectDocumentTextCommand)).toHaveLength(
      0,
    );
  });
});

describe("a caller of another organisation", () => {
  test("cannot read a bucket of this organisation, and the reader, parser and Textract are not touched", async () => {
    const out = await invoke(INT_B, {
      source: "s3://citadel-acme-docs/in/report.pdf",
    });

    expect(out).toEqual({
      status: 403,
      body: { error: "source_not_in_organisation" },
    });
    untouched();
  });

  test("gets the same answer for a bucket nobody registered", async () => {
    const own = await invoke(INT_B, { source: "s3://citadel-acme-docs/x.pdf" });
    const none = await invoke(INT_B, { source: "s3://citadel-nobody/x.pdf" });
    expect(none).toEqual(own);
  });

  test("cannot name its way across with an organisation or an integration in the request", async () => {
    const withOrg = await invoke(INT_B, {
      source: "s3://citadel-acme-docs/x.pdf",
      orgId: "org-a",
    });
    expect(withOrg.status).toBe(403);
    const withInt = await invoke(INT_B, {
      source: "s3://citadel-acme-docs/x.pdf",
      integrationId: INT_A,
    });
    // The framework drops identity keys from the request: the call is the
    // caller's own and is still refused for the bucket.
    expect(withInt).toEqual({
      status: 403,
      body: { error: "source_not_in_organisation" },
    });
    untouched();
  });
});

describe("refusals before anything is read", () => {
  test("an unsigned request is refused by the framework", async () => {
    const out = await invoke(undefined, {
      source: "s3://citadel-acme-docs/x.pdf",
    });
    expect(out).toEqual({ status: 403, body: { error: "forbidden" } });
    untouched();
  });

  test.each([
    [
      "a traversing key",
      { source: "s3://citadel-acme-docs/../citadel-beta-docs/x.pdf" },
    ],
    ["a url", { source: "https://citadel-acme-docs.s3.amazonaws.com/x.pdf" }],
    [
      "an extra field",
      { source: "s3://citadel-acme-docs/x.pdf", region: "eu-west-1" },
    ],
  ])("%s is 400 and nothing is read", async (_name, body) => {
    const out = await invoke(INT_A, body);
    expect(out.status).toBe(400);
    untouched();
  });

  test("a request body over the framework cap is 413 before anything is read", async () => {
    const out = await invoke(INT_A, {
      source: `s3://citadel-acme-docs/${"k".repeat(9000)}`,
    });
    expect(out.status).toBe(413);
    untouched();
  });
});
