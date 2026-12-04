/**
 * approval-policy-resolver — list / put / delete of the organisation's
 * approval policies (CIT-031, decision d13e33a0 D4: admin-only write,
 * architect read).
 *
 * Controls under test: the role gate (before any DynamoDB call), the
 * server-derived organisation (an input orgId must equal it, admins
 * included), server-owned fields that no input can set, optimistic locking,
 * and the audit row, which is written BEFORE the change and fails the
 * mutation closed.
 */
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

jest.mock("../../utils/governance-ledger-writer", () => {
  class LedgerWriteError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "LedgerWriteError";
    }
  }
  return { writeAuditRow: jest.fn(), LedgerWriteError };
});
import {
  LedgerWriteError,
  writeAuditRow,
} from "../../utils/governance-ledger-writer";

import { handler } from "../approval-policy-resolver";

const ddb = mockClient(DynamoDBDocumentClient);
const audit = writeAuditRow as jest.Mock;

const ORG = "org-a";
const TABLE = "citadel-approval-policies-test";

interface EventOpts {
  groups?: string[];
  org?: string | null;
  sub?: string;
}

function ev(
  fieldName: string,
  args: Record<string, unknown>,
  { groups = ["admin"], org = ORG, sub = "user-1" }: EventOpts = {},
) {
  const identity: Record<string, unknown> = {
    sub,
    username: "uname",
    "cognito:groups": groups,
  };
  if (org !== null) identity["custom:organization"] = org;
  return { info: { fieldName }, identity, arguments: args };
}

const body = (over: Record<string, unknown> = {}) => ({
  orgId: ORG,
  selector: { agentId: "*", toolName: "shell", riskClass: "*" },
  action: "require_approval",
  ...over,
});

