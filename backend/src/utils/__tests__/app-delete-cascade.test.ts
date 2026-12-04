/**
 * Unit tests for the table-level steps of the deleteApp cascade. The resolver
 * suite (registry-agent-record-resolver-delete-app-cascade.test.ts) covers
 * the ordering; these cover the branches inside each helper.
 */
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  AppStateUnverifiableError,
  countRunningExecutions,
  deleteAppProjectionRow,
  deleteRevokedKeyRows,
  loadAppRows,
  publishedSignals,
  runningExecutionsWarning,
} from "../app-delete-cascade";

const ddbMock = mockClient(DynamoDBDocumentClient);
const client = () => DynamoDBDocumentClient.from(new DynamoDBClient({}));

beforeEach(() => {
  ddbMock.reset();
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("loadAppRows", () => {
  test("reads the METADATA row with a consistent read", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { appId: "a1", status: "DRAFT" } });
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const rows = await loadAppRows(client(), "apps", "a1");

    expect(rows.meta).toEqual({ appId: "a1", status: "DRAFT" });
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input).toMatchObject({
      ConsistentRead: true,
      Key: { appId: "a1" },
    });
  });

  test("follows LastEvaluatedKey across pages and keeps only this app's key rows", async () => {
    ddbMock.on(GetCommand).resolves({});
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({
        Items: [
          { appId: "a1#APIKEY#k1", status: "REVOKED" },
          { appId: "a1", sortId: "METADATA" },
        ],
        LastEvaluatedKey: { appId: "a1#APIKEY#k1" },
      })
      .resolvesOnce({
        Items: [
          { appId: "a1#APIKEY#k2", status: "ACTIVE" },
          { appId: "other#APIKEY#k3", status: "ACTIVE" },
        ],
      });

    const rows = await loadAppRows(client(), "apps", "a1");

    expect(rows.keyRows).toEqual([
      { pk: "a1#APIKEY#k1", keyId: "k1", status: "REVOKED" },
      { pk: "a1#APIKEY#k2", keyId: "k2", status: "ACTIVE" },
    ]);
    expect(
      ddbMock.commandCalls(QueryCommand)[1].args[0].input.ExclusiveStartKey,
    ).toEqual({ appId: "a1#APIKEY#k1" });
  });

  test("fails closed when the key listing never finishes within the page budget", async () => {
    ddbMock.on(GetCommand).resolves({});
    ddbMock
      .on(QueryCommand)
      .resolves({ Items: [], LastEvaluatedKey: { appId: "more" } });

    await expect(loadAppRows(client(), "apps", "a1")).rejects.toBeInstanceOf(
      AppStateUnverifiableError,
    );
  });

  test("fails closed when the METADATA read throws", async () => {
    ddbMock.on(GetCommand).rejects(new Error("throttled"));

    await expect(loadAppRows(client(), "apps", "a1")).rejects.toThrow(
      /Unable to verify/,
    );
  });
});

describe("publishedSignals", () => {
  const rows = (meta: Record<string, unknown> | undefined, keys: unknown[]) =>
    ({
      meta,
      keyRows: keys.map((status, i) => ({
        pk: `a1#APIKEY#k${i}`,
        keyId: `k${i}`,
        status,
      })),
    }) as never;

  test("is empty for a draft app with only revoked keys", () => {
    expect(
      publishedSignals(rows({ status: "DRAFT" }, ["REVOKED"]), "DRAFT"),
    ).toEqual([]);
  });

  test("is empty when there is no METADATA row and no keys", () => {
    expect(publishedSignals(rows(undefined, []), undefined)).toEqual([]);
  });

  test.each([
    ["manifest status", rows({ status: "DRAFT" }, []), "PUBLISHED", /manifest/],
    ["metadata status", rows({ status: "PUBLISHED" }, []), "DRAFT", /metadata/],
    ["apiId", rows({ status: "DRAFT", apiId: "x1" }, []), "DRAFT", /endpoint/],
    [
      "active key",
      rows({ status: "DRAFT" }, ["ACTIVE"]),
      "DRAFT",
      /1 API key is not revoked/,
    ],
    [
      "unknown key status",
      rows({ status: "DRAFT" }, [undefined]),
      "DRAFT",
      /not revoked/,
    ],
  ])("reports the %s signal", (_name, r, manifestStatus, re) => {
    expect(publishedSignals(r, manifestStatus).join(" ")).toMatch(re);
  });

  test("an empty-string apiId is not a signal", () => {
    expect(
      publishedSignals(rows({ status: "DRAFT", apiId: "" }, []), "DRAFT"),
    ).toEqual([]);
  });

  test("pluralises the key count", () => {
    expect(
      publishedSignals(rows({}, ["ACTIVE", "ACTIVE"]), "DRAFT").join(" "),
    ).toMatch(/2 API keys are not revoked/);
  });
});

