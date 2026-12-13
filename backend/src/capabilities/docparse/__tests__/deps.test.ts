/**
 * deps.test.ts — CIT-787: the clients behind the capability, with every AWS
 * client faked (aws-sdk-client-mock). No test makes an AWS call.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import {
  DetectDocumentTextCommand,
  TextractClient,
} from "@aws-sdk/client-textract";
import { mockClient } from "aws-sdk-client-mock";
import { CapabilityError } from "../../broker";
import {
  defaultDocparseDeps,
  findDataStores,
  ocr,
  ocrPageKey,
  parseDocument,
  takeOcrPage,
} from "../deps";
import { MAX_OBJECT_BYTES, PARSE_LIMITS } from "../limits";

const ddb = mockClient(DynamoDBDocumentClient);
const lambda = mockClient(LambdaClient);
const textract = mockClient(TextractClient);

const ENV_KEYS = [
  "DATASTORES_TABLE",
  "DOCPARSE_PARSER_FUNCTION",
  "CAPABILITY_COUNTERS_TABLE",
];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  ddb.reset();
  lambda.reset();
  textract.reset();
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.DATASTORES_TABLE = "citadel-datastores-test";
  process.env.DOCPARSE_PARSER_FUNCTION = "citadel-docparse-parser-test";
  process.env.CAPABILITY_COUNTERS_TABLE = "citadel-capability-counters-test";
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    if (err instanceof CapabilityError) {
      return { status: err.status, code: err.code };
    }
    throw err;
  }
  throw new Error("expected a CapabilityError");
}

const row = (id: string, org: string, bucket: unknown, over = {}) => ({
  dataStoreId: id,
  orgId: org,
  type: "S3",
  status: "CONNECTED",
  config: JSON.stringify({ bucketName: bucket }),
  ...over,
});

describe("the limits agree with the parser's", () => {
  const py = readFileSync(
    join(__dirname, "../../../../../arbiter/docparse/docparse_index.py"),
    "utf8",
  );

  test("PARSE_LIMITS equals HARD_LIMITS of docparse_index.py", () => {
    const block = /HARD_LIMITS = \{([^}]*)\}/.exec(py);
    expect(block).not.toBeNull();
    const pairs = [...block![1].matchAll(/"(\w+)":\s*([\d_]+)/g)].map(
      ([, k, v]) => [k, Number(v.replace(/_/g, ""))],
    );
    expect(Object.fromEntries(pairs)).toEqual({ ...PARSE_LIMITS });
  });

  test("the size cap of the broker equals MAX_INPUT_BYTES of the parser", () => {
    const m = /MAX_INPUT_BYTES = (\d+) \* 1024 \* 1024/.exec(py);
    expect(Number(m![1]) * 1024 * 1024).toBe(MAX_OBJECT_BYTES);
  });
});

describe("findDataStores", () => {
  test("queries the organisation index by the organisation and returns the rows that name the bucket", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        row("ds-1", "org-a", "Citadel-Docs"),
        row("ds-2", "org-a", "other-bucket"),
        row("ds-3", "org-a", undefined),
        { ...row("ds-4", "org-a", "citadel-docs"), config: "{not json" },
        {
          ...row("ds-5", "org-a", "citadel-docs"),
          config: { bucketName: "citadel-docs" },
        },
        {
          dataStoreId: 7,
          orgId: "org-a",
          type: "S3",
          status: "CONNECTED",
          config: "{}",
        },
      ],
    });

    const out = await findDataStores("org-a", "citadel-docs");

    expect(out.map((r) => r.dataStoreId)).toEqual(["ds-1", "ds-5"]);
    expect(out[0]).toEqual({
      dataStoreId: "ds-1",
      orgId: "org-a",
      type: "S3",
      status: "CONNECTED",
      bucket: "citadel-docs",
      crossAccount: false,
    });
    const input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.TableName).toBe("citadel-datastores-test");
    expect(input.IndexName).toBe("OrgIndex");
    expect(input.KeyConditionExpression).toBe("orgId = :org");
    expect(input.ExpressionAttributeValues).toEqual({ ":org": "org-a" });
  });

  test("marks a store that names a customer-account role, whatever the value", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        {
          ...row("ds-1", "org-a", "citadel-docs"),
          config: JSON.stringify({
            bucketName: "citadel-docs",
            crossAccountRoleArn: "arn:aws:iam::999988887777:role/customer",
          }),
        },
        {
          ...row("ds-2", "org-a", "citadel-docs"),
          config: JSON.stringify({
            bucketName: "citadel-docs",
            crossAccountRoleArn: "x",
          }),
        },
        {
          ...row("ds-3", "org-a", "citadel-docs"),
          config: JSON.stringify({
            bucketName: "citadel-docs",
            crossAccountRoleArn: "",
          }),
        },
      ],
    });
    const out = await findDataStores("org-a", "citadel-docs");
    expect(out.map((r) => [r.dataStoreId, r.crossAccount])).toEqual([
      ["ds-1", true],
      ["ds-2", true],
      ["ds-3", false],
    ]);
  });

  test("follows pages until the listing ends", async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({
        Items: [row("ds-1", "org-a", "citadel-docs")],
        LastEvaluatedKey: { dataStoreId: "ds-1" },
      })
      .resolvesOnce({ Items: [row("ds-2", "org-a", "citadel-docs")] });

    const out = await findDataStores("org-a", "citadel-docs");

    expect(out.map((r) => r.dataStoreId)).toEqual(["ds-1", "ds-2"]);
    expect(
      ddb.commandCalls(QueryCommand)[1].args[0].input.ExclusiveStartKey,
    ).toEqual({ dataStoreId: "ds-1" });
  });

  test("a listing that never ends is an error, not a loop", async () => {
    ddb
      .on(QueryCommand)
      .resolves({ Items: [], LastEvaluatedKey: { dataStoreId: "x" } });
    await expect(findDataStores("org-a", "b-b-b")).rejects.toThrow(
      "did not end",
    );
    expect(ddb.commandCalls(QueryCommand).length).toBeLessThanOrEqual(20);
  });

  test("an unset table is an error before any query", async () => {
    delete process.env.DATASTORES_TABLE;
    await expect(findDataStores("org-a", "b-b-b")).rejects.toThrow(
      "DATASTORES_TABLE",
    );
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(0);
  });
});

describe("parseDocument", () => {
  const answer = (o: unknown) => ({
    StatusCode: 200,
    Payload: Buffer.from(JSON.stringify(o)) as never,
  });

  test("invokes the parser named in the environment with the kind, the bytes in base64 and the limits", async () => {
    lambda.on(InvokeCommand).resolves(answer({ kind: "pdf" }));

    const out = await parseDocument("pdf", Buffer.from("%PDF-abc"));

    expect(out).toEqual({ kind: "pdf" });
    const input = lambda.commandCalls(InvokeCommand)[0].args[0].input;
    expect(input.FunctionName).toBe("citadel-docparse-parser-test");
    expect(input.InvocationType).toBe("RequestResponse");
    expect(
      JSON.parse(Buffer.from(input.Payload as Uint8Array).toString()),
    ).toEqual({
      kind: "pdf",
      data: Buffer.from("%PDF-abc").toString("base64"),
      limits: { ...PARSE_LIMITS },
    });
  });

  test("a function error is a short code and not the error text", async () => {
    lambda.on(InvokeCommand).resolves({
      StatusCode: 200,
      FunctionError: "Unhandled",
      Payload: Buffer.from('{"errorMessage":"secret document text"}') as never,
    });
    expect(await codeOf(parseDocument("xlsx", Buffer.from("PK")))).toEqual({
      status: 502,
      code: "parse_failed",
    });
  });

  test.each([
    [
      "an invoke error",
      () => lambda.on(InvokeCommand).rejects(new Error("boom with details")),
    ],
    [
      "an empty payload",
      () => lambda.on(InvokeCommand).resolves({ StatusCode: 200 }),
    ],
    [
      "a payload that is not json",
      () =>
        lambda.on(InvokeCommand).resolves({
          StatusCode: 200,
          Payload: Buffer.from("<html>") as never,
        }),
    ],
  ])("%s is parse_failed", async (_name, arrange) => {
    arrange();
    expect(await codeOf(parseDocument("xlsx", Buffer.from("PK")))).toEqual({
      status: 502,
      code: "parse_failed",
    });
  });

  test("a timeout is parse_timeout", async () => {
    const err = new Error("t");
    err.name = "TimeoutError";
    lambda.on(InvokeCommand).rejects(err);
    expect(await codeOf(parseDocument("xlsx", Buffer.from("PK")))).toEqual({
      status: 504,
      code: "parse_timeout",
    });
  });

  test("an unset function name is an error before any invoke", async () => {
    delete process.env.DOCPARSE_PARSER_FUNCTION;
    await expect(parseDocument("pdf", Buffer.from("%PDF-"))).rejects.toThrow(
      "DOCPARSE_PARSER_FUNCTION",
    );
    expect(lambda.commandCalls(InvokeCommand)).toHaveLength(0);
  });
});

describe("takeOcrPage", () => {
  const NOW = Date.UTC(2026, 11, 13, 20, 30);

  test("takes one page with a conditional update on the day's counter", async () => {
    ddb.on(UpdateCommand).resolves({});

    expect(await takeOcrPage("int-1", 200, NOW)).toBe(true);

    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.TableName).toBe("citadel-capability-counters-test");
    expect(input.Key).toEqual({
      pk: "CAP#docparse#INT#int-1#TEXTRACT#20261213",
    });
    expect(input.ConditionExpression).toBe(
      "attribute_not_exists(#count) OR #count < :limit",
    );
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":one": 1,
      ":limit": 200,
    });
    const ttl = (input.ExpressionAttributeValues as { ":ttl": number })[":ttl"];
    expect(ttl).toBe(Date.UTC(2026, 11, 14) / 1000 + 2 * 60 * 60);
  });

  test("answers false when the day is full", async () => {
    const full = new Error("full");
    full.name = "ConditionalCheckFailedException";
    ddb.on(UpdateCommand).rejects(full);
    expect(await takeOcrPage("int-1", 200, NOW)).toBe(false);
  });

  test("any other failure is thrown, so the call is refused", async () => {
    ddb.on(UpdateCommand).rejects(new Error("throttled"));
    await expect(takeOcrPage("int-1", 200, NOW)).rejects.toThrow("throttled");
  });

  test("the key has the integration and the UTC day, and no other integration shares it", () => {
    expect(ocrPageKey("a", NOW)).not.toBe(ocrPageKey("b", NOW));
    expect(ocrPageKey("a", NOW)).not.toBe(ocrPageKey("a", NOW + 86_400_000));
  });
});

describe("ocr", () => {
  test("sends the bytes to DetectDocumentText and joins the LINE blocks", async () => {
    textract.on(DetectDocumentTextCommand).resolves({
      Blocks: [
        { BlockType: "PAGE" },
        { BlockType: "LINE", Text: "first line" },
        { BlockType: "WORD", Text: "first" },
        { BlockType: "LINE", Text: "second line" },
      ],
    });

    const text = await ocr(Buffer.from([1, 2, 3]));

    expect(text).toBe("first line\nsecond line");
    const doc = textract.commandCalls(DetectDocumentTextCommand)[0].args[0]
      .input.Document;
    expect(Object.keys(doc ?? {})).toEqual(["Bytes"]);
    expect(Array.from(doc?.Bytes as Uint8Array)).toEqual([1, 2, 3]);
  });

  test("no blocks is an empty text", async () => {
    textract.on(DetectDocumentTextCommand).resolves({});
    expect(await ocr(Buffer.from([1]))).toBe("");
  });

  test.each([
    ["UnsupportedDocumentException", 422, "unsupported_document"],
    ["BadDocumentException", 422, "unsupported_document"],
    ["DocumentTooLargeException", 422, "unsupported_document"],
    ["ProvisionedThroughputExceededException", 503, "ocr_busy"],
    ["ThrottlingException", 503, "ocr_busy"],
    ["TimeoutError", 504, "ocr_timeout"],
    ["AccessDeniedException", 502, "ocr_failed"],
  ])("%s becomes %i %s without its message", async (name, status, code) => {
    const err = new Error("message with document details");
    err.name = name;
    textract.on(DetectDocumentTextCommand).rejects(err);
    expect(await codeOf(ocr(Buffer.from([1])))).toEqual({ status, code });
  });
});

describe("defaultDocparseDeps", () => {
  test("has no object reader while DOCPARSE_ACCOUNT_ID is not set, and has the other four", () => {
    delete process.env.DOCPARSE_ACCOUNT_ID;
    const deps = defaultDocparseDeps();
    expect(deps.reader).toBeUndefined();
    expect(typeof deps.findDataStores).toBe("function");
    expect(typeof deps.parse).toBe("function");
    expect(typeof deps.takeOcrPage).toBe("function");
    expect(typeof deps.ocr).toBe("function");
  });
});

describe("defaultDocparseDeps: the object reader", () => {
  test("is not configured, so every request is answered not_configured, until the account id is set", () => {
    delete process.env.DOCPARSE_ACCOUNT_ID;
    expect(defaultDocparseDeps().reader).toBeUndefined();
  });

  test("is the twin-role reader once the account id is set", () => {
    process.env.DOCPARSE_ACCOUNT_ID = "123456789012";
    try {
      expect(typeof defaultDocparseDeps().reader?.read).toBe("function");
    } finally {
      delete process.env.DOCPARSE_ACCOUNT_ID;
    }
  });

  test("a value that is not a 12-digit account id leaves the reader unconfigured", () => {
    for (const bad of ["", "abc", "1234", "123456789012 ", "../x"]) {
      process.env.DOCPARSE_ACCOUNT_ID = bad;
      expect(defaultDocparseDeps().reader).toBeUndefined();
    }
    delete process.env.DOCPARSE_ACCOUNT_ID;
  });
});
