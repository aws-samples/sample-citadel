/**
 * CIT-871: the health monitor writes a data store's status only if the store
 * still exists and was not changed since the scan.
 *
 * The monitor scans CONNECTED and ERROR stores, probes them, and writes each
 * result afterwards. An admin action in that window (disconnect, delete,
 * update) must not be overwritten, and a deleted store must not be re-created
 * by the write.
 *
 * The DynamoDB fake below evaluates the ConditionExpression the code sends
 * (it does not assume one): a write applies only when the condition holds, and
 * an UpdateItem on a missing key creates the item, as DynamoDB does.
 */
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

jest.mock("../adapters/registry", () => ({ getAdapter: jest.fn() }));

import { getAdapter } from "../adapters/registry";

type Row = Record<string, unknown>;
type UpdateInput = {
  Key: { dataStoreId: string };
  UpdateExpression: string;
  ConditionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
};

const ddbMock = mockClient(DynamoDBDocumentClient);
let table: Map<string, Row>;
let updates: UpdateInput[];
// Runs while the monitor probes, before it writes: the admin's action.
let duringProbe: () => void;

function resolveName(token: string, names: Record<string, string>): string {
  return token.startsWith("#") ? names[token] : token;
}

/** Evaluates the subset of ConditionExpression the monitor may send. */
function conditionHolds(input: UpdateInput, row: Row | undefined): boolean {
  if (!input.ConditionExpression) return true;
  const names = input.ExpressionAttributeNames ?? {};
  const values = input.ExpressionAttributeValues ?? {};
  return input.ConditionExpression.split(/\s+AND\s+/).every((term) => {
    const t = term.trim();
    let m = /^attribute_exists\((\S+)\)$/.exec(t);
    if (m) return row !== undefined && resolveName(m[1], names) in row;
    m = /^attribute_not_exists\((\S+)\)$/.exec(t);
    if (m) return row === undefined || !(resolveName(m[1], names) in row);
    m = /^(\S+)\s*=\s*(:\S+)$/.exec(t);
    if (m) {
      return (
        row !== undefined && row[resolveName(m[1], names)] === values[m[2]]
      );
    }
    throw new Error(`fake cannot evaluate condition term: ${t}`);
  });
}

/** Applies `SET a = :x, b = :y REMOVE c` to the row (creating it if absent). */
function applyUpdate(input: UpdateInput): void {
  const names = input.ExpressionAttributeNames ?? {};
  const values = input.ExpressionAttributeValues ?? {};
  const id = input.Key.dataStoreId;
  const row: Row = table.get(id) ?? { dataStoreId: id };
  const [setPart, removePart] = input.UpdateExpression.replace(
    /^\s*SET\s+/,
    "",
  ).split(/\s+REMOVE\s+/);
  for (const assignment of setPart.split(",")) {
    const [lhs, rhs] = assignment.split("=").map((s) => s.trim());
    row[resolveName(lhs, names)] = values[rhs];
  }
  if (removePart) {
    for (const attr of removePart.split(",")) {
      delete row[resolveName(attr.trim(), names)];
    }
  }
  table.set(id, row);
}

function seed(overrides: Row = {}): Row {
  const row: Row = {
    dataStoreId: "ds-1",
    orgId: "org-a",
    type: "SNOWFLAKE",
    status: "CONNECTED",
    version: 1,
    config: JSON.stringify({ accountIdentifier: "acct" }),
    ...overrides,
  };
  table.set(row.dataStoreId as string, row);
  return row;
}

function probeResult(success: boolean, message = "probe message") {
  (getAdapter as jest.Mock).mockReturnValue({
    // A credential-backed adapter: no scoped role, so no STS call.
    spec: { authentication: { method: "BASIC_AUTH" } },
    testConnection: jest.fn(async () => {
      duringProbe();
      return { success, message };
    }),
  });
}

let handler: (
  e?: unknown,
  c?: { invokedFunctionArn?: string },
) => Promise<void>;
let logSpy: jest.SpyInstance;

beforeAll(async () => {
  process.env.DATASTORES_TABLE = "datastores-test";
  ({ handler } = await import("../health-monitor"));
});

beforeEach(() => {
  table = new Map();
  updates = [];
  duringProbe = () => {};
  ddbMock.reset();
  ddbMock.on(ScanCommand).callsFake(() => ({
    // The scan reads a snapshot; later table changes do not alter it.
    Items: [...table.values()]
      .filter((r) => r.status === "CONNECTED" || r.status === "ERROR")
      .map((r) => ({ ...r })),
  }));
  ddbMock.on(UpdateCommand).callsFake((input: UpdateInput) => {
    updates.push(input);
    if (!conditionHolds(input, table.get(input.Key.dataStoreId))) {
      const err = new Error("The conditional request failed");
      err.name = "ConditionalCheckFailedException";
      throw err;
    }
    applyUpdate(input);
    return {};
  });
  logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
});