describe("deleteRevokedKeyRows", () => {
  test("is a no-op for an app without key rows", async () => {
    await deleteRevokedKeyRows(client(), "apps", "a1", []);
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("names the key and never the hash when a delete fails", async () => {
    ddbMock.on(DeleteCommand).rejects(new Error("ConditionalCheckFailed"));

    const err = await deleteRevokedKeyRows(client(), "apps", "a1", [
      { pk: "a1#APIKEY#k1", keyId: "k1", status: "REVOKED" },
    ]).catch((e: Error) => e);

    expect((err as Error).message).toMatch(/API key k1/);
    expect((err as Error).message).not.toMatch(/ConditionalCheckFailed/);
  });
});

describe("deleteAppProjectionRow", () => {
  test("returns false without a table name and sends nothing", async () => {
    await expect(deleteAppProjectionRow(client(), "", "a1")).resolves.toBe(
      false,
    );
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("returns true after deleting by agentId", async () => {
    ddbMock.on(DeleteCommand).resolves({});
    await expect(
      deleteAppProjectionRow(client(), "agents", "a1"),
    ).resolves.toBe(true);
    expect(ddbMock.commandCalls(DeleteCommand)[0].args[0].input).toEqual({
      TableName: "agents",
      Key: { agentId: "a1" },
    });
  });

  test("returns false when the delete throws", async () => {
    ddbMock.on(DeleteCommand).rejects(new Error("down"));
    await expect(
      deleteAppProjectionRow(client(), "agents", "a1"),
    ).resolves.toBe(false);
  });
});

describe("countRunningExecutions", () => {
  test("is unchecked without a table", async () => {
    await expect(
      countRunningExecutions(client(), undefined, ["w"]),
    ).resolves.toEqual({ checked: false });
  });

  test("marks the result partial when more than 25 workflows were given", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const ids = Array.from({ length: 30 }, (_, i) => `w${i}`);

    const result = await countRunningExecutions(client(), "ex", ids);

    expect(result).toEqual({ checked: true, running: 0, partial: true });
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(25);
  });

  test("marks the result partial when a workflow has more executions than one page", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{ executionId: "e", status: "running" }],
      LastEvaluatedKey: { executionId: "e" },
    });

    await expect(
      countRunningExecutions(client(), "ex", ["w1"]),
    ).resolves.toEqual({ checked: true, running: 1, partial: true });
  });

  test("treats a missing status as not terminal", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [{ executionId: "e" }] });
    await expect(
      countRunningExecutions(client(), "ex", ["w1"]),
    ).resolves.toMatchObject({ running: 1 });
  });
});

describe("runningExecutionsWarning", () => {
  test("is undefined when nothing is running", () => {
    expect(
      runningExecutionsWarning({ checked: true, running: 0, partial: false }),
    ).toBeUndefined();
  });

  test("uses the singular for one execution", () => {
    expect(
      runningExecutionsWarning({ checked: true, running: 1, partial: false }),
    ).toMatch(/^1 execution of this app's workflows is still in progress/);
  });

  test("says at least when the read was partial", () => {
    expect(
      runningExecutionsWarning({ checked: true, running: 3, partial: true }),
    ).toMatch(/^At least 3 executions .* are still in progress/);
  });

  test("reports an unchecked result", () => {
    expect(runningExecutionsWarning({ checked: false })).toMatch(
      /could not be checked/,
    );
  });
});
