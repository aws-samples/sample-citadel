/**
 * Tests for `backfill-list-projection.ts --record-id` (CIT-806).
 *
 * One lagging agents-table row is repaired through registry-sync's
 * `handleGaUpsert` (an UpdateItem merge). The whole-table path replaces rows
 * with a PutItem that carries no code binding, so the selector must never
 * reach it. Every DynamoDB call goes to an in-process fake; no AWS call.
 */

// Environment stubs — must be set before any AWS SDK import
process.env.AWS_REGION = "us-east-1";
process.env.AGENT_CONFIG_TABLE = "test-agents-table";
process.env.TOOLS_CONFIG_TABLE = "test-tools-table";
process.env.REGISTRY_ID = "test-registry-id";
process.env.DLQ_URL = "https://sqs.us-east-1.amazonaws.com/123456789/test-dlq";

import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  UpdateCommand,
  ScanCommand,
  BatchGetCommand,
} from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import type { RegistryRecord } from "../../src/services/registry-service";

const ddbMock = mockClient(DynamoDBDocumentClient);
const sqsMock = mockClient(SQSClient);
const cwMock = mockClient(CloudWatchClient);

jest.mock("../lib/registry-sequential-reader", () => ({
  readRegistrySequentially: jest.fn(),
  hydrateRecord: jest.fn(),
}));

jest.mock("../../src/services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    listResourceSummaries: jest.fn(),
    listResources: jest.fn(),
    getClient: jest.fn(),
    getRegistryId: jest.fn().mockReturnValue("reg-1"),
  })),
}));

// registry-sync reads the other exports of this module, so only resolveKind
// (the script's own kind check) is replaced.
jest.mock("../../src/utils/citadel-kind", () => ({
  ...jest.requireActual("../../src/utils/citadel-kind"),
  resolveKind: jest.fn().mockReturnValue("agent"),
}));

import {
  parseArgs,
  runSingleRecordRepair,
  RecordSelectorError,
} from "../backfill-list-projection";
import {
  hydrateRecord,
  readRegistrySequentially,
} from "../lib/registry-sequential-reader";
import { resolveKind } from "../../src/utils/citadel-kind";

const RECORD_ID = "mkuoIJY9zRab";
const OTHER_ID = "obEoj56JCATf";
const AGENTS_TABLE = "citadel-agents-test";
const EVENT_TIME = "2026-12-13T21:00:00Z";

function makeRecord(overrides: Partial<RegistryRecord> = {}): RegistryRecord {
  return {
    recordId: RECORD_ID,
    name: "lagging-agent",
    description: "An agent",
    status: "APPROVED",
    registryId: "reg-1",
    recordType: "CUSTOM",
    createdAt: new Date("2026-12-12T04:00:00.000Z"),
    updatedAt: new Date("2026-12-12T04:57:23.498Z"),
    customDescriptorContent: JSON.stringify({
      config: { name: "lagging-agent", filename: "lagging_agent.py" },
      createdBy: "someone",
      orgId: "Default",
      categories: ["worker"],
      codeKey: "agents/code/lagging_agent.py",
      codeSha256: "ab".repeat(32),
    }),
    ...overrides,
  } as RegistryRecord;
}

/** The row as the sync left it: pending in the table, with a code binding. */
const LAGGING_ROW = {
  agentId: RECORD_ID,
  name: "lagging-agent",
  createdBy: "someone",
  orgId: "Default",
  registryStatus: "PENDING_APPROVAL",
  state: "pending",
  lastRegistryEventAt: "2026-12-12T04:57:23Z",
  codeKey: "agents/code/lagging_agent.py",
  codeSha256: "ab".repeat(32),
};

const SEEDER_ROW = {
  agentId: RECORD_ID,
  name: "lagging-agent",
  createdBy: "seedConfig",
  projectionVersion: 1,
  registryStatus: "APPROVED",
};

let updated = false;

/** Serves `row` for the record's key, and the repaired row after an update. */
function serveRows(
  row: Record<string, unknown> | undefined,
  pointerRows: Record<string, Record<string, unknown>> = {},
): void {
  updated = false;
  ddbMock.on(UpdateCommand).callsFake(() => {
    updated = true;
    return {};
  });
  ddbMock.on(GetCommand).callsFake((input: { Key: { agentId: string } }) => {
    const id = input.Key.agentId;
    if (id === RECORD_ID) {
      if (!row) return {};
      return {
        Item: updated
          ? { ...row, registryStatus: "APPROVED", state: "active" }
          : { ...row },
      };
    }
    return { Item: pointerRows[id] };
  });
}

function allCommandsSent(): string[] {
  return ddbMock.calls().map((c) => c.args[0].constructor.name);
}

