/**
 * listGovernanceFindings fills its limit AFTER filtering (CIT-803).
 *
 * DynamoDB applies `Limit` before `FilterExpression`, so a page of 50
 * evaluated rows can hold 0 matches while a deny sits further on. The
 * resolver must keep reading until `limit` rows match, the data ends, or a
 * page bound is reached. These tests use a fake table that applies Limit
 * before the filter, the way DynamoDB does. No AWS call is made.
 */

process.env.ENVIRONMENT = "test";
process.env.GOVERNANCE_LEDGER_TABLE = "citadel-governance-ledger-test";
process.env.REGISTRY_ID = "reg-test-1";

import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";

jest.mock("../../utils/auth-event");
jest.mock("../../utils/governance-flag");
jest.mock("../../adapters/registry", () => ({
  getUnifiedRegistry: jest.fn(),
}));
jest.mock("../../services/registry-service", () => ({
  TypeMismatchError: class TypeMismatchError extends Error {},
  RegistryService: jest.fn().mockImplementation(() => ({
    getRegistryId: () => "reg-test-1",
  })),
}));

import { isAdminFromEvent, extractOrgFromEvent } from "../../utils/auth-event";
import { handler } from "../governance-ui-resolver";

const ddbMock = mockClient(DynamoDBDocumentClient);
const isAdminMock = isAdminFromEvent as jest.MockedFunction<
  typeof isAdminFromEvent
>;
const orgMock = extractOrgFromEvent as jest.MockedFunction<
  typeof extractOrgFromEvent
>;

type Row = Record<string, unknown>;
type Key = Record<string, unknown>;

function makeEvent(args: Record<string, unknown>) {
  return {
    arguments: args,
    identity: {},
    info: {
      fieldName: "listGovernanceFindings",
      parentTypeName: "Query",
      variables: {},
    },
    request: { headers: {} },
    source: null,
    prev: null,
    stash: {},
  } as unknown as Parameters<typeof handler>[0];
}

function row(i: number, decision: string, extra: Row = {}): Row {
  return {
    findingId: `f-${String(i).padStart(4, "0")}`,
    workflowId: "wf-1",
    decision,
    reason: "r",
    requesting_agent: "a",
    target_agent: "b",
    timestamp: 1_700_000_000 + i,
    ...extra,
  };
}

/** Rows in table order; Limit evaluates rows, then the filter drops some. */
function fakePage(
  table: Row[],
  input: {
    Limit?: number;
    ExclusiveStartKey?: Key;
    ExpressionAttributeValues?: Record<string, unknown>;
  },
  startKeyOf: (r: Row) => Key,
  position: (k: Key) => number,
) {
  const start = input.ExclusiveStartKey
    ? position(input.ExclusiveStartKey) + 1
    : 0;
  const limit = input.Limit ?? table.length;
  const evaluated = table.slice(start, start + limit);
  const values = input.ExpressionAttributeValues ?? {};
  const items = evaluated.filter(
    (r) =>
      (values[":decision"] === undefined ||
        r.decision === values[":decision"]) &&
      (values[":since"] === undefined ||
        (r.timestamp as number) >= (values[":since"] as number)),
  );
  const more = start + limit < table.length;
  return {
    Items: items,
    ...(more
      ? { LastEvaluatedKey: startKeyOf(evaluated[evaluated.length - 1]) }
      : {}),
  };
}

function installFakeTable(table: Row[]) {
  const indexOf = (k: Key) =>
    table.findIndex((r) => r.findingId === k.findingId);
  ddbMock
    .on(ScanCommand)
    .callsFake((input) =>
      fakePage(table, input, (r) => ({ findingId: r.findingId }), indexOf),
    );
  ddbMock
    .on(QueryCommand)
    .callsFake((input) =>
      fakePage(
        table,
        input,
        (r) => ({
          findingId: r.findingId,
          orgId: r.orgId,
          timestamp: r.timestamp,
        }),
        indexOf,
      ),
    );
}

type Page = { items: { findingId: string }[]; nextCursor: string | null };
async function list(args: Record<string, unknown>): Promise<Page> {
  return (await handler(makeEvent(args))) as Page;
}

async function pageThrough(args: Record<string, unknown>): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 200; i++) {
    const page: Page = await list({ ...args, cursor });
    ids.push(...page.items.map((r) => r.findingId));
    cursor = page.nextCursor;
    if (!cursor) return ids;
  }
  throw new Error("paging did not end");
}

