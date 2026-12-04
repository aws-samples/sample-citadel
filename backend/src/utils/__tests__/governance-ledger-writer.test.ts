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
  recordDeleteAudit,
  retentionDaysForScope,
  writeAuditRow,
  type AuditRowInput,
  type DeleteAuditInput,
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

const DAY = 86400;

function ttlDays(item: Record<string, unknown>): number {
  return ((item.ttl as number) - (item.timestamp as number)) / DAY;
}

describe("writeAuditRow retention", () => {
  test.each([
    "registry-approval",
    "app-publish-approval",
    "workflow-publish-approval",
    "workflow-unpublish",
    "intake-privileged-mutation",
    "org-enforcement-mode",
  ] as const)(
    "keeps %s rows for the shared 365 days (CIT-569)",
    async (scope) => {
      ddbMock.on(PutCommand).resolves({});
      await writeAuditRow(input({ scope }));
      expect(ttlDays(putItem())).toBeCloseTo(365, 5);
      expect(retentionDaysForScope(scope)).toBe(365);
    },
  );

  test.each([
    "app-delete",
    "agent-delete",
    "approval-policy-put",
    "approval-policy-delete",
  ] as const)("keeps %s rows for 365 days", async (scope) => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input({ scope, requestingAgent: scope }));
    const item = putItem();
    expect(item.scope_evaluated).toBe(scope);
    expect(item.workflowId).toBe(`AUDIT#${scope}#agent-record-1`);
    expect(ttlDays(item)).toBeCloseTo(365, 5);
    expect(retentionDaysForScope(scope)).toBe(365);
  });
});

describe("writeAuditRow details", () => {
  test("omits the details attribute when the caller passes none (existing callers unchanged)", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(input());
    expect(putItem()).not.toHaveProperty("details");
  });

  test("stores details as a JSON string", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(
      input({
        scope: "app-delete",
        details: { actor: { sub: "u1", role: "admin" }, keyIds: ["k1", "k2"] },
      }),
    );
    const details = putItem().details;
    expect(typeof details).toBe("string");
    expect(JSON.parse(details as string)).toEqual({
      actor: { sub: "u1", role: "admin" },
      keyIds: ["k1", "k2"],
    });
  });

  test("redacts secret-looking keys at any depth and inside arrays", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(
      input({
        scope: "app-delete",
        details: {
          keyHash: "abc",
          nested: { apiKey: "k", password: "p", secretValue: "s", ok: "fine" },
          list: [{ token: "t", id: "i1" }],
          authorization: "Bearer x",
        },
      }),
    );
    const parsed = JSON.parse(putItem().details as string);
    expect(parsed.keyHash).toBe("[REDACTED]");
    expect(parsed.nested).toEqual({
      apiKey: "[REDACTED]",
      password: "[REDACTED]",
      secretValue: "[REDACTED]",
      ok: "fine",
    });
    expect(parsed.list).toEqual([{ token: "[REDACTED]", id: "i1" }]);
    expect(parsed.authorization).toBe("[REDACTED]");
  });

  test("redacts a SHA-256 hex digest and a bearer string even under an innocent key", async () => {
    ddbMock.on(PutCommand).resolves({});
    const digest = "a".repeat(64);
    await writeAuditRow(
      input({
        scope: "app-delete",
        details: { keyIds: [digest], note: "Bearer abc.def", id: "key-1" },
      }),
    );
    const raw = putItem().details as string;
    expect(raw).not.toContain(digest);
    expect(raw).not.toContain("abc.def");
    expect(JSON.parse(raw)).toEqual({
      keyIds: ["[REDACTED]"],
      note: "[REDACTED]",
      id: "key-1",
    });
  });

  test("does not redact ordinary ids and counts", async () => {
    ddbMock.on(PutCommand).resolves({});
    await writeAuditRow(
      input({
        scope: "agent-delete",
        details: { recordId: "5vQK7yuKGHiv", keyRowsDeleted: 2, flag: true },
      }),
    );
    expect(JSON.parse(putItem().details as string)).toEqual({
      recordId: "5vQK7yuKGHiv",
      keyRowsDeleted: 2,
      flag: true,
    });
  });

  test("caps long arrays and records how many entries were omitted", async () => {
    ddbMock.on(PutCommand).resolves({});
    const ids = Array.from({ length: 120 }, (_, i) => `id-${i}`);
    await writeAuditRow(input({ scope: "app-delete", details: { ids } }));
    const parsed = JSON.parse(putItem().details as string);
    expect(parsed.ids).toHaveLength(50);
    expect(parsed.idsOmitted).toBe(70);
  });

  test("refuses details that stay over the size cap after trimming, without writing", async () => {
    const big: Record<string, string> = {};
    for (let i = 0; i < 400; i++) big[`k${i}`] = "x".repeat(40);
    await expect(
      writeAuditRow(input({ scope: "app-delete", details: big })),
    ).rejects.toBeInstanceOf(LedgerWriteError);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("refuses details that are not a plain object", async () => {
    await expect(
      writeAuditRow(
        input({ scope: "app-delete", details: ["x"] as unknown as never }),
      ),
    ).rejects.toBeInstanceOf(LedgerWriteError);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });
});

