/**
 * Unit tests for backfill-worker-state-ttl.ts (CIT-656, decision 17fbff87):
 * give tracking rows that carry no `ttl` one, so the supervisor watchdog's
 * Scan of the worker-state table stays TTL-bounded.
 *
 * `runBackfill` runs against an aws-sdk-client-mock'd DynamoDB Document client:
 * the tests assert the exact set of UpdateItems issued. Nothing here reaches
 * AWS.
 */
import * as fs from "fs";
import * as path from "path";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  TRACKING_ROW_TTL_SECONDS,
  main,
  parseArgs,
  runBackfill,
  workerStateTableName,
} from "../backfill-worker-state-ttl";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "citadel-worker-state-test";
const NOW_MS = Date.UTC(2026, 11, 7, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);

function doc(): DynamoDBDocumentClient {
  return ddbMock as unknown as DynamoDBDocumentClient;
}

function run(apply: boolean) {
  return runBackfill({
    doc: doc(),
    table: TABLE,
    apply,
    now: () => NOW_MS,
    sleepMs: 0,
  });
}

function updates() {
  return ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input);
}

beforeEach(() => {
  ddbMock.reset();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("retention", () => {
  it("is 7 days", () => {
    expect(TRACKING_ROW_TTL_SECONDS).toBe(604800);
  });

  it("matches TRACKING_ROW_TTL_SECONDS in the supervisor that writes new rows", () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "../../../arbiter/supervisor/index.py"),
      "utf8",
    );
    const match = source.match(
      /^TRACKING_ROW_TTL_SECONDS\s*=\s*(\d+(?:\s*\*\s*\d+)*)\s*$/m,
    );
    expect(match).not.toBeNull();
    const seconds = match![1]
      .split("*")
      .map((n) => Number(n.trim()))
      .reduce((a, b) => a * b, 1);
    expect(TRACKING_ROW_TTL_SECONDS).toBe(seconds);
  });
});

describe("parseArgs", () => {
  it("refuses to run without an environment", () => {
    expect(() => parseArgs([])).toThrow(/--environment/);
    expect(() => parseArgs(["--apply"])).toThrow(/--environment/);
    expect(() => parseArgs(["--environment"])).toThrow(/--environment/);
  });

  it("refuses an environment that is not a plain name", () => {
    expect(() => parseArgs(["--environment", "dev/../x"])).toThrow(
      /environment/i,
    );
    expect(() => parseArgs(["--environment", ""])).toThrow(/--environment/);
  });

  it("is a dry run by default", () => {
    const args = parseArgs(["--environment", "dev", "--region", "us-west-2"]);
    expect(args.apply).toBe(false);
    expect(args.environment).toBe("dev");
    expect(args.table).toBe("citadel-worker-state-dev");
  });

  it("--apply switches to writing", () => {
    expect(
      parseArgs(["--environment", "dev", "--region", "r", "--apply"]).apply,
    ).toBe(true);
  });

  it("--dry-run is an explicit alias of the default and cannot combine with --apply", () => {
    expect(
      parseArgs(["--environment", "dev", "--region", "r", "--dry-run"]).apply,
    ).toBe(false);
    expect(() =>
      parseArgs(["--environment", "dev", "--dry-run", "--apply"]),
    ).toThrow(/mutually exclusive/);
  });

  it("rejects an unknown flag", () => {
    expect(() => parseArgs(["--environment", "dev", "--force"])).toThrow(
      /Unknown/,
    );
  });

  it("takes the region from --region, else AWS_REGION, and never defaults one", () => {
    expect(
      parseArgs(["--environment", "dev", "--region", "eu-west-1"], {}).region,
    ).toBe("eu-west-1");
    expect(
      parseArgs(["--environment", "dev"], { AWS_REGION: "us-east-1" }).region,
    ).toBe("us-east-1");
    expect(() => parseArgs(["--environment", "dev"], {})).toThrow(/region/i);
  });
});

describe("workerStateTableName", () => {
  it("is the fixed name arbiter-stack.ts gives the table", () => {
    expect(workerStateTableName("prod")).toBe("citadel-worker-state-prod");
    const stack = fs.readFileSync(
      path.resolve(__dirname, "../../lib/arbiter-stack.ts"),
      "utf8",
    );
    expect(stack).toContain(
      "tableName: `citadel-worker-state-${props.environment}`",
    );
  });
});

describe("runBackfill dry run", () => {
  it("writes nothing and reports the rows that lack a ttl", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [
        { requestId: "old-1" },
        { requestId: "new-1", ttl: NOW_S + 100 },
        { requestId: "old-2" },
      ],
    });

    const result = await run(false);

    expect(updates()).toHaveLength(0);
    expect(result.summary).toMatchObject({
      mode: "dry-run",
      scanned: 3,
      eligible: 2,
      updated: 0,
      skipped: 0,
      failed: 0,
    });
    expect(result.sample).toEqual(["old-1", "old-2"]);
    expect(result.exitCode).toBe(3);
  });

  it("exits 0 when nothing lacks a ttl", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [{ requestId: "a", ttl: NOW_S + 5 }],
    });
    const result = await run(false);
    expect(result.summary.eligible).toBe(0);
    expect(result.exitCode).toBe(0);
  });
});