beforeEach(() => {
  ddbMock.reset();
  isAdminMock.mockReset();
  orgMock.mockReset();
  jest.spyOn(console, "warn").mockImplementation();
  jest.spyOn(console, "error").mockImplementation();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("admin Scan path", () => {
  beforeEach(() => isAdminMock.mockReturnValue(true));

  test("60 non-matching rows then one deny: the first page returns the deny", async () => {
    const table = [
      ...Array.from({ length: 60 }, (_, i) => row(i, "permit")),
      row(60, "deny"),
    ];
    installFakeTable(table);

    const page = await list({ decision: "deny", limit: 50 });

    expect(page.items.map((r) => r.findingId)).toEqual(["f-0060"]);
    expect(page.nextCursor).toBeNull();
  });

  test("a page never holds more than the limit, and paging yields every match once, in order", async () => {
    const table = Array.from({ length: 300 }, (_, i) =>
      row(i, i % 7 === 0 ? "deny" : "permit"),
    );
    installFakeTable(table);
    const expected = table
      .filter((r) => r.decision === "deny")
      .map((r) => r.findingId);

    const first = await list({ decision: "deny", limit: 5 });
    expect(first.items).toHaveLength(5);

    expect(await pageThrough({ decision: "deny", limit: 5 })).toEqual(expected);
  });

  test("sinceTs filter alone also fills the limit", async () => {
    const table = Array.from({ length: 200 }, (_, i) => row(i, "permit"));
    installFakeTable(table);

    const page = await list({ sinceTs: 1_700_000_000 + 190, limit: 50 });

    expect(page.items).toHaveLength(10);
    expect(page.nextCursor).toBeNull();
  });

  test("stops at the page bound and still hands back a cursor to resume from", async () => {
    const table = Array.from({ length: 5000 }, (_, i) => row(i, "permit"));
    table.push(row(5000, "deny"));
    installFakeTable(table);

    const page = await list({ decision: "deny", limit: 50 });

    expect(page.items).toEqual([]);
    expect(page.nextCursor).not.toBeNull();
    const calls = ddbMock.commandCalls(ScanCommand).length;
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThanOrEqual(25);
    // Resuming from the cursor reaches the deny.
    expect(await pageThrough({ decision: "deny", limit: 50 })).toEqual([
      "f-5000",
    ]);
  });

  test("without a filter one page is read, as before", async () => {
    const table = Array.from({ length: 120 }, (_, i) => row(i, "permit"));
    installFakeTable(table);

    const page = await list({ limit: 50 });

    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).not.toBeNull();
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(1);
  });
});

describe("non-admin org-index Query path", () => {
  beforeEach(() => {
    isAdminMock.mockReturnValue(false);
    orgMock.mockResolvedValue("org-a");
  });

  test("60 non-matching rows then one deny: the first page returns the deny", async () => {
    const table = [
      ...Array.from({ length: 60 }, (_, i) =>
        row(i, "permit", { orgId: "org-a" }),
      ),
      row(60, "deny", { orgId: "org-a" }),
    ];
    installFakeTable(table);

    const page = await list({ decision: "deny", limit: 50 });

    expect(page.items.map((r) => r.findingId)).toEqual(["f-0060"]);
    expect(page.nextCursor).toBeNull();
  });

  test("paging yields every match once, in order, and the cursor stays inside the org-index key shape", async () => {
    const table = Array.from({ length: 300 }, (_, i) =>
      row(i, i % 7 === 0 ? "deny" : "permit", { orgId: "org-a" }),
    );
    installFakeTable(table);
    const expected = table
      .filter((r) => r.decision === "deny")
      .map((r) => r.findingId);

    const first = await list({ decision: "deny", limit: 5 });
    expect(first.items).toHaveLength(5);
    const key = JSON.parse(
      Buffer.from(first.nextCursor as string, "base64").toString("utf8"),
    );
    expect(Object.keys(key).sort()).toEqual([
      "findingId",
      "orgId",
      "timestamp",
    ]);
    expect(key.orgId).toBe("org-a");

    expect(await pageThrough({ decision: "deny", limit: 5 })).toEqual(expected);
  });
});

describe("workflowId GSI path with a decision filter", () => {
  test("60 non-matching rows then one deny: the first page returns the deny", async () => {
    isAdminMock.mockReturnValue(true);
    const table = [
      ...Array.from({ length: 60 }, (_, i) => row(i, "permit")),
      row(60, "deny"),
    ];
    installFakeTable(table);

    const page = await list({
      workflowId: "wf-1",
      decision: "deny",
      limit: 50,
    });

    expect(page.items.map((r) => r.findingId)).toEqual(["f-0060"]);
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
  });
});