function deleteInput(
  overrides: Partial<DeleteAuditInput> = {},
): DeleteAuditInput {
  return {
    kind: "app",
    recordId: "app-1",
    orgId: "org-1",
    actor: { sub: "user-sub-1", role: "owner" },
    ids: { boundAgentIds: ["a1", "a2"], keyIds: ["k1"] },
    cascade: { workflowsUnbound: 3, keyRowsDeleted: 1 },
    ...overrides,
  };
}

describe("recordDeleteAudit", () => {
  test("writes an app-delete permit row decided by the actor sub", async () => {
    ddbMock.on(PutCommand).resolves({});
    const id = await recordDeleteAudit(deleteInput());
    const item = putItem();
    expect(id).toBe(item.findingId);
    expect(item.scope_evaluated).toBe("app-delete");
    expect(item.decision).toBe("permit");
    expect(item.requesting_agent).toBe("app-delete");
    expect(item.target_agent).toBe("app-1");
    expect(item.decided_by).toBe("user-sub-1");
    expect(item.orgId).toBe("org-1");
    expect(item.reason).toContain("app-1");
    expect(ttlDays(item)).toBeCloseTo(365, 5);
  });

  test("maps kind agent to the agent-delete scope", async () => {
    ddbMock.on(PutCommand).resolves({});
    await recordDeleteAudit(deleteInput({ kind: "agent", recordId: "ag-1" }));
    const item = putItem();
    expect(item.scope_evaluated).toBe("agent-delete");
    expect(item.workflowId).toBe("AUDIT#agent-delete#ag-1");
  });

  test("details hold actor, record id, ids and cascade counts", async () => {
    ddbMock.on(PutCommand).resolves({});
    await recordDeleteAudit(deleteInput());
    expect(JSON.parse(putItem().details as string)).toEqual({
      kind: "app",
      recordId: "app-1",
      actor: { sub: "user-sub-1", role: "owner" },
      ids: { boundAgentIds: ["a1", "a2"], keyIds: ["k1"] },
      cascade: { workflowsUnbound: 3, keyRowsDeleted: 1 },
    });
  });

  test("never stores a key hash passed through ids", async () => {
    ddbMock.on(PutCommand).resolves({});
    const digest = "b".repeat(64);
    await recordDeleteAudit(
      deleteInput({ ids: { keyIds: [digest], keyHashes: [digest] } }),
    );
    expect(putItem().details as string).not.toContain(digest);
  });

  test("appends the caller reason text", async () => {
    ddbMock.on(PutCommand).resolves({});
    await recordDeleteAudit(deleteInput({ reason: "prior status DRAFT" }));
    expect(putItem().reason).toContain("prior status DRAFT");
  });

  test("throws LedgerWriteError when the ledger write fails (fail closed)", async () => {
    ddbMock.on(PutCommand).rejects(new Error("throttled"));
    await expect(recordDeleteAudit(deleteInput())).rejects.toBeInstanceOf(
      LedgerWriteError,
    );
  });

  test("throws LedgerWriteError when the ledger table is not configured", async () => {
    delete process.env.GOVERNANCE_LEDGER_TABLE;
    await expect(recordDeleteAudit(deleteInput())).rejects.toBeInstanceOf(
      LedgerWriteError,
    );
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test.each([
    ["blank actor sub", { actor: { sub: " ", role: "owner" } }],
    ["blank actor role", { actor: { sub: "u", role: "" } }],
    ["blank recordId", { recordId: "" }],
    ["blank orgId", { orgId: "" }],
    ["unknown kind", { kind: "tool" as never }],
    ["non-integer cascade count", { cascade: { n: 1.5 } }],
    ["negative cascade count", { cascade: { n: -1 } }],
    ["string cascade count", { cascade: { n: "3" as never } }],
    ["non-string id entry", { ids: { x: [1 as never] } }],
  ] as Array<[string, Partial<DeleteAuditInput>]>)(
    "refuses %s without writing",
    async (_label, overrides) => {
      await expect(
        recordDeleteAudit(deleteInput(overrides)),
      ).rejects.toBeInstanceOf(LedgerWriteError);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    },
  );
});
