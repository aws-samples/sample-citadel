/**
 * governance-ledger-writer-atomic.test.ts (CIT-698)
 *
 * A human decision and its ledger row must not part company:
 *  - every LedgerWriteError raises a metric the telemetry stack alarms on;
 *  - commitWithAuditRow commits a DynamoDB mutation and its ledger row in one
 *    TransactWriteItems call, so a failed ledger write leaves no mutation;
 */
import {
  DynamoDBDocumentClient,
  PutCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  commitWithAuditRow,
  LedgerWriteError,
  recordDeleteAudit,
  writeAuditRow,
  type AuditRowInput,
} from "../governance-ledger-writer";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "citadel-governance-ledger-test";

function input(overrides: Partial<AuditRowInput> = {}): AuditRowInput {
  return {
    scope: "workflow-publish-approval",
    decision: "permit",
    requestingAgent: "workflow-publish-approval",
    targetAgent: "wf-1",
    reason: "Workflow wf-1 published by user-1",
    orgId: "org-1",
    decidedBy: "user-1",
    ...overrides,
  };
}

const MUTATION = {
  Update: {
    TableName: "citadel-workflows-test",
    Key: { workflowId: "wf-1" },
    UpdateExpression: "SET #status = :s",
    ConditionExpression: "#version = :v",
    ExpressionAttributeNames: { "#status": "status" },
    ExpressionAttributeValues: { ":s": "PUBLISHED", ":v": 1 },
  },
};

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

function cancelled(codes: string[]): Error {
  return Object.assign(new Error("Transaction cancelled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });
}

let logSpy: jest.SpyInstance;

beforeEach(() => {
  ddbMock.reset();
  process.env.GOVERNANCE_LEDGER_TABLE = TABLE;
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  delete process.env.GOVERNANCE_LEDGER_TABLE;
});

describe("LedgerWriteError metric", () => {
  test("a failed ledger put emits one LedgerWriteError datapoint dimensioned by scope", async () => {
    ddbMock.on(PutCommand).rejects(new Error("ddb down"));

    await expect(writeAuditRow(input())).rejects.toBeInstanceOf(
      LedgerWriteError,
    );

    const lines = emfLines(logSpy);
    expect(lines).toHaveLength(1);
    const cw = lines[0]._aws.CloudWatchMetrics[0];
    expect(cw.Namespace).toBe("Citadel/Governance");
    expect(cw.Metrics).toEqual([{ Name: "LedgerWriteError", Unit: "Count" }]);
    expect(cw.Dimensions).toEqual([["Scope"], []]);
    expect(lines[0].Scope).toBe("workflow-publish-approval");
    expect(lines[0].LedgerWriteError).toBe(1);
  });

  test("a row refused by validation also emits the metric", async () => {
    await expect(writeAuditRow(input({ reason: "" }))).rejects.toBeInstanceOf(
      LedgerWriteError,
    );
    expect(emfLines(logSpy)).toHaveLength(1);
  });

  test("a missing ledger table emits the metric", async () => {
    delete process.env.GOVERNANCE_LEDGER_TABLE;
    await expect(writeAuditRow(input())).rejects.toBeInstanceOf(
      LedgerWriteError,
    );
    expect(emfLines(logSpy)).toHaveLength(1);
  });

  test("a refused delete audit emits the metric", async () => {
    await expect(
      recordDeleteAudit({
        kind: "app",
        recordId: "",
        orgId: "org-1",
        actor: { sub: "u", role: "admin" },
      }),
    ).rejects.toBeInstanceOf(LedgerWriteError);
    expect(emfLines(logSpy)).toHaveLength(1);
  });

  test("a successful write emits nothing", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input());
    expect(emfLines(logSpy)).toHaveLength(0);
  });

  test("a blank scope is reported under the dimension value 'unknown'", async () => {
    await expect(
      writeAuditRow(input({ scope: "" as never })),
    ).rejects.toBeInstanceOf(LedgerWriteError);
    expect(emfLines(logSpy)[0].Scope).toBe("unknown");
  });
});

describe("commitWithAuditRow", () => {
  test("commits the mutation and the ledger row in ONE TransactWriteItems call", async () => {
    ddbMock.on(TransactWriteCommand).resolves({});

    const findingId = await commitWithAuditRow(input(), MUTATION);

    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    const calls = ddbMock.commandCalls(TransactWriteCommand);
    expect(calls).toHaveLength(1);
    const items = calls[0].args[0].input.TransactItems!;
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual(MUTATION);
    const put = items[1].Put!;
    expect(put.TableName).toBe(TABLE);
    expect(put.ConditionExpression).toBe("attribute_not_exists(findingId)");
    expect(put.Item).toMatchObject({
      findingId,
      scope_evaluated: "workflow-publish-approval",
      decision: "permit",
      target_agent: "wf-1",
      orgId: "org-1",
      decided_by: "user-1",
    });
    expect(emfLines(logSpy)).toHaveLength(0);
  });

  test("refuses an invalid row before any write, with the metric", async () => {
    await expect(
      commitWithAuditRow(input({ orgId: "" }), MUTATION),
    ).rejects.toBeInstanceOf(LedgerWriteError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(emfLines(logSpy)).toHaveLength(1);
  });

  test("a cancelled transaction whose ledger put failed is a LedgerWriteError with the metric", async () => {
    ddbMock
      .on(TransactWriteCommand)
      .rejects(cancelled(["None", "ValidationError"]));

    await expect(commitWithAuditRow(input(), MUTATION)).rejects.toBeInstanceOf(
      LedgerWriteError,
    );
    expect(emfLines(logSpy)).toHaveLength(1);
  });

  test("a failed mutation condition surfaces as ConditionalCheckFailedException and no metric", async () => {
    ddbMock
      .on(TransactWriteCommand)
      .rejects(cancelled(["ConditionalCheckFailed", "None"]));

    await expect(commitWithAuditRow(input(), MUTATION)).rejects.toMatchObject({
      name: "ConditionalCheckFailedException",
    });
    expect(emfLines(logSpy)).toHaveLength(0);
  });

  test("any other transaction failure is a LedgerWriteError (nothing committed)", async () => {
    ddbMock.on(TransactWriteCommand).rejects(new Error("throttled"));

    const err = await commitWithAuditRow(input(), MUTATION).catch((e) => e);
    expect(err).toBeInstanceOf(LedgerWriteError);
    expect(String(err.message)).toMatch(/throttled/);
    expect(emfLines(logSpy)).toHaveLength(1);
  });
});
