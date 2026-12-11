/**
 * pending-audit.test.ts (CIT-698)
 *
 * beginPendingAudit / completePendingAudit bracket a mutation that is not a
 * DynamoDB write (the registry transition): the pending row is written first,
 * the completed row after.
 */
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  LedgerWriteError,
  type AuditRowInput,
} from "../governance-ledger-writer";
import { beginPendingAudit, completePendingAudit } from "../pending-audit";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "citadel-governance-ledger-test";

/** One EMF line the writer printed with console.log. */
interface EmfLine {
  _aws: {
    CloudWatchMetrics: Array<{
      Namespace: string;
      Dimensions: string[][];
      Metrics: Array<{ Name: string; Unit: string }>;
    }>;
  };
  Scope?: string;
  LedgerWriteError?: number;
}

function emfLines(spy: jest.SpyInstance): EmfLine[] {
  return spy.mock.calls
    .map((c) => {
      try {
        return JSON.parse(String(c[0]));
      } catch {
        return null;
      }
    })
    .filter((l) => l && l._aws);
}

let logSpy: jest.SpyInstance;

beforeEach(() => {
  ddbMock.reset();
  process.env.GOVERNANCE_LEDGER_TABLE = TABLE;
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  delete process.env.GOVERNANCE_LEDGER_TABLE;
});

function input(): AuditRowInput {
  return {
    scope: "registry-approval",
    decision: "permit",
    requestingAgent: "registry-approval",
    targetAgent: "rec-1",
    reason: "App rec-1 APPROVED by admin-1",
    orgId: "org-1",
    decidedBy: "admin-1",
  };
}

describe("pending audit rows", () => {
  const registry = input;

  test("beginPendingAudit writes a row that says it is pending and names the target", async () => {
    ddbMock.on(PutCommand).resolves({});

    const pending = await beginPendingAudit(registry());

    expect(pending.findingId).toEqual(expect.any(String));
    const item = ddbMock.commandCalls(PutCommand)[0].args[0].input
      .Item as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(item.findingId).toBe(pending.findingId);
    expect(item.reason).toMatch(/^PENDING: /);
    expect(item.reason).toContain("rec-1");
    expect(item.target_agent).toBe("rec-1");
    expect(JSON.parse(item.details)).toMatchObject({ phase: "pending" });
  });

  test("beginPendingAudit fails with LedgerWriteError and the metric when the row cannot be written", async () => {
    ddbMock.on(PutCommand).rejects(new Error("ddb down"));

    await expect(beginPendingAudit(registry())).rejects.toBeInstanceOf(
      LedgerWriteError,
    );
    expect(emfLines(logSpy)).toHaveLength(1);
  });

  test("completePendingAudit writes a completed row that points at the pending one", async () => {
    ddbMock.on(PutCommand).resolves({});

    const pending = await beginPendingAudit(registry());
    await completePendingAudit(pending, registry());

    const puts = ddbMock.commandCalls(PutCommand);
    expect(puts).toHaveLength(2);
    const done = puts[1].args[0].input.Item as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(done.reason).toBe("App rec-1 APPROVED by admin-1");
    expect(JSON.parse(done.details)).toMatchObject({
      phase: "completed",
      pendingFindingId: pending.findingId,
    });
  });

  test("completePendingAudit never throws: a failed write is logged and counted", async () => {
    ddbMock.on(PutCommand).resolvesOnce({}).rejects(new Error("ddb down"));

    const pending = await beginPendingAudit(registry());
    await expect(
      completePendingAudit(pending, registry()),
    ).resolves.toBeUndefined();
    expect(emfLines(logSpy)).toHaveLength(1);
  });
});
