/**
 * Unit tests for execution-resolver Lambda
 * Uses aws-sdk-client-mock for DynamoDB, EventBridge, Cognito
 */
// The role gate has its own suites (utils/__tests__/write-gate.test.ts and
// execution-resolver-role-gate.test.ts). With no ROLE_GATE_PARAMETER the gate
// fails closed to strict, so this suite stubs it and tests only resolver
// behaviour.
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const cwMock = mockClient(CloudWatchClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

// assertRowOrg stages the platform-admin write confinement by the role-gate
// mode (CIT-657 PR 4); the mode is stubbed so each test names it.
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

import { handler, __resetColdStartForTest } from "../execution-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  sub = "user-123",
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub,
      ...(callerOrg ? { "custom:organization": callerOrg } : {}),
      claims: {
        sub,
        ...(callerOrg ? { "custom:organization": callerOrg } : {}),
      },
    },
  } as unknown as HandlerEvent;
}

// aws-lambda's Handler type declares legacy required context and callback
// parameters, but the implementation is a one-parameter async (event)
// function that never uses them — invoke through the real signature
// (single cast here) so calls don't pass superfluous arguments.
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

/** Invokes the handler and casts the result. */
async function invoke<T = Record<string, unknown>>(
  event: HandlerEvent,
): Promise<T> {
  return (await invokeHandler(event)) as T;
}

/**
 * decision 00d40a31 (option A): the caller's organisation is read from the
 * server-minted `custom:organization` JWT claim ONLY — extractOrgFromEvent
 * no longer falls back to the Cognito user attribute. `makeEvent` stamps
 * `callerOrg` onto the identity (the real ID-token shape). The AdminGetUser
 * stub is kept so any residual attribute read would be observable.
 */
let callerOrg: string | undefined;

function mockCognitoOrg(orgId: string) {
  callerOrg = orgId;
  cognitoMock.on(AdminGetUserCommand).resolves({
    UserAttributes: [
      { Name: "sub", Value: "user-123" },
      { Name: "custom:organization", Value: orgId },
    ],
  });
}

/**
 * Caller with NO resolvable org: no claim on the identity. Cognito is
 * stubbed to RESOLVE an org so that a regression reintroducing the
 * attribute fallback would grant access and break the fail-closed tests.
 */
function mockCallerOrgUnresolvable() {
  callerOrg = undefined;
  cognitoMock.on(AdminGetUserCommand).resolves({
    UserAttributes: [
      { Name: "sub", Value: "user-123" },
      {
        Name: "custom:organization",
        Value: "org-from-attribute-must-not-be-used",
      },
    ],
  });
}