const storedRow = (over: Record<string, unknown> = {}) => ({
  orgId: ORG,
  policyId: "pol-1",
  version: 3,
  enabled: true,
  priority: 500,
  description: "",
  selector: { agentId: "*", toolName: "shell", riskClass: "*" },
  action: "deny",
  cache: "call",
  approverRole: "architect",
  createdBy: "creator",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedBy: "creator",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const sent = (cmd: unknown) => ddb.commandCalls(cmd as never);

beforeEach(() => {
  ddb.reset();
  audit.mockReset();
  audit.mockResolvedValue("finding-1");
  process.env.APPROVAL_POLICIES_TABLE = TABLE;
});

const notTouched = () => {
  expect(ddb.calls()).toHaveLength(0);
  expect(audit).not.toHaveBeenCalled();
};

describe("dispatch", () => {
  test("rejects an unknown field", async () => {
    await expect(handler(ev("somethingElse", {}) as never)).rejects.toThrow(
      /Unsupported field/,
    );
    notTouched();
  });

  test("fails closed when the table is not configured", async () => {
    delete process.env.APPROVAL_POLICIES_TABLE;
    await expect(
      handler(ev("listApprovalPolicies", { orgId: ORG }) as never),
    ).rejects.toThrow(/APPROVAL_POLICIES_TABLE/);
  });
});

describe("listApprovalPolicies", () => {
  beforeEach(() => {
    ddb.on(QueryCommand).resolves({ Items: [] });
  });

  test.each([["admin"], ["architect"]])("a %s may read", async (group) => {
    await expect(
      handler(
        ev(
          "listApprovalPolicies",
          { orgId: ORG },
          { groups: [group] },
        ) as never,
      ),
    ).resolves.toEqual([]);
  });

  test.each([["developer"], ["project_manager"], []])(
    "groups %p are refused before any read",
    async (...groups) => {
      await expect(
        handler(
          ev("listApprovalPolicies", { orgId: ORG }, { groups }) as never,
        ),
      ).rejects.toThrow(/Forbidden/);
      notTouched();
    },
  );

  test("the custom:role claim does not grant read", async () => {
    const e = ev("listApprovalPolicies", { orgId: ORG }, { groups: [] });
    (e.identity as Record<string, unknown>)["custom:role"] = "admin";
    await expect(handler(e as never)).rejects.toThrow(/Forbidden/);
  });

  test("an input org that differs from the caller's org is refused, admin or not", async () => {
    await expect(
      handler(ev("listApprovalPolicies", { orgId: "org-b" }) as never),
    ).rejects.toThrow(/different organi[sz]ation/);
    notTouched();
  });

  test("a caller with no resolvable org is refused", async () => {
    await expect(
      handler(
        ev("listApprovalPolicies", { orgId: ORG }, { org: null }) as never,
      ),
    ).rejects.toThrow(/organi[sz]ation could not be determined/);
    notTouched();
  });

  test("queries one org by key with a consistent read", async () => {
    await handler(ev("listApprovalPolicies", { orgId: ORG }) as never);
    const [call] = sent(QueryCommand);
    expect(call.args[0].input).toMatchObject({
      TableName: TABLE,
      ConsistentRead: true,
      ExpressionAttributeValues: { ":o": ORG },
    });
    expect(call.args[0].input.KeyConditionExpression).toMatch(/orgId = :o/);
  });

  test("follows pagination", async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({
        Items: [storedRow({ policyId: "a" })],
        LastEvaluatedKey: { orgId: ORG, policyId: "a" },
      })
      .resolvesOnce({ Items: [storedRow({ policyId: "b" })] });
    const out = (await handler(
      ev("listApprovalPolicies", { orgId: ORG }) as never,
    )) as Array<{ policyId: string }>;
    expect(out.map((p) => p.policyId)).toEqual(["a", "b"]);
    expect(sent(QueryCommand)).toHaveLength(2);
  });

  test("orders by priority, then policy id", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        storedRow({ policyId: "b", priority: 10 }),
        storedRow({ policyId: "z", priority: 1 }),
        storedRow({ policyId: "a", priority: 10 }),
      ],
    });
    const out = (await handler(
      ev("listApprovalPolicies", { orgId: ORG }) as never,
    )) as Array<{ policyId: string }>;
    expect(out.map((p) => p.policyId)).toEqual(["z", "a", "b"]);
  });

  test("projects argMatch values as JSON strings and marks a valid row valid", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        storedRow({
          timeoutSeconds: 120,
          selector: {
            agentId: "*",
            toolName: "s3_*",
            riskClass: "high",
            argMatch: [{ path: "a.b", op: "in", value: ["x", 1] }],
          },
        }),
      ],
    });
    const [p] = (await handler(
      ev("listApprovalPolicies", { orgId: ORG }) as never,
    )) as Array<Record<string, unknown>>;
    expect(p).toMatchObject({
      orgId: ORG,
      policyId: "pol-1",
      version: 3,
      valid: true,
      timeoutSeconds: 120,
      selector: {
        toolName: "s3_*",
        riskClass: "high",
        argMatch: [{ path: "a.b", op: "in", value: '["x",1]' }],
      },
    });
  });

  test("returns a row the worker would ignore, flagged invalid", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [storedRow({ action: "allow-all" })],
    });
    const [p] = (await handler(
      ev("listApprovalPolicies", { orgId: ORG }) as never,
    )) as Array<Record<string, unknown>>;
    expect(p).toMatchObject({ policyId: "pol-1", valid: false });
  });

  test("never lists a row of another org even if the table returned one", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [storedRow({ orgId: "org-b", policyId: "x" })],
    });
    await expect(
      handler(ev("listApprovalPolicies", { orgId: ORG }) as never),
    ).resolves.toEqual([]);
  });
});

describe("putApprovalPolicy — authorisation and org", () => {
  test.each([["architect"], ["developer"], ["project_manager"], []])(
    "groups %p cannot write, and nothing is touched",
    async (...groups) => {
      await expect(
        handler(
          ev("putApprovalPolicy", { input: body() }, { groups }) as never,
        ),
      ).rejects.toThrow(/Forbidden: admin required/);
      notTouched();
    },
  );

  test("an input orgId for another org is refused before any write", async () => {
    await expect(
      handler(
        ev("putApprovalPolicy", { input: body({ orgId: "org-b" }) }) as never,
      ),
    ).rejects.toThrow(/different organi[sz]ation/);
    notTouched();
  });

  test("an invalid policy is refused before audit and write", async () => {
    await expect(
      handler(
        ev("putApprovalPolicy", {
          input: body({ action: "allow" }),
        }) as never,
      ),
    ).rejects.toThrow(/ValidationError: action/);
    notTouched();
  });
});