const run = () =>
  handler(
    {},
    { invokedFunctionArn: "arn:aws:lambda:us-west-2:123456789012:function:m" },
  );

describe("health monitor status write (CIT-871)", () => {
  test("a store disconnected during the probe stays DISCONNECTED", async () => {
    seed();
    probeResult(true);
    duringProbe = () => {
      table.set("ds-1", {
        ...table.get("ds-1")!,
        status: "DISCONNECTED",
        version: 2,
      });
    };

    await run();

    expect(table.get("ds-1")).toMatchObject({
      status: "DISCONNECTED",
      version: 2,
    });
  });

  test("a store deleted during the probe is not re-created", async () => {
    seed();
    probeResult(false, "connection refused");
    duringProbe = () => {
      table.delete("ds-1");
    };

    await run();

    expect(table.has("ds-1")).toBe(false);
  });

  test("a store whose configuration was updated during the probe is not written", async () => {
    // The update bumps the version and leaves the status CONNECTED: only the
    // version tells the monitor that its probe saw the old configuration.
    seed();
    probeResult(false, "old endpoint unreachable");
    duringProbe = () => {
      table.set("ds-1", { ...table.get("ds-1")!, version: 2 });
    };

    await run();

    expect(table.get("ds-1")).toMatchObject({
      status: "CONNECTED",
      version: 2,
    });
    expect(table.get("ds-1")).not.toHaveProperty("errorMessage");
  });

  test("a status another run changed during the probe is not overwritten", async () => {
    // The monitor does not bump the version, so a concurrent run's write
    // leaves it as it was: only the scanned status tells the runs apart.
    seed();
    probeResult(true);
    duringProbe = () => {
      table.set("ds-1", {
        ...table.get("ds-1")!,
        status: "ERROR",
        errorMessage: "other run",
      });
    };

    await run();

    expect(table.get("ds-1")).toMatchObject({
      status: "ERROR",
      errorMessage: "other run",
    });
  });

  test("a skipped write sends one update and no follow-up ERROR write", async () => {
    seed();
    probeResult(true);
    duringProbe = () => {
      table.delete("ds-1");
    };

    await run();

    expect(updates).toHaveLength(1);
  });

  test("a skipped write is logged and the run completes", async () => {
    seed();
    probeResult(true);
    duringProbe = () => {
      table.delete("ds-1");
    };

    await expect(run()).resolves.toBeUndefined();

    const lines = logSpy.mock.calls.map((c) => String(c[0]));
    expect(
      lines.some(
        (l) => l.includes("changed since the scan") && l.includes("ds-1"),
      ),
    ).toBe(true);
  });

  test("one skipped store does not stop the others", async () => {
    seed({ dataStoreId: "ds-gone" });
    seed({ dataStoreId: "ds-kept" });
    probeResult(false, "down");
    duringProbe = () => {
      table.delete("ds-gone");
    };

    await run();

    expect(table.has("ds-gone")).toBe(false);
    expect(table.get("ds-kept")).toMatchObject({
      status: "ERROR",
      errorMessage: "down",
    });
  });

  test("an unchanged CONNECTED store that fails its probe is written ERROR with the message, version kept", async () => {
    seed();
    probeResult(false, "connection refused");

    await run();

    expect(table.get("ds-1")).toMatchObject({
      status: "ERROR",
      errorMessage: "connection refused",
      version: 1,
    });
  });

  test("an unchanged ERROR store that recovers is written CONNECTED and its message removed", async () => {
    seed({ status: "ERROR", errorMessage: "earlier failure" });
    probeResult(true);

    await run();

    const row = table.get("ds-1")!;
    expect(row).toMatchObject({ status: "CONNECTED", version: 1 });
    expect(row).not.toHaveProperty("errorMessage");
  });

  test("a legacy row with no version attribute is written when unchanged", async () => {
    delete seed().version;
    probeResult(false, "down");

    await run();

    expect(table.get("ds-1")).toMatchObject({
      status: "ERROR",
      errorMessage: "down",
    });
  });

  test("a legacy row given a version after the scan is not written", async () => {
    delete seed().version;
    probeResult(false, "down");
    duringProbe = () => {
      table.set("ds-1", { ...table.get("ds-1")!, version: 1 });
    };

    await run();

    expect(table.get("ds-1")).toMatchObject({
      status: "CONNECTED",
      version: 1,
    });
  });
});