let logs: string[];

beforeEach(() => {
  ddbMock.reset();
  sqsMock.reset();
  cwMock.reset();
  sqsMock.on(SendMessageCommand).resolves({});
  cwMock.on(PutMetricDataCommand).resolves({});
  jest.clearAllMocks();
  (resolveKind as jest.Mock).mockReturnValue("agent");
  (hydrateRecord as jest.Mock).mockResolvedValue({
    record: makeRecord(),
    resourceType: "agent",
  });
  logs = [];
  // parseArgs ends the process on a bad argument; surface that as a throw.
  jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit:${code}`);
  }) as never);
  jest.spyOn(console, "log").mockImplementation((...a) => {
    logs.push(a.join(" "));
  });
  jest.spyOn(console, "warn").mockImplementation();
  jest.spyOn(console, "error").mockImplementation();
});

afterEach(() => {
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------------------

describe("parseArgs --record-id", () => {
  const base = ["--registry-id", "reg-1", "--table-agents", AGENTS_TABLE];

  /**
   * Exit code of a refused command line. A refusal because the flag is not
   * known at all (the state before CIT-806) does not count: the message must
   * come from the selector's own check.
   */
  function exitCode(argv: string[]): number | undefined {
    const errors = console.error as jest.Mock;
    errors.mockClear();
    try {
      parseArgs(argv);
    } catch (err) {
      const m = /^exit:(\d+)$/.exec((err as Error).message);
      if (m) {
        const said = errors.mock.calls.map((c) => c.join(" ")).join("\n");
        return said.includes("Unknown flag") ? -1 : Number(m[1]);
      }
      throw err;
    }
    return undefined;
  }

  test("returns the record id and defaults to a dry run", () => {
    const args = parseArgs([...base, "--record-id", RECORD_ID]);
    expect(args.recordId).toBe(RECORD_ID);
    expect(args.dryRun).toBe(true);
  });

  test("does not need --table-tools when a record is named", () => {
    expect(() => parseArgs([...base, "--record-id", RECORD_ID])).not.toThrow();
  });

  test("without --record-id the whole-table run keeps needing --table-tools", () => {
    expect(exitCode(base)).toBe(1);
    expect(parseArgs([...base, "--table-tools", "t"]).recordId).toBeNull();
  });

  test("refuses --record-id with no value", () => {
    expect(exitCode([...base, "--record-id"])).toBe(1);
  });

  test("refuses --record-id given twice", () => {
    expect(
      exitCode([...base, "--record-id", RECORD_ID, "--record-id", OTHER_ID]),
    ).toBe(1);
  });

  test.each([
    ["a flag in place of the value", "--apply"],
    ["a list", `${RECORD_ID},${OTHER_ID}`],
    ["a wildcard", "*"],
    ["a name instead of an id", "lagging-agent"],
    ["a too-short id", "mkuoIJY9"],
    ["an id with a path character", "mkuoIJY9zRa/"],
    ["an empty value", ""],
  ])("refuses %s", (_label, value) => {
    expect(exitCode([...base, "--record-id", value])).toBe(1);
  });

  test("refuses --limit together with --record-id", () => {
    expect(exitCode([...base, "--record-id", RECORD_ID, "--limit", "5"])).toBe(
      1,
    );
  });

  test("refuses --seeded-names together with --record-id", () => {
    expect(
      exitCode([...base, "--record-id", RECORD_ID, "--seeded-names", "a"]),
    ).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// runSingleRecordRepair
// ---------------------------------------------------------------------------

function run(dryRun: boolean) {
  return runSingleRecordRepair({
    registryId: "reg-1",
    tableAgents: AGENTS_TABLE,
    recordId: RECORD_ID,
    dryRun,
    region: "us-west-2",
    eventTime: EVENT_TIME,
  });
}

describe("runSingleRecordRepair", () => {
  test("dry run reads the one record and the one row and writes nothing", async () => {
    serveRows(LAGGING_ROW);

    const result = await run(true);

    expect(result.outcome).toBe("dry-run");
    expect(hydrateRecord).toHaveBeenCalledTimes(1);
    expect((hydrateRecord as jest.Mock).mock.calls[0][1]).toBe(RECORD_ID);
    expect(readRegistrySequentially).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
  });

  test("dry run prints the fields it would change", async () => {
    serveRows(LAGGING_ROW);

    const result = await run(true);

    expect(result.changedFields).toEqual(
      expect.arrayContaining([
        "registryStatus",
        "state",
        "lastRegistryEventAt",
        "registryRecordUpdatedAt",
      ]),
    );
    const out = logs.join("\n");
    expect(out).toContain("registryStatus: PENDING_APPROVAL -> APPROVED");
    expect(out).toContain("[DRY-RUN]");
  });

  test("dry run does not list the code binding as changed when it matches", async () => {
    serveRows(LAGGING_ROW);

    const result = await run(true);

    expect(result.changedFields).not.toContain("codeKey");
    expect(result.changedFields).not.toContain("codeSha256");
  });

  test("apply writes only the named row, through an UpdateItem merge", async () => {
    serveRows(LAGGING_ROW);

    const result = await run(false);

    expect(result.outcome).toBe("written");
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
    const updates = ddbMock.commandCalls(UpdateCommand);
    expect(updates.length).toBeGreaterThanOrEqual(1);
    for (const u of updates) {
      expect(u.args[0].input.TableName).toBe(AGENTS_TABLE);
      expect(u.args[0].input.Key).toEqual({ agentId: RECORD_ID });
    }
  });

  test("apply never removes or replaces the code binding", async () => {
    serveRows(LAGGING_ROW);

    await run(false);

    for (const u of ddbMock.commandCalls(UpdateCommand)) {
      const input = u.args[0].input;
      const expr = String(input.UpdateExpression);
      const removed = /REMOVE\s+(.*)$/.exec(expr)?.[1] ?? "";
      const names = input.ExpressionAttributeNames as Record<string, string>;
      for (const token of removed.split(",").map((t) => t.trim())) {
        expect(["codeKey", "codeSha256"]).not.toContain(names[token]);
      }
    }
  });

  test("apply stamps the event time and the record version, ordered by a condition", async () => {
    serveRows(LAGGING_ROW);

    await run(false);

    const inputs = ddbMock
      .commandCalls(UpdateCommand)
      .map((u) => u.args[0].input);
    const values = inputs.flatMap((i) =>
      Object.values(i.ExpressionAttributeValues as Record<string, unknown>),
    );
    expect(values).toContain(EVENT_TIME);
    expect(values).toContain("2026-12-12T04:57:23.498Z");
    expect(
      inputs.every(
        (i) =>
          String(i.ConditionExpression).includes("registryRecordUpdatedAt") ||
          String(i.ConditionExpression).includes("#registryRecordUpdatedAt"),
      ),
    ).toBe(true);
  });

  test("apply touches no other table and no other row", async () => {
    serveRows(LAGGING_ROW);

    await run(false);

    for (const c of ddbMock.calls()) {
      const input = c.args[0].input as {
        TableName?: string;
        Key?: Record<string, string>;
      };
      expect(input.TableName).toBe(AGENTS_TABLE);
      if (input.Key && input.Key.agentId !== RECORD_ID) {
        // only read-only pointer probes may name another key
        expect(c.args[0].constructor.name).toBe("GetCommand");
      }
    }
    expect(allCommandsSent()).not.toContain("PutCommand");
  });

  test("refuses a record that is not in the registry before any DynamoDB call", async () => {
    const err = Object.assign(new Error("not found"), {
      name: "ResourceNotFoundException",
    });
    (hydrateRecord as jest.Mock).mockRejectedValue(err);

    await expect(run(false)).rejects.toBeInstanceOf(RecordSelectorError);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("lets any other registry error through unchanged", async () => {
    (hydrateRecord as jest.Mock).mockRejectedValue(new Error("boom"));

    await expect(run(false)).rejects.toThrow("boom");
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("refuses a record that is not an agent before any DynamoDB call", async () => {
    (resolveKind as jest.Mock).mockReturnValue("tool");

    await expect(run(false)).rejects.toBeInstanceOf(RecordSelectorError);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("refuses when the registry answers with a different record id", async () => {
    (hydrateRecord as jest.Mock).mockResolvedValue({
      record: makeRecord({ recordId: OTHER_ID }),
      resourceType: "agent",
    });

    await expect(run(false)).rejects.toBeInstanceOf(RecordSelectorError);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test("refuses a seeder-owned row and writes nothing", async () => {
    serveRows(SEEDER_ROW);

    await expect(run(false)).rejects.toBeInstanceOf(RecordSelectorError);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("refuses a row that a seeder pointer row names", async () => {
    serveRows(LAGGING_ROW, {
      "lagging-agent": {
        agentId: "lagging-agent",
        _canonicalRecordId: RECORD_ID,
      },
    });

    await expect(run(false)).rejects.toBeInstanceOf(RecordSelectorError);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("fails when the row still lags after the write", async () => {
    updated = false;
    ddbMock.on(UpdateCommand).resolves({});
    ddbMock.on(GetCommand).resolves({ Item: { ...LAGGING_ROW } });

    await expect(run(false)).rejects.toThrow(/still/i);
  });
});
