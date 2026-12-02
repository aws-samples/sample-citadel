/**
 * governance-ledger-writer.test.ts — generic write-once audit row writer for
 * human approval decisions and intake privileged mutations.
 *
 * The row shape mirrors arbiter/governance/ledger.py::_serialize_finding
 * (GovernanceFinding in arbiter/governance/models.py): camelCase key-schema
 * attributes (findingId, workflowId, timestamp), snake_case dataclass fields
 * (decision, requesting_agent, target_agent, reason, scope_evaluated), and
 * optional camelCase aliases (orgId, runId, traceId).
 */
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  LedgerWriteError,
  writeAuditRow,
  type AuditRowInput,
} from "../governance-ledger-writer";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "citadel-governance-ledger-test";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => {
  ddbMock.reset();
  process.env.GOVERNANCE_LEDGER_TABLE = TABLE;
});

afterAll(() => {
  delete process.env.GOVERNANCE_LEDGER_TABLE;
});

function input(overrides: Partial<AuditRowInput> = {}): AuditRowInput {
  return {
    scope: "registry-approval",
    decision: "permit",
    requestingAgent: "registry-approval",
    targetAgent: "agent-record-1",
    reason: "Approved agent-record-1",
    orgId: "org-1",
    decidedBy: "user-sub-1",
    ...overrides,
  };
}

function putItem(): Record<string, unknown> {
  const calls = ddbMock.commandCalls(PutCommand);
  expect(calls).toHaveLength(1);
  return calls[0].args[0].input.Item as Record<string, unknown>;
}

describe("writeAuditRow", () => {
  test("writes the GovernanceFinding row shape with the exact Python attribute names", async () => {
    ddbMock.on(PutCommand).resolves({});
    const before = Date.now() / 1000;
    await writeAuditRow(
      input({ workflowId: "wf-1", runId: "run-1", traceId: "trace-1" }),
    );
    const after = Date.now() / 1000;

    const item = putItem();
    expect(item.findingId).toMatch(UUID_RE);
    expect(item.workflowId).toBe("wf-1");
    expect(item.decision).toBe("permit");
    expect(item.requesting_agent).toBe("registry-approval");
    expect(item.target_agent).toBe("agent-record-1");
    expect(item.reason).toBe("Approved agent-record-1");
    expect(item.scope_evaluated).toBe("registry-approval");
    expect(item.orgId).toBe("org-1");
    expect(item.runId).toBe("run-1");
    expect(item.traceId).toBe("trace-1");
    expect(item.decided_by).toBe("user-sub-1");
    expect(typeof item.timestamp).toBe("number");
    expect(item.timestamp as number).toBeGreaterThanOrEqual(before);
    expect(item.timestamp as number).toBeLessThanOrEqual(after);
    expect(item.ttl as number).toBeGreaterThan(item.timestamp as number);
  });

  test("accepts the org-enforcement-mode scope and stores it as scope_evaluated", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(
      input({
        scope: "org-enforcement-mode",
        requestingAgent: "org-enforcement-mode",
        targetAgent: "acme",
        orgId: "acme",
        workflowId: "AUDIT#org-enforcement-mode#org-uuid",
      }),
    );
    const item = putItem();
    expect(item.scope_evaluated).toBe("org-enforcement-mode");
    expect(item.workflowId).toBe("AUDIT#org-enforcement-mode#org-uuid");
    expect(item.orgId).toBe("acme");
  });

  test("never emits the snake_case duplicates of the camelCase key-schema attributes", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input());
    const item = putItem();
    expect(item).not.toHaveProperty("finding_id");
    expect(item).not.toHaveProperty("workflow_id");
    expect(item).not.toHaveProperty("org_id");
    expect(item).not.toHaveProperty("trace_id");
    expect(item).not.toHaveProperty("run_id");
  });

  test("omits runId and traceId when absent (byte-identical-when-absent discipline)", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input());
    const item = putItem();
    expect(item).not.toHaveProperty("runId");
    expect(item).not.toHaveProperty("traceId");
  });

  test("defaults workflowId to a scope-and-target grouping key so the workflow-index GSI can find the row", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input());
    expect(putItem().workflowId).toBe("AUDIT#registry-approval#agent-record-1");
  });

  test("keeps decision lowercase permit|deny so Ledger.tsx filters match", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input({ decision: "deny" }));
    expect(putItem().decision).toBe("deny");
  });

  test("writes to the table named by GOVERNANCE_LEDGER_TABLE", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input());
    expect(ddbMock.commandCalls(PutCommand)[0].args[0].input.TableName).toBe(
      TABLE,
    );
  });

  test("write-once: PutItem carries attribute_not_exists(findingId)", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input());
    expect(
      ddbMock.commandCalls(PutCommand)[0].args[0].input.ConditionExpression,
    ).toBe("attribute_not_exists(findingId)");
  });

  test("mints a fresh findingId per call", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input());
    await writeAuditRow(input());
    const ids = ddbMock
      .commandCalls(PutCommand)
      .map((c) => (c.args[0].input.Item as Record<string, unknown>).findingId);
    expect(new Set(ids).size).toBe(2);
  });

  test("returns the findingId it wrote", async () => {
    ddbMock.on(PutCommand).resolves({});
    const id = await writeAuditRow(input());
    expect(id).toBe(putItem().findingId);
  });
});

describe("writeAuditRow fail-closed behaviour", () => {
  test("throws LedgerWriteError when DynamoDB rejects, keeping the cause", async () => {
    const cause = new Error("ProvisionedThroughputExceededException");
    ddbMock.on(PutCommand).rejects(cause);
    const err = await writeAuditRow(input()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LedgerWriteError);
    expect((err as LedgerWriteError).cause).toBe(cause);
    expect((err as LedgerWriteError).message).toContain("registry-approval");
  });

  test("a ConditionalCheckFailedException is NOT swallowed (a fresh uuid colliding is an error)", async () => {
    ddbMock.on(PutCommand).rejects(
      Object.assign(new Error("conditional"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    await expect(writeAuditRow(input())).rejects.toBeInstanceOf(
      LedgerWriteError,
    );
  });

  test("throws LedgerWriteError without calling DynamoDB when GOVERNANCE_LEDGER_TABLE is unset", async () => {
    delete process.env.GOVERNANCE_LEDGER_TABLE;
    await expect(writeAuditRow(input())).rejects.toBeInstanceOf(
      LedgerWriteError,
    );
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test.each(["", "   "])(
    "refuses a blank orgId %p (an org-less row is invisible to org users)",
    async (orgId) => {
      await expect(writeAuditRow(input({ orgId }))).rejects.toBeInstanceOf(
        LedgerWriteError,
      );
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    },
  );

  test("refuses a decision outside permit|deny", async () => {
    await expect(
      writeAuditRow(input({ decision: "escalate" as never })),
    ).rejects.toBeInstanceOf(LedgerWriteError);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test.each(["decidedBy", "scope", "targetAgent", "requestingAgent"] as const)(
    "refuses a blank %s",
    async (field) => {
      await expect(
        writeAuditRow(input({ [field]: "" } as Partial<AuditRowInput>)),
      ).rejects.toBeInstanceOf(LedgerWriteError);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    },
  );
});