describe("execution-resolver", () => {
  beforeAll(() => {
    process.env.EXECUTIONS_TABLE = "citadel-executions-test";
    process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
    process.env.EVENT_BUS_NAME = "citadel-agents-test";
    process.env.USER_POOL_ID = "us-east-1_test";
  });

  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    cwMock.reset();
    cognitoMock.reset();
    callerOrg = undefined;
    mockRoleGateMode.mockResolvedValue("shadow");
    mockCognitoOrg("org-1");
    ebMock.on(PutEventsCommand).resolves({});
    cwMock.on(PutMetricDataCommand).resolves({});
    __resetColdStartForTest();
  });

  afterAll(() => {
    delete process.env.EXECUTIONS_TABLE;
    delete process.env.WORKFLOWS_TABLE;
    delete process.env.EVENT_BUS_NAME;
    delete process.env.USER_POOL_ID;
  });

  // ─── getExecution ──────────────────────────────────────────────

  describe("getExecution", () => {
    test("returns item and verifies org access", async () => {
      const execution = {
        executionId: "exec-1",
        workflowId: "wf-1",
        orgId: "org-1",
        status: "pending",
        nodeResults: {},
        startedAt: "2024-01-01T00:00:00Z",
        triggeredBy: "user-123",
      };
      ddbMock.on(GetCommand).resolves({ Item: { ...execution } });

      const result = await invoke<Record<string, unknown>>(
        makeEvent("getExecution", { executionId: "exec-1" }),
      );

      // Additive: usageTotals is added (null here — no usage on this
      // execution) but every pre-existing field is unchanged.
      expect(result).toEqual({ ...execution, usageTotals: null });
    });

    test("throws Access denied on org mismatch", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          executionId: "exec-1",
          workflowId: "wf-1",
          orgId: "org-other",
          status: "pending",
        },
      });

      await expect(
        invoke(makeEvent("getExecution", { executionId: "exec-1" })),
      ).rejects.toThrow("Access denied");
    });

    // Admin cross-org read bypass (finding b7ef1a41), via the shared
    // assertRowOrg gate now used here (mirrors listExecutions/getWorkflow).
    test("admin caller may read an execution belonging to a different org", async () => {
      const execution = {
        executionId: "exec-admin",
        workflowId: "wf-1",
        orgId: "org-other",
        status: "pending",
        nodeResults: {},
        startedAt: "2024-01-01T00:00:00Z",
        triggeredBy: "user-123",
      };
      ddbMock.on(GetCommand).resolves({ Item: { ...execution } });

      const adminEvent = {
        info: { fieldName: "getExecution" },
        arguments: { executionId: "exec-admin" },
        identity: {
          sub: "admin-1",
          claims: { sub: "admin-1", "cognito:groups": ["admin"] },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result).toEqual({ ...execution, usageTotals: null });
    });

    test("non-admin same-org caller may read the execution", async () => {
      const execution = {
        executionId: "exec-same-org",
        workflowId: "wf-1",
        orgId: "org-1",
        status: "pending",
        nodeResults: {},
        startedAt: "2024-01-01T00:00:00Z",
        triggeredBy: "user-123",
      };
      ddbMock.on(GetCommand).resolves({ Item: { ...execution } });

      const result = await invoke(
        makeEvent("getExecution", { executionId: "exec-same-org" }),
      );
      expect(result).toEqual({ ...execution, usageTotals: null });
    });

    test("org-less (unresolvable) non-admin caller is denied even for a row with no orgId", async () => {
      mockCallerOrgUnresolvable();
      ddbMock.on(GetCommand).resolves({
        Item: {
          executionId: "exec-orgless",
          workflowId: "wf-1",
          status: "pending",
        },
      });

      await expect(
        invoke(makeEvent("getExecution", { executionId: "exec-orgless" })),
      ).rejects.toThrow("Access denied");
    });

    test("claim-first path: reads custom:organization from identity and skips Cognito", async () => {
      const execution = {
        executionId: "exec-claim",
        workflowId: "wf-claim",
        orgId: "org-claim",
        status: "pending",
        nodeResults: {},
        startedAt: "2024-01-01T00:00:00Z",
        triggeredBy: "user-123",
      };
      ddbMock.on(GetCommand).resolves({ Item: { ...execution } });

      const claimEvent = {
        info: { fieldName: "getExecution" },
        arguments: { executionId: "exec-claim" },
        identity: { sub: "user-123", "custom:organization": "org-claim" },
      } as unknown as HandlerEvent;

      const result = await invoke(claimEvent);

      expect(result).toEqual({ ...execution, usageTotals: null });
      expect(cognitoMock.commandCalls(AdminGetUserCommand).length).toBe(0);
    });

    test("returns additive usageTotals folded from per-node usageTotals", async () => {
      const execution = {
        executionId: "exec-usage",
        workflowId: "wf-1",
        orgId: "org-1",
        status: "completed",
        nodeResults: {
          n0: {
            nodeId: "n0",
            status: "completed",
            usageTotals: {
              inputTokens: 10,
              outputTokens: 5,
              totalTokens: 15,
              callCount: 1,
            },
          },
          n1: {
            nodeId: "n1",
            status: "completed",
            usageTotals: {
              inputTokens: 3,
              outputTokens: 7,
              totalTokens: 10,
              callCount: 2,
            },
          },
        },
        startedAt: "2024-01-01T00:00:00Z",
        triggeredBy: "user-123",
      };
      ddbMock.on(GetCommand).resolves({ Item: execution });

      const result = await invoke<Record<string, unknown>>(
        makeEvent("getExecution", { executionId: "exec-usage" }),
      );

      expect(result.usageTotals).toEqual({
        inputTokens: 13,
        outputTokens: 12,
        totalTokens: 25,
        callCount: 3,
      });
      // Additive: existing fields and access checks are untouched.
      expect(result.executionId).toBe("exec-usage");
    });

    test("falls back to node usage/output.usage when usageTotals absent", async () => {
      const execution = {
        executionId: "exec-usage-fallback",
        workflowId: "wf-1",
        orgId: "org-1",
        status: "completed",
        nodeResults: {
          n0: {
            nodeId: "n0",
            status: "completed",
            usage: [{ inputTokens: 4, outputTokens: 6 }],
          },
          n1: {
            nodeId: "n1",
            status: "completed",
            output: {
              response: "ok",
              usage: [{ inputTokens: 1, outputTokens: 1 }],
            },
          },
        },
        startedAt: "2024-01-01T00:00:00Z",
        triggeredBy: "user-123",
      };
      ddbMock.on(GetCommand).resolves({ Item: execution });

      const result = await invoke<Record<string, unknown>>(
        makeEvent("getExecution", { executionId: "exec-usage-fallback" }),
      );

      expect(result.usageTotals).toEqual({
        inputTokens: 5,
        outputTokens: 7,
        totalTokens: 12,
        callCount: 2,
      });
    });

    test("returns null usageTotals when no node carries usage (legacy run)", async () => {
      const execution = {
        executionId: "exec-legacy",
        workflowId: "wf-1",
        orgId: "org-1",
        status: "completed",
        nodeResults: {
          n0: {
            nodeId: "n0",
            status: "completed",
            output: JSON.stringify({ response: "ok" }),
          },
        },
        startedAt: "2024-01-01T00:00:00Z",
        triggeredBy: "user-123",
      };
      ddbMock.on(GetCommand).resolves({ Item: execution });

      const result = await invoke<Record<string, unknown>>(
        makeEvent("getExecution", { executionId: "exec-legacy" }),
      );

      expect(result.usageTotals).toBeNull();
    });

    test("org access check still enforced when usage is present", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          executionId: "exec-usage-denied",
          workflowId: "wf-1",
          orgId: "org-other",
          status: "completed",
          nodeResults: {
            n0: {
              nodeId: "n0",
              status: "completed",
              usageTotals: {
                inputTokens: 1,
                outputTokens: 1,
                totalTokens: 2,
                callCount: 1,
              },
            },
          },
        },
      });

      await expect(
        invoke(makeEvent("getExecution", { executionId: "exec-usage-denied" })),
      ).rejects.toThrow("Access denied");
    });
  });

  // ─── listExecutions ────────────────────────────────────────────

  describe("listExecutions", () => {
    test("queries WorkflowIndex GSI by workflowId", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { workflowId: "wf-1", orgId: "org-1", status: "PUBLISHED" },
      });
      const items = [
        {
          executionId: "exec-1",
          workflowId: "wf-1",
          status: "completed",
          startedAt: "2024-01-01T00:00:00Z",
        },
        {
          executionId: "exec-2",
          workflowId: "wf-1",
          status: "pending",
          startedAt: "2024-01-02T00:00:00Z",
        },
      ];
      ddbMock.on(QueryCommand).resolves({ Items: items });

      const result = await invoke(
        makeEvent("listExecutions", { workflowId: "wf-1" }),
      );

      expect(result).toEqual({ items, nextToken: undefined });

      const queryCall = ddbMock.commandCalls(QueryCommand)[0];
      expect(queryCall.args[0].input.IndexName).toBe("WorkflowIndex");
      expect(queryCall.args[0].input.KeyConditionExpression).toContain(
        "workflowId",
      );
    });

    // Org filter (finding 2c262386, execution-resolver): listExecutions had
    // NO org check at all — any client-supplied workflowId returned that
    // workflow's executions (incl. input/output) regardless of tenant.
    // EXECUTIONS_TABLE carries no orgId GSI (only WorkflowIndex on
    // workflowId+startedAt exists — confirmed against backend-stack.ts), so
    // there is no direct org-filtered index to query. The least-bad correct
    // option: load the parent WORKFLOWS_TABLE row (already the org source
    // of truth for this workflowId, same lookup startExecution performs)
    // and reconcile it against the caller's derived org BEFORE running the
    // WorkflowIndex query — refuse rather than return filtered/foreign data,
    // matching get/start/cancel/resume's existing "Access denied" semantics
    // exactly rather than inventing a new silent-empty-list behavior.
    test("throws Access denied and issues zero QueryCommands when the workflow belongs to a different org", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-victim",
          orgId: "org-other",
          status: "PUBLISHED",
        },
      });

      await expect(
        invoke(makeEvent("listExecutions", { workflowId: "wf-victim" })),
      ).rejects.toThrow("Access denied");

      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    test("returns executions when the workflow belongs to the caller's org", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { workflowId: "wf-1", orgId: "org-1", status: "PUBLISHED" },
      });
      const items = [
        {
          executionId: "exec-1",
          workflowId: "wf-1",
          orgId: "org-1",
          status: "completed",
          startedAt: "2024-01-01T00:00:00Z",
        },
      ];
      ddbMock.on(QueryCommand).resolves({ Items: items });

      const result = await invoke(
        makeEvent("listExecutions", { workflowId: "wf-1" }),
      );

      expect(result).toEqual({ items, nextToken: undefined });
    });

    test("fails closed (throws) when the workflow does not exist", async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });

      await expect(
        invoke(makeEvent("listExecutions", { workflowId: "wf-missing" })),
      ).rejects.toThrow(/not found/i);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    test("fails closed when the caller org is unresolvable, even though the workflow exists and matches by coincidence", async () => {
      mockCallerOrgUnresolvable();
      ddbMock.on(GetCommand).resolves({
        Item: { workflowId: "wf-1", orgId: "org-1", status: "PUBLISHED" },
      });

      await expect(
        invoke(makeEvent("listExecutions", { workflowId: "wf-1" })),
      ).rejects.toThrow("Access denied");
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    // Admin cross-org read bypass (finding 4d69104a): an admin caller may
    // list executions for a workflow belonging to a different org.
    test("an admin caller may list executions for a workflow belonging to a different org", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-other",
          orgId: "org-other",
          status: "PUBLISHED",
        },
      });
      const items = [
        {
          executionId: "exec-other",
          workflowId: "wf-other",
          orgId: "org-other",
          status: "completed",
          startedAt: "2024-01-01T00:00:00Z",
        },
      ];
      ddbMock.on(QueryCommand).resolves({ Items: items });

      const adminEvent = {
        info: { fieldName: "listExecutions" },
        arguments: { workflowId: "wf-other" },
        identity: {
          sub: "admin-1",
          claims: { sub: "admin-1", "cognito:groups": ["admin"] },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result).toEqual({ items, nextToken: undefined });
    });

    // The comparison stays strict/case-sensitive (finding 4d69104a says the
    // data was fixed — do not loosen). A non-admin caller with a
    // differently-cased org claim is still denied.
    test("non-admin cross-org read is still denied (strict, case-sensitive compare)", async () => {
      mockCognitoOrg("ORG-1");
      ddbMock.on(GetCommand).resolves({
        Item: { workflowId: "wf-1", orgId: "org-1", status: "PUBLISHED" },
      });

      await expect(
        invoke(makeEvent("listExecutions", { workflowId: "wf-1" })),
      ).rejects.toThrow("Access denied");
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });
  });

  // ─── listExecutions pagination (CIT-704) ───────────────────────

  describe("listExecutions pagination", () => {
    const makeRows = (workflowId: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        executionId: `${workflowId}-exec-${String(i).padStart(3, "0")}`,
        workflowId,
        orgId: "org-1",
        status: "completed",
        // newest first, as ScanIndexForward:false returns them
        startedAt: `2024-01-01T00:${String(59 - i).padStart(2, "0")}:00Z`,
      }));

    /** WorkflowIndex stand-in that honours Limit and ExclusiveStartKey. */
    function mockWorkflowIndex(rowsByWorkflow: Record<string, unknown[]>) {
      ddbMock.on(QueryCommand).callsFake((input) => {
        const wf = input.ExpressionAttributeValues[":workflowId"] as string;
        const rows = rowsByWorkflow[wf] ?? [];
        const start = input.ExclusiveStartKey
          ? rows.findIndex(
              (r) =>
                (r as { executionId: string }).executionId ===
                input.ExclusiveStartKey.executionId,
            ) + 1
          : 0;
        const take = input.Limit ?? rows.length;
        const page = rows.slice(start, start + take);
        const more = start + take < rows.length;
        const last = page[page.length - 1] as
          | { executionId: string; workflowId: string; startedAt: string }
          | undefined;
        return {
          Items: page,
          ...(more && last
            ? {
                LastEvaluatedKey: {
                  executionId: last.executionId,
                  workflowId: last.workflowId,
                  startedAt: last.startedAt,
                },
              }
            : {}),
        };
      });
    }

    function mockWorkflowRow(workflowId: string, orgId = "org-1") {
      ddbMock.on(GetCommand).callsFake((input) => ({
        Item:
          input.Key.workflowId === workflowId
            ? { workflowId, orgId, status: "PUBLISHED" }
            : undefined,
      }));
    }

    test("pages through more executions than one page holds with no duplicate or missing item", async () => {
      const rows = makeRows("wf-1", 25);
      mockWorkflowRow("wf-1");
      mockWorkflowIndex({ "wf-1": rows });

      const seen: string[] = [];
      let token: string | undefined;
      let pages = 0;
      do {
        const res = await invoke<{
          items: { executionId: string }[];
          nextToken?: string;
        }>(
          makeEvent("listExecutions", {
            workflowId: "wf-1",
            limit: 10,
            ...(token ? { nextToken: token } : {}),
          }),
        );
        seen.push(...res.items.map((i) => i.executionId));
        token = res.nextToken;
        pages += 1;
      } while (token && pages < 10);

      expect(pages).toBe(3);
      expect(seen).toEqual(rows.map((r) => r.executionId));
      expect(new Set(seen).size).toBe(25);
    });

    test("passes limit to the query and caps it at 100", async () => {
      mockWorkflowRow("wf-1");
      mockWorkflowIndex({ "wf-1": makeRows("wf-1", 3) });

      await invoke(
        makeEvent("listExecutions", { workflowId: "wf-1", limit: 7 }),
      );
      await invoke(
        makeEvent("listExecutions", { workflowId: "wf-1", limit: 5000 }),
      );

      const calls = ddbMock.commandCalls(QueryCommand);
      expect(calls[0].args[0].input.Limit).toBe(7);
      expect(calls[1].args[0].input.Limit).toBe(100);
    });

    test("a caller that passes neither argument gets the first page and an opaque nextToken", async () => {
      mockWorkflowRow("wf-1");
      const lek = {
        executionId: "exec-9",
        workflowId: "wf-1",
        startedAt: "2024-01-01T00:00:00Z",
      };
      ddbMock.on(QueryCommand).resolves({ Items: [], LastEvaluatedKey: lek });

      const res = await invoke<{ nextToken?: string }>(
        makeEvent("listExecutions", { workflowId: "wf-1" }),
      );

      expect(res.nextToken).toBeDefined();
      // opaque: not the raw LastEvaluatedKey JSON
      expect(res.nextToken).not.toBe(JSON.stringify(lek));
      expect(res.nextToken).not.toContain("exec-9");
      const input = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
      expect(input.Limit).toBeUndefined();
      expect(input.ExclusiveStartKey).toBeUndefined();
    });

    async function firstToken(workflowId: string): Promise<string> {
      const res = await invoke<{ nextToken?: string }>(
        makeEvent("listExecutions", { workflowId, limit: 2 }),
      );
      expect(res.nextToken).toBeDefined();
      return res.nextToken as string;
    }

    test("refuses a token minted for another workflow, with no execution query", async () => {
      mockWorkflowRow("wf-1");
      ddbMock.on(GetCommand).callsFake((input) => ({
        Item: { workflowId: input.Key.workflowId, orgId: "org-1" },
      }));
      mockWorkflowIndex({
        "wf-1": makeRows("wf-1", 5),
        "wf-2": makeRows("wf-2", 5),
      });
      const tokenForWf1 = await firstToken("wf-1");
      const before = ddbMock.commandCalls(QueryCommand).length;

      await expect(
        invoke(
          makeEvent("listExecutions", {
            workflowId: "wf-2",
            nextToken: tokenForWf1,
          }),
        ),
      ).rejects.toThrow(/ValidationError/);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(before);
    });

    test("refuses a token minted for another organisation", async () => {
      ddbMock.on(GetCommand).callsFake((input) => ({
        Item: { workflowId: input.Key.workflowId, orgId: "org-1" },
      }));
      mockWorkflowIndex({ "wf-1": makeRows("wf-1", 5) });
      const tokenFromOrg1 = await firstToken("wf-1");

      // Same workflow id, caller now belongs to another org; the workflow
      // row is readable by an admin of that other org.
      mockCognitoOrg("org-2");
      const adminOfOrg2 = {
        info: { fieldName: "listExecutions" },
        arguments: { workflowId: "wf-1", nextToken: tokenFromOrg1 },
        identity: {
          sub: "admin-2",
          "custom:organization": "org-2",
          claims: {
            sub: "admin-2",
            "custom:organization": "org-2",
            "cognito:groups": ["admin"],
          },
        },
      } as unknown as HandlerEvent;
      const before = ddbMock.commandCalls(QueryCommand).length;

      await expect(invoke(adminOfOrg2)).rejects.toThrow(/ValidationError/);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(before);
    });

    test.each([
      ["not base64 json", "%%%not-a-token%%%"],
      [
        "the raw LastEvaluatedKey json of the old format",
        '{"executionId":"e"}',
      ],
      ["base64 of a non-object", Buffer.from("42").toString("base64url")],
      [
        "a token whose key belongs to another workflow",
        Buffer.from(
          JSON.stringify({
            v: 1,
            w: "wf-1",
            o: "org-1",
            k: { executionId: "x", workflowId: "wf-2", startedAt: "t" },
          }),
        ).toString("base64url"),
      ],
      ...[
        ["a key without startedAt", { executionId: "x", workflowId: "wf-1" }],
        [
          "a key whose executionId is a number",
          { executionId: 7, workflowId: "wf-1", startedAt: "t" },
        ],
        [
          "a key with an extra attribute",
          { executionId: "x", workflowId: "wf-1", startedAt: "t", extra: "y" },
        ],
        ["a key that holds only workflowId", { workflowId: "wf-1" }],
        [
          "a key with an empty startedAt",
          { executionId: "x", workflowId: "wf-1", startedAt: "" },
        ],
      ].map(([name, k]) => [
        name as string,
        Buffer.from(
          JSON.stringify({ v: 1, w: "wf-1", o: "org-1", k }),
        ).toString("base64url"),
      ]),
    ])("an invalid token (%s) is a validation error", async (_n, bad) => {
      mockWorkflowRow("wf-1");
      mockWorkflowIndex({ "wf-1": makeRows("wf-1", 5) });

      await expect(
        invoke(
          makeEvent("listExecutions", { workflowId: "wf-1", nextToken: bad }),
        ),
      ).rejects.toThrow(/ValidationError/);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    test.each([0, -1, 1.5])("limit %s is a validation error", async (limit) => {
      mockWorkflowRow("wf-1");
      mockWorkflowIndex({ "wf-1": makeRows("wf-1", 5) });

      await expect(
        invoke(makeEvent("listExecutions", { workflowId: "wf-1", limit })),
      ).rejects.toThrow(/ValidationError/);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    test("a token does not skip the org check: a foreign-org workflow is still denied", async () => {
      mockWorkflowRow("wf-victim", "org-other");
      mockWorkflowIndex({ "wf-victim": makeRows("wf-victim", 5) });
      const token = Buffer.from(
        JSON.stringify({
          v: 1,
          w: "wf-victim",
          o: "org-1",
          k: {
            executionId: "wf-victim-exec-000",
            workflowId: "wf-victim",
            startedAt: "t",
          },
        }),
      ).toString("base64url");

      await expect(
        invoke(
          makeEvent("listExecutions", {
            workflowId: "wf-victim",
            nextToken: token,
          }),
        ),
      ).rejects.toThrow("Access denied");
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });
  });

  // ─── startExecution ────────────────────────────────────────────

  describe("startExecution", () => {
    const publishedWorkflow = {
      workflowId: "wf-1",
      orgId: "org-1",
      name: "Published Workflow",
      status: "PUBLISHED",
      version: 3,
      definition: JSON.stringify({
        nodes: [
          { id: "n1", agentId: "agent-1", type: "agent" },
          { id: "n2", agentId: "agent-2", type: "agent" },
        ],
        edges: [{ id: "e1", source: "n1", target: "n2" }],
      }),
    };

    test("verifies workflow is PUBLISHED, initializes all nodeResults as pending, publishes execution.start.requested event", async () => {
      // First GetCommand: workflow lookup
      ddbMock.on(GetCommand).resolves({ Item: publishedWorkflow });
      ddbMock.on(PutCommand).resolves({});

      const result = await invoke(
        makeEvent("startExecution", {
          workflowId: "wf-1",
          input: JSON.stringify({ key: "value" }),
        }),
      );

      // Execution created with correct fields
      expect(result.executionId).toBeDefined();
      expect(result.workflowId).toBe("wf-1");
      expect(result.status).toBe("pending");
      expect(result.workflowVersion).toBe(3);
      expect(result.orgId).toBe("org-1");
      expect(result.triggeredBy).toBe("user-123");
      expect(result.startedAt).toBeDefined();

      // All nodeResults initialized as pending
      const nodeResults = result.nodeResults as Record<
        string,
        { nodeId: string; agentId: string; status: string }
      >;
      expect(nodeResults).toBeDefined();
      expect(nodeResults["n1"]).toMatchObject({
        nodeId: "n1",
        agentId: "agent-1",
        status: "pending",
      });
      expect(nodeResults["n2"]).toMatchObject({
        nodeId: "n2",
        agentId: "agent-2",
        status: "pending",
      });

      // PutCommand for execution
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);

      // EventBridge: execution.start.requested
      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      expect(entry.Source).toBe("citadel.workflows");
      expect(entry.DetailType).toBe("execution.start.requested");
      const detail = JSON.parse(entry.Detail!);
      expect(detail.executionId).toBe(result.executionId);
      expect(detail.workflowId).toBe("wf-1");
    });

    // CIT-840: the step runner follows the snapshots on the row, so a row
    // written without them lets an edit after this PUBLISHED check change
    // the run. Both attributes must be stored, byte for byte.
    test("stores the workflow definition and configuration as snapshots on the execution row", async () => {
      const configuration = JSON.stringify({ model: "m-1" });
      ddbMock.on(GetCommand).resolves({
        Item: { ...publishedWorkflow, configuration },
      });
      ddbMock.on(PutCommand).resolves({});

      await invoke(makeEvent("startExecution", { workflowId: "wf-1" }));

      const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      expect(item.workflowDefinitionSnapshot).toBe(publishedWorkflow.definition);
      expect(item.workflowConfigurationSnapshot).toBe(configuration);
    });

    test("stores an empty configuration snapshot when the workflow has none", async () => {
      ddbMock.on(GetCommand).resolves({ Item: publishedWorkflow });
      ddbMock.on(PutCommand).resolves({});

      await invoke(makeEvent("startExecution", { workflowId: "wf-1" }));

      const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      expect(item.workflowDefinitionSnapshot).toBe(publishedWorkflow.definition);
      expect(item.workflowConfigurationSnapshot).toBe("{}");
    });

    // Chatter-producer stamping fix (remaining-producers sweep): the
    // publisher refuses to forward any EventBridge detail lacking orgId.
    // execution.start.requested previously carried only
    // executionId/workflowId/runId, so every start was silently dropped.
    test("execution.start.requested carries detail.orgId from the caller's custom:organization claim", async () => {
      callerOrg = "org-1";
      ddbMock.on(GetCommand).resolves({ Item: publishedWorkflow });
      ddbMock.on(PutCommand).resolves({});

      await invoke(
        makeEvent("startExecution", {
          workflowId: "wf-1",
          input: JSON.stringify({ key: "value" }),
        }),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      const detail = JSON.parse(entry.Detail!);
      expect(detail.orgId).toBe("org-1");
    });

    test("rejects DRAFT workflows", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          workflowId: "wf-draft",
          orgId: "org-1",
          name: "Draft Workflow",
          status: "DRAFT",
          version: 1,
          definition: JSON.stringify({ nodes: [], edges: [] }),
        },
      });

      await expect(
        invoke(makeEvent("startExecution", { workflowId: "wf-draft" })),
      ).rejects.toThrow(/published/i);
    });

    // Finding b7ef1a41: startExecution threw "Access denied" via an inline
    // org compare with NO admin bypass, unlike getWorkflow/listExecutions
    // (assertRowOrg, since PR #178). Converted to the shared assertRowOrg
    // gate so admins can start executions across organisations. The
    // execution row is stamped with the ADMIN's own org (requireCallerOrg)
    // so the admin can read it back via getExecution/listExecutions.
    test("admin caller may start an execution for a workflow belonging to a different org while the role gate is shadow", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { ...publishedWorkflow, orgId: "org-other" },
      });
      ddbMock.on(PutCommand).resolves({});

      const adminEvent = {
        info: { fieldName: "startExecution" },
        arguments: { workflowId: "wf-1" },
        identity: {
          sub: "admin-1",
          "custom:organization": "org-admin",
          claims: {
            sub: "admin-1",
            "custom:organization": "org-admin",
            "cognito:groups": ["admin"],
          },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result.orgId).toBe("org-admin"); // stamped with admin's own org
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    test("strict refuses an admin starting an execution for another org's workflow, and no row is written (CIT-657 PR 4)", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      ddbMock.on(GetCommand).resolves({
        Item: { ...publishedWorkflow, orgId: "org-other" },
      });
      ddbMock.on(PutCommand).resolves({});

      const adminEvent = {
        info: { fieldName: "startExecution" },
        arguments: { workflowId: "wf-1" },
        identity: {
          sub: "admin-1",
          claims: {
            sub: "admin-1",
            "custom:organization": "org-admin",
            "cognito:groups": ["admin"],
          },
        },
      } as unknown as HandlerEvent;

      await expect(invoke(adminEvent)).rejects.toThrow("Access denied");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });

    test("strict passes an admin starting an execution for a workflow of its own org", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      ddbMock.on(GetCommand).resolves({
        Item: { ...publishedWorkflow, orgId: "org-admin" },
      });
      ddbMock.on(PutCommand).resolves({});

      const adminEvent = {
        info: { fieldName: "startExecution" },
        arguments: { workflowId: "wf-1" },
        identity: {
          sub: "admin-1",
          claims: {
            sub: "admin-1",
            "custom:organization": "org-admin",
            "cognito:groups": ["admin"],
          },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result.orgId).toBe("org-admin");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    test("non-admin cross-org caller is denied and no execution row is written", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { ...publishedWorkflow, orgId: "org-other" },
      });
      ddbMock.on(PutCommand).resolves({});

      await expect(
        invoke(makeEvent("startExecution", { workflowId: "wf-1" })),
      ).rejects.toThrow("Access denied");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });

    test("org-less (unresolvable) caller is denied and no execution row is written", async () => {
      mockCallerOrgUnresolvable();
      ddbMock.on(GetCommand).resolves({ Item: publishedWorkflow });
      ddbMock.on(PutCommand).resolves({});

      await expect(
        invoke(makeEvent("startExecution", { workflowId: "wf-1" })),
      ).rejects.toThrow("Access denied");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });

    test("non-admin same-org caller starts the execution and the row is written only after the gate passes", async () => {
      ddbMock.on(GetCommand).resolves({ Item: publishedWorkflow });
      ddbMock.on(PutCommand).resolves({});

      const result = await invoke(
        makeEvent("startExecution", { workflowId: "wf-1" }),
      );

      expect(result.orgId).toBe("org-1");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    // System-blueprint exception (smoke finding 2): PUBLISHED workflows with
    // orgId 'system' are runnable by any authenticated caller.
    test("non-admin runs a PUBLISHED system blueprint — execution created with caller's org", async () => {
      const systemBlueprint = {
        ...publishedWorkflow,
        workflowId: "wf-system",
        orgId: "system",
        status: "PUBLISHED",
      };
      ddbMock.on(GetCommand).resolves({ Item: systemBlueprint });
      ddbMock.on(PutCommand).resolves({});

      const result = await invoke(
        makeEvent("startExecution", { workflowId: "wf-system" }),
      );

      expect(result.orgId).toBe("org-1"); // caller's org, NOT 'system'
      expect(result.workflowId).toBe("wf-system");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
      // Verify the PutCommand stamped the caller's org
      const putCall = ddbMock.commandCalls(PutCommand)[0];
      expect(putCall.args[0].input.Item!.orgId).toBe("org-1");
    });

    test("non-admin is denied running a foreign-org non-system workflow", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { ...publishedWorkflow, orgId: "org-foreign" },
      });
      ddbMock.on(PutCommand).resolves({});

      await expect(
        invoke(makeEvent("startExecution", { workflowId: "wf-1" })),
      ).rejects.toThrow("Access denied");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("non-admin is denied running a DRAFT system workflow", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          ...publishedWorkflow,
          orgId: "system",
          status: "DRAFT",
        },
      });
      ddbMock.on(PutCommand).resolves({});

      // The system-blueprint exception only applies to PUBLISHED workflows.
      // A DRAFT system workflow goes through the normal assertRowOrg path.
      await expect(
        invoke(makeEvent("startExecution", { workflowId: "wf-1" })),
      ).rejects.toThrow("Access denied");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("admin running a system blueprint stamps execution with admin's own org", async () => {
      const systemBlueprint = {
        ...publishedWorkflow,
        workflowId: "wf-system",
        orgId: "system",
        status: "PUBLISHED",
      };
      ddbMock.on(GetCommand).resolves({ Item: systemBlueprint });
      ddbMock.on(PutCommand).resolves({});

      const adminEvent = {
        info: { fieldName: "startExecution" },
        arguments: { workflowId: "wf-system" },
        identity: {
          sub: "admin-1",
          "custom:organization": "org-admin",
          claims: {
            sub: "admin-1",
            "custom:organization": "org-admin",
            "cognito:groups": ["admin"],
          },
        },
      } as unknown as HandlerEvent;

      const result = await invoke(adminEvent);
      expect(result.orgId).toBe("org-admin");
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });

    test("execution row orgId is the caller's org (not the workflow's) for same-org workflows", async () => {
      ddbMock.on(GetCommand).resolves({ Item: publishedWorkflow });
      ddbMock.on(PutCommand).resolves({});

      const result = await invoke(
        makeEvent("startExecution", { workflowId: "wf-1" }),
      );

      expect(result.orgId).toBe("org-1");
      const putCall = ddbMock.commandCalls(PutCommand)[0];
      expect(putCall.args[0].input.Item!.orgId).toBe("org-1");
    });
  });

  // ─── cancelExecution ───────────────────────────────────────────

  describe("cancelExecution", () => {
    test("updates status to cancelled and publishes execution.cancel.requested event", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          executionId: "exec-1",
          workflowId: "wf-1",
          orgId: "org-1",
          status: "running",
        },
      });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          executionId: "exec-1",
          workflowId: "wf-1",
          orgId: "org-1",
          status: "cancelled",
        },
      });

      const result = await invoke(
        makeEvent("cancelExecution", { executionId: "exec-1" }),
      );

      expect(result.status).toBe("cancelled");

      // UpdateCommand called
      const updateCalls = ddbMock.commandCalls(UpdateCommand);
      expect(updateCalls).toHaveLength(1);

      // EventBridge: execution.cancel.requested
      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      expect(entry.Source).toBe("citadel.workflows");
      expect(entry.DetailType).toBe("execution.cancel.requested");
    });
  });

  // ─── resumeExecution ───────────────────────────────────────────

  describe("resumeExecution", () => {
    test("emits execution.resume.requested with only locating ids + server orgId", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          executionId: "exec-1",
          workflowId: "wf-1",
          orgId: "org-1",
          status: "running",
          runId: "run-abc",
        },
      });

      const result = await invoke(
        makeEvent("resumeExecution", { executionId: "exec-1" }),
      );
      expect((result as { status: string }).status).toBe("running");

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls).toHaveLength(1);
      const entry = ebCalls[0].args[0].input.Entries![0];
      expect(entry.Source).toBe("citadel.workflows");
      expect(entry.DetailType).toBe("execution.resume.requested");
      const detail = JSON.parse(entry.Detail!);
      // Server-derived frontier: payload carries ONLY locating ids + orgId,
      // never a node list / status override.
      expect(detail).toEqual({
        executionId: "exec-1",
        workflowId: "wf-1",
        orgId: "org-1",
        runId: "run-abc",
      });
    });

    test.each(["completed", "cancelled", "failed"])(
      "rejects terminal state %s without emitting an event (O5)",
      async (terminal) => {
        ddbMock.on(GetCommand).resolves({
          Item: {
            executionId: "exec-t",
            workflowId: "wf-1",
            orgId: "org-1",
            status: terminal,
          },
        });

        await expect(
          invoke(makeEvent("resumeExecution", { executionId: "exec-t" })),
        ).rejects.toThrow(/terminal state/);
        expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
      },
    );

    test("cross-org resume is denied (IDOR) before any event is emitted", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          executionId: "exec-other",
          workflowId: "wf-1",
          orgId: "org-other",
          status: "running",
        },
      });

      await expect(
        invoke(makeEvent("resumeExecution", { executionId: "exec-other" })),
      ).rejects.toThrow("Access denied");
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });

    test("missing execution throws before emit", async () => {
      ddbMock.on(GetCommand).resolves({});
      await expect(
        invoke(makeEvent("resumeExecution", { executionId: "nope" })),
      ).rejects.toThrow("Execution not found");
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    });
  });

  // ─── publishWorkflowProgress ───────────────────────────────────

  describe("publishWorkflowProgress", () => {
    const progressInput = {
      executionId: "exec-1",
      workflowId: "wf-1",
      eventType: "node.completed",
      nodeId: "n1",
      status: "completed",
      output: '{"result":"ok"}',
      error: null,
      timestamp: "2024-01-01T00:00:00Z",
    };

    test("echoes args.input so AppSync fans out to onWorkflowProgress subscribers", async () => {
      const result = await invoke(
        makeEvent("publishWorkflowProgress", { input: progressInput }),
      );

      expect(result).toEqual(progressInput);
    });

    test("does not throw Unknown field", async () => {
      await expect(
        invoke(makeEvent("publishWorkflowProgress", { input: progressInput })),
      ).resolves.toBeDefined();
    });
  });

  // ─── Cold-start metric ──────────────────────────────────────────

  describe("cold-start metric", () => {
    beforeEach(() => {
      // listExecutions is used here purely as a cheap probe call for the
      // cold-start-metric behavior; seed the workflow-org lookup it now
      // performs (finding 2c262386 org filter) so these tests aren't
      // testing org semantics incidentally.
      ddbMock.on(GetCommand).resolves({
        Item: { workflowId: "wf-1", orgId: "org-1", status: "PUBLISHED" },
      });
    });

    test("first invocation in a fresh container emits NodeColdStart", async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });

      await invoke(makeEvent("listExecutions", { workflowId: "wf-1" }));

      const calls = cwMock.commandCalls(PutMetricDataCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input.Namespace).toBe("Citadel/Workflows");
      expect(calls[0].args[0].input.MetricData?.[0]).toMatchObject({
        MetricName: "NodeColdStart",
        Value: 1,
        Unit: "Count",
      });
    });

    test("second invocation in the same (warm) container does not re-emit", async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });

      await invoke(makeEvent("listExecutions", { workflowId: "wf-1" }));
      await invoke(makeEvent("listExecutions", { workflowId: "wf-1" }));

      expect(cwMock.commandCalls(PutMetricDataCommand)).toHaveLength(1);
    });

    test("a CloudWatch failure never fails the resolver", async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      cwMock.on(PutMetricDataCommand).rejects(new Error("cloudwatch down"));

      await expect(
        invoke(makeEvent("listExecutions", { workflowId: "wf-1" })),
      ).resolves.toEqual({ items: [], nextToken: undefined });
    });
  });
});