describe("runBackfill apply", () => {
  it("updates only the rows without a ttl, to now + 7 days", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [
        { requestId: "old-1" },
        { requestId: "new-1", ttl: NOW_S + 100 },
        { requestId: "old-2" },
      ],
    });
    ddbMock.on(UpdateCommand).resolves({});

    const result = await run(true);

    const calls = updates();
    expect(calls.map((c) => c.Key)).toEqual([
      { requestId: "old-1" },
      { requestId: "old-2" },
    ]);
    for (const call of calls) {
      expect(call.TableName).toBe(TABLE);
      expect(call.UpdateExpression).toBe("SET #ttl = :ttl");
      expect(call.ExpressionAttributeNames).toEqual({ "#ttl": "ttl" });
      expect(call.ExpressionAttributeValues).toEqual({
        ":ttl": NOW_S + 7 * 24 * 60 * 60,
      });
    }
    expect(result.summary).toMatchObject({
      mode: "apply",
      scanned: 3,
      eligible: 2,
      updated: 2,
      skipped: 0,
      failed: 0,
    });
    expect(result.exitCode).toBe(0);
  });

  it("never touches a row that has a ttl, whatever its value or type", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [
        { requestId: "zero", ttl: 0 },
        { requestId: "past", ttl: 1 },
        { requestId: "odd", ttl: "soon" },
      ],
    });
    ddbMock.on(UpdateCommand).resolves({});

    const result = await run(true);

    expect(updates()).toHaveLength(0);
    expect(result.summary.eligible).toBe(0);
  });

  it("carries a condition that lets a concurrent writer win and never creates a row", async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [{ requestId: "old-1" }] });
    ddbMock.on(UpdateCommand).resolves({});

    await run(true);

    const [call] = updates();
    expect(call.ConditionExpression).toContain("attribute_not_exists(#ttl)");
    expect(call.ConditionExpression).toContain("attribute_exists(requestId)");
  });

  it("counts a conditional-check failure as skipped, not failed", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [{ requestId: "raced" }, { requestId: "plain" }],
    });
    ddbMock.on(UpdateCommand, { Key: { requestId: "raced" } }).rejects(
      new ConditionalCheckFailedException({
        message: "The conditional request failed",
        $metadata: {},
      }),
    );
    ddbMock.on(UpdateCommand, { Key: { requestId: "plain" } }).resolves({});

    const result = await run(true);

    expect(result.summary).toMatchObject({
      eligible: 2,
      updated: 1,
      skipped: 1,
      failed: 0,
    });
    expect(result.exitCode).toBe(0);
  });

  it("counts any other error as failed, goes on, and exits 1", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [{ requestId: "bad" }, { requestId: "good" }],
    });
    ddbMock
      .on(UpdateCommand, { Key: { requestId: "bad" } })
      .rejects(new Error("ProvisionedThroughputExceededException"));
    ddbMock.on(UpdateCommand, { Key: { requestId: "good" } }).resolves({});

    const result = await run(true);

    expect(result.summary).toMatchObject({ updated: 1, skipped: 0, failed: 1 });
    expect(result.exitCode).toBe(1);
  });

  it("counts a row with no requestId as failed and writes nothing for it", async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [{ data: { x: 1 } }] });
    ddbMock.on(UpdateCommand).resolves({});

    const result = await run(true);

    expect(updates()).toHaveLength(0);
    expect(result.summary.failed).toBe(1);
    expect(result.exitCode).toBe(1);
  });

  it("is safe to run twice: the second pass finds nothing to do", async () => {
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({ Items: [{ requestId: "old-1" }] })
      .resolvesOnce({ Items: [{ requestId: "old-1", ttl: NOW_S + 604800 }] });
    ddbMock.on(UpdateCommand).resolves({});

    const first = await run(true);
    const second = await run(true);

    expect(first.summary.updated).toBe(1);
    expect(second.summary).toMatchObject({ eligible: 0, updated: 0 });
    expect(updates()).toHaveLength(1);
  });
});

describe("runBackfill paging", () => {
  it("pages through the whole table", async () => {
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({
        Items: [{ requestId: "a" }, { requestId: "b", ttl: 5 }],
        LastEvaluatedKey: { requestId: "b" },
      })
      .resolvesOnce({
        Items: [{ requestId: "c" }],
        LastEvaluatedKey: { requestId: "c" },
      })
      .resolvesOnce({ Items: [{ requestId: "d" }] });
    ddbMock.on(UpdateCommand).resolves({});

    const result = await run(true);

    const scans = ddbMock.commandCalls(ScanCommand).map((c) => c.args[0].input);
    expect(scans).toHaveLength(3);
    expect(scans[0].ExclusiveStartKey).toBeUndefined();
    expect(scans[1].ExclusiveStartKey).toEqual({ requestId: "b" });
    expect(scans[2].ExclusiveStartKey).toEqual({ requestId: "c" });
    expect(result.summary).toMatchObject({
      scanned: 4,
      eligible: 3,
      updated: 3,
    });
  });

  it("reads only the key and the ttl, never the row payload", async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [] });

    await run(false);

    const [scan] = ddbMock
      .commandCalls(ScanCommand)
      .map((c) => c.args[0].input);
    expect(scan.TableName).toBe(TABLE);
    expect(scan.ProjectionExpression).toBe("requestId, #ttl");
    expect(scan.ExpressionAttributeNames).toEqual({ "#ttl": "ttl" });
  });

  it("keeps the sample small and free of row payload", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: Array.from({ length: 40 }, (_, i) => ({ requestId: `r-${i}` })),
    });

    const result = await run(false);

    expect(result.summary.eligible).toBe(40);
    expect(result.sample.length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(result)).not.toContain("data");
  });
});

describe("main", () => {
  it("refuses without an environment, before any client exists", async () => {
    await expect(main([])).rejects.toThrow(/--environment/);
    expect(ddbMock.calls()).toHaveLength(0);
  });
});