describe("putApprovalPolicy — create", () => {
  beforeEach(() => {
    ddb.on(QueryCommand).resolves({ Count: 0 });
    ddb.on(PutCommand).resolves({});
  });

  test("writes version 1 with server-derived org and actor", async () => {
    const out = (await handler(
      ev("putApprovalPolicy", {
        input: body({ policyId: "pol-new" }),
      }) as never,
    )) as Record<string, unknown>;
    const [put] = sent(PutCommand);
    expect(put.args[0].input).toMatchObject({
      TableName: TABLE,
      ConditionExpression: "attribute_not_exists(policyId)",
      Item: {
        orgId: ORG,
        policyId: "pol-new",
        version: 1,
        createdBy: "user-1",
        updatedBy: "user-1",
        action: "require_approval",
        cache: "call",
        approverRole: "architect",
        enabled: true,
        priority: 500,
        selector: { agentId: "*", toolName: "shell", riskClass: "*" },
      },
    });
    expect(out).toMatchObject({
      orgId: ORG,
      policyId: "pol-new",
      version: 1,
      valid: true,
    });
  });

  test("generates a policy id when none is given", async () => {
    const out = (await handler(
      ev("putApprovalPolicy", { input: body() }) as never,
    )) as { policyId: string };
    expect(out.policyId).toMatch(/^pol-[0-9a-f-]{36}$/);
    expect(sent(PutCommand)[0].args[0].input.Item?.policyId).toBe(out.policyId);
  });

  test("drops server-owned fields a caller adds to the input", async () => {
    await handler(
      ev("putApprovalPolicy", {
        input: body({
          policyId: "p",
          version: 99,
          createdBy: "mallory",
          updatedBy: "mallory",
          createdAt: "1999-01-01",
          updatedAt: "1999-01-01",
        }),
      }) as never,
    );
    const item = sent(PutCommand)[0].args[0].input.Item as Record<
      string,
      unknown
    >;
    expect(item.version).toBe(1);
    expect(item.createdBy).toBe("user-1");
    expect(item.updatedBy).toBe("user-1");
    expect(item.createdAt).not.toBe("1999-01-01");
    expect(item.updatedAt).not.toBe("1999-01-01");
  });

  test("stores argMatch values decoded and omits an empty argMatch", async () => {
    await handler(
      ev("putApprovalPolicy", {
        input: body({
          policyId: "p",
          selector: {
            agentId: "*",
            toolName: "shell",
            riskClass: "*",
            argMatch: [{ path: "env", op: "eq", value: '"prod"' }],
          },
        }),
      }) as never,
    );
    expect(
      (sent(PutCommand)[0].args[0].input.Item as { selector: unknown })
        .selector,
    ).toMatchObject({ argMatch: [{ path: "env", op: "eq", value: "prod" }] });

    ddb.resetHistory();
    await handler(
      ev("putApprovalPolicy", { input: body({ policyId: "q" }) }) as never,
    );
    const sel = (
      sent(PutCommand)[0].args[0].input.Item as {
        selector: Record<string, unknown>;
      }
    ).selector;
    expect(sel).not.toHaveProperty("argMatch");
  });

  test("omits timeoutSeconds when unset (no undefined attribute)", async () => {
    await handler(
      ev("putApprovalPolicy", { input: body({ policyId: "p" }) }) as never,
    );
    expect(sent(PutCommand)[0].args[0].input.Item).not.toHaveProperty(
      "timeoutSeconds",
    );
  });

  test("writes the audit row BEFORE the change", async () => {
    const order: string[] = [];
    audit.mockImplementation(async () => {
      order.push("audit");
      return "f";
    });
    ddb.on(PutCommand).callsFake(async () => {
      order.push("put");
      return {};
    });
    await handler(
      ev("putApprovalPolicy", { input: body({ policyId: "p" }) }) as never,
    );
    expect(order).toEqual(["audit", "put"]);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "approval-policy-put",
        decision: "permit",
        orgId: ORG,
        decidedBy: "user-1",
        targetAgent: "p",
        details: expect.objectContaining({
          policyId: "p",
          change: "created",
          action: "require_approval",
          toolName: "shell",
        }),
      }),
    );
  });

  test("audit details carry no argMatch values", async () => {
    await handler(
      ev("putApprovalPolicy", {
        input: body({
          policyId: "p",
          selector: {
            toolName: "shell",
            argMatch: [{ path: "k", op: "eq", value: '"s3cr3t-literal"' }],
          },
        }),
      }) as never,
    );
    expect(JSON.stringify(audit.mock.calls[0][0])).not.toContain(
      "s3cr3t-literal",
    );
  });

  test("a failed audit write fails the mutation and writes nothing", async () => {
    audit.mockRejectedValue(new LedgerWriteError("ledger down"));
    await expect(
      handler(
        ev("putApprovalPolicy", { input: body({ policyId: "p" }) }) as never,
      ),
    ).rejects.toThrow(/ledger down/);
    expect(sent(PutCommand)).toHaveLength(0);
  });

  test("an existing policy id is a conflict, audited as not applied", async () => {
    ddb.on(PutCommand).rejects(
      Object.assign(new Error("exists"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    await expect(
      handler(
        ev("putApprovalPolicy", { input: body({ policyId: "p" }) }) as never,
      ),
    ).rejects.toThrow(/ConflictError/);
    expect(audit).toHaveBeenCalledTimes(2);
    expect(audit.mock.calls[1][0]).toMatchObject({
      decision: "deny",
      scope: "approval-policy-put",
    });
  });

  test("an error that is not a conflict is rethrown", async () => {
    ddb.on(PutCommand).rejects(new Error("throttled"));
    await expect(
      handler(
        ev("putApprovalPolicy", { input: body({ policyId: "p" }) }) as never,
      ),
    ).rejects.toThrow(/throttled/);
  });

  test("refuses a create once the org holds the API cap", async () => {
    ddb.on(QueryCommand).resolves({ Count: 500 });
    await expect(
      handler(
        ev("putApprovalPolicy", { input: body({ policyId: "p" }) }) as never,
      ),
    ).rejects.toThrow(/at most 500/);
    expect(sent(PutCommand)).toHaveLength(0);
    expect(audit).not.toHaveBeenCalled();
  });

  test("the cap count is a strongly consistent, count-only query", async () => {
    await handler(
      ev("putApprovalPolicy", { input: body({ policyId: "p" }) }) as never,
    );
    expect(sent(QueryCommand)[0].args[0].input).toMatchObject({
      Select: "COUNT",
      ConsistentRead: true,
    });
  });
});

describe("putApprovalPolicy — update", () => {
  beforeEach(() => {
    ddb.on(GetCommand).resolves({ Item: storedRow() });
    ddb.on(PutCommand).resolves({});
  });

  const upd = (over: Record<string, unknown> = {}) =>
    ev("putApprovalPolicy", {
      input: body({ policyId: "pol-1", expectedVersion: 3, ...over }),
    });

  test("reads the row with a consistent read keyed by org and policy", async () => {
    await handler(upd() as never);
    expect(sent(GetCommand)[0].args[0].input).toMatchObject({
      TableName: TABLE,
      Key: { orgId: ORG, policyId: "pol-1" },
      ConsistentRead: true,
    });
  });

  test("bumps the version, preserves creation fields, and conditions on the old version", async () => {
    const out = (await handler(
      upd({ action: "auto_approve" }) as never,
    )) as Record<string, unknown>;
    const input = sent(PutCommand)[0].args[0].input;
    expect(input.ConditionExpression).toMatch(/version = :ev/);
    expect(input.ExpressionAttributeValues).toMatchObject({ ":ev": 3 });
    expect(input.Item).toMatchObject({
      version: 4,
      createdBy: "creator",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedBy: "user-1",
      action: "auto_approve",
    });
    expect(out).toMatchObject({ version: 4, action: "auto_approve" });
    expect(audit.mock.calls[0][0]).toMatchObject({
      scope: "approval-policy-put",
      details: expect.objectContaining({
        change: "updated",
        versionBefore: 3,
        versionAfter: 4,
      }),
    });
  });

  test("an update with no policy id is a validation error", async () => {
    await expect(
      handler(
        ev("putApprovalPolicy", {
          input: body({ expectedVersion: 3 }),
        }) as never,
      ),
    ).rejects.toThrow(/ValidationError: policyId/);
    notTouched();
  });

  test("a missing row is not found, with no audit and no write", async () => {
    ddb.on(GetCommand).resolves({});
    await expect(handler(upd() as never)).rejects.toThrow(/NotFoundError/);
    expect(audit).not.toHaveBeenCalled();
    expect(sent(PutCommand)).toHaveLength(0);
  });

  test("a stale expectedVersion is a conflict, with no audit and no write", async () => {
    await expect(handler(upd({ expectedVersion: 2 }) as never)).rejects.toThrow(
      /ConflictError.*version 3/,
    );
    expect(audit).not.toHaveBeenCalled();
    expect(sent(PutCommand)).toHaveLength(0);
  });

  test("losing the race at write time is a conflict, audited as not applied", async () => {
    ddb.on(PutCommand).rejects(
      Object.assign(new Error("stale"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    await expect(handler(upd() as never)).rejects.toThrow(/ConflictError/);
    expect(audit.mock.calls.map((c) => c[0].decision)).toEqual([
      "permit",
      "deny",
    ]);
  });

  test("a row stored without a version is conditioned on the attribute being absent", async () => {
    const { version: _v, ...noVersion } = storedRow();
    void _v;
    ddb.on(GetCommand).resolves({ Item: noVersion });
    await handler(upd({ expectedVersion: 1 }) as never);
    const input = sent(PutCommand)[0].args[0].input;
    expect(input.ConditionExpression).toMatch(
      /attribute_not_exists\(version\)/,
    );
    expect(input.Item).toMatchObject({ version: 2 });
  });

  test.each([0, -1, 1.5, "3"])("rejects expectedVersion %p", async (v) => {
    await expect(handler(upd({ expectedVersion: v }) as never)).rejects.toThrow(
      /ValidationError: expectedVersion/,
    );
    notTouched();
  });

  test("a disable is an update and is audited with enabled=false", async () => {
    await handler(upd({ enabled: false }) as never);
    expect(sent(PutCommand)[0].args[0].input.Item).toMatchObject({
      enabled: false,
    });
    expect(audit.mock.calls[0][0].details).toMatchObject({ enabled: false });
  });
});

describe("deleteApprovalPolicy", () => {
  beforeEach(() => {
    ddb.on(GetCommand).resolves({ Item: storedRow() });
    ddb.on(DeleteCommand).resolves({});
  });

  const del = (over: Record<string, unknown> = {}, opts?: EventOpts) =>
    ev(
      "deleteApprovalPolicy",
      { orgId: ORG, policyId: "pol-1", ...over },
      opts,
    );

  test.each([["architect"], ["developer"], []])(
    "groups %p cannot delete",
    async (...groups) => {
      await expect(handler(del({}, { groups }) as never)).rejects.toThrow(
        /Forbidden: admin required/,
      );
      notTouched();
    },
  );

  test("another org's id is refused", async () => {
    await expect(handler(del({ orgId: "org-b" }) as never)).rejects.toThrow(
      /different organi[sz]ation/,
    );
    notTouched();
  });

  test("an invalid policy id is refused", async () => {
    await expect(handler(del({ policyId: "a/b" }) as never)).rejects.toThrow(
      /ValidationError: policyId/,
    );
    notTouched();
  });

  test("audits first, then deletes by the caller's org and the id", async () => {
    const order: string[] = [];
    audit.mockImplementation(async () => {
      order.push("audit");
      return "f";
    });
    ddb.on(DeleteCommand).callsFake(async () => {
      order.push("delete");
      return {};
    });
    const out = await handler(del() as never);
    expect(order).toEqual(["audit", "delete"]);
    expect(sent(DeleteCommand)[0].args[0].input).toMatchObject({
      TableName: TABLE,
      Key: { orgId: ORG, policyId: "pol-1" },
      ConditionExpression: "attribute_exists(policyId)",
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "approval-policy-delete",
        decision: "permit",
        orgId: ORG,
        decidedBy: "user-1",
        details: expect.objectContaining({
          change: "deleted",
          versionBefore: 3,
          action: "deny",
        }),
      }),
    );
    expect(out).toEqual({ orgId: ORG, policyId: "pol-1", deleted: true });
  });

  test("a failed audit write fails the delete and removes nothing", async () => {
    audit.mockRejectedValue(new LedgerWriteError("ledger down"));
    await expect(handler(del() as never)).rejects.toThrow(/ledger down/);
    expect(sent(DeleteCommand)).toHaveLength(0);
  });

  test("a missing row reports deleted=false with no audit and no delete (idempotent)", async () => {
    ddb.on(GetCommand).resolves({});
    await expect(handler(del() as never)).resolves.toEqual({
      orgId: ORG,
      policyId: "pol-1",
      deleted: false,
    });
    expect(audit).not.toHaveBeenCalled();
    expect(sent(DeleteCommand)).toHaveLength(0);
  });

  test("a row removed between the read and the delete reports deleted=false", async () => {
    ddb.on(DeleteCommand).rejects(
      Object.assign(new Error("gone"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    await expect(handler(del() as never)).resolves.toMatchObject({
      deleted: false,
    });
  });

  test("an error that is not a conflict is rethrown", async () => {
    ddb.on(DeleteCommand).rejects(new Error("throttled"));
    await expect(handler(del() as never)).rejects.toThrow(/throttled/);
  });
});