// ─── computeExecutionUsageTotals (pure reduction, usage rollup) ────

import { computeExecutionUsageTotals } from "../execution-resolver";

describe("computeExecutionUsageTotals", () => {
  test("sums usageTotals across nodes", () => {
    const result = computeExecutionUsageTotals({
      n0: {
        nodeId: "n0",
        status: "completed",
        usageTotals: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          callCount: 1,
        },
      },
      n1: {
        nodeId: "n1",
        status: "completed",
        usageTotals: {
          inputTokens: 3,
          outputTokens: 7,
          totalTokens: 10,
          callCount: 2,
        },
      },
    });
    expect(result).toEqual({
      inputTokens: 13,
      outputTokens: 12,
      totalTokens: 25,
      callCount: 3,
    });
  });

  test("falls back to node usage array when usageTotals absent", () => {
    const result = computeExecutionUsageTotals({
      n0: {
        nodeId: "n0",
        status: "completed",
        usage: [{ inputTokens: 4, outputTokens: 6 }],
      },
    });
    expect(result).toEqual({
      inputTokens: 4,
      outputTokens: 6,
      totalTokens: 10,
      callCount: 1,
    });
  });

  test("falls back to output.usage when neither usageTotals nor usage present", () => {
    const result = computeExecutionUsageTotals({
      n0: {
        nodeId: "n0",
        status: "completed",
        output: {
          response: "ok",
          usage: [{ inputTokens: 1, outputTokens: 1 }],
        },
      },
    });
    expect(result).toEqual({
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      callCount: 1,
    });
  });

  test("handles a JSON-string output field defensively", () => {
    const result = computeExecutionUsageTotals({
      n0: {
        nodeId: "n0",
        status: "completed",
        output: JSON.stringify({
          response: "ok",
          usage: [{ inputTokens: 2, outputTokens: 2 }],
        }),
      },
    });
    expect(result).toEqual({
      inputTokens: 2,
      outputTokens: 2,
      totalTokens: 4,
      callCount: 1,
    });
  });

  test("returns null for empty/undefined nodeResults", () => {
    expect(computeExecutionUsageTotals(undefined)).toBeNull();
    expect(computeExecutionUsageTotals({})).toBeNull();
  });

  test("returns null when no node carries any usage source", () => {
    const result = computeExecutionUsageTotals({
      n0: {
        nodeId: "n0",
        status: "completed",
        output: JSON.stringify({ response: "ok" }),
      },
    });
    expect(result).toBeNull();
  });

  test("malformed node entries never throw and are skipped", () => {
    const result = computeExecutionUsageTotals({
      n0: {
        nodeId: "n0",
        status: "completed",
        usageTotals: {
          inputTokens: 5,
          outputTokens: 5,
          totalTokens: 10,
          callCount: 1,
        },
      },
      n1: null as unknown as Record<string, unknown>,
      n2: {
        nodeId: "n2",
        status: "completed",
        usage: "not-an-array" as unknown as unknown[],
      },
    });
    expect(result).toEqual({
      inputTokens: 5,
      outputTokens: 5,
      totalTokens: 10,
      callCount: 1,
    });
  });

  test("is pure and idempotent: reducing the same input twice yields equal totals", () => {
    const nodeResults = {
      n0: {
        nodeId: "n0",
        status: "completed",
        usageTotals: {
          inputTokens: 6,
          outputTokens: 4,
          totalTokens: 10,
          callCount: 1,
        },
      },
    };
    const first = computeExecutionUsageTotals(nodeResults);
    const second = computeExecutionUsageTotals(nodeResults);
    expect(first).toEqual(second);
  });
});
