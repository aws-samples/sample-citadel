/**
 * CIT-032: approve / deny / list for a supervisor orchestration parked on an
 * ESCALATE decision.
 *
 * The existing approveExecution / denyExecution mutations and the Escalations
 * page cover the new record kind: `nodeId` = `__orchestration__` and
 * `executionId` = the orchestration id select the orchestration row. The
 * resolver only validates, audits and emits `orchestration.resume.requested`;
 * the supervisor re-verifies and applies the decision (arbiter/supervisor).
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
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

process.env.EXECUTIONS_TABLE = "citadel-executions-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.ORCHESTRATION_TABLE = "citadel-agent-orchestration-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";

import { handler, __resetColdStartForTest } from "../execution-resolver";

const EXEC_TABLE = "citadel-executions-test";
const ORCH_TABLE = "citadel-agent-orchestration-test";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

async function invoke<T = Record<string, unknown>>(
  event: HandlerEvent,
): Promise<T> {
  return (await invokeHandler(event)) as T;
}

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  options?: { groups?: string[]; org?: string; sub?: string },
): HandlerEvent {
  const groups = options?.groups ?? ["architect"];
  const org = options?.org ?? "org-1";
  const sub = options?.sub ?? "user-123";
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub,
      "custom:organization": org,
      "cognito:groups": groups,
      claims: {
        sub,
        "custom:organization": org,
        "cognito:groups": groups,
      },
    },
  } as unknown as HandlerEvent;
}

const FUTURE = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
const PAST = new Date(Date.now() - 60 * 1000).toISOString();

function parkedRow(over: Record<string, unknown> = {}) {
  return {
    orchestrationId: "orch-1",
    orgId: "org-1",
    status: "awaiting_approval",
    instance: 1780000000,
    runId: "run-abc",
    approvalRequest: {
      requestType: "escalation",
      scope: "orchestration",
      reason: "escalation:needs a human agent=agent-esc",
      requestedBy: "supervisor",
      requestedAt: "2026-12-05T00:00:00+00:00",
      expiresAt: FUTURE,
      resumeToken: "secret-orch-token",
      decidedBy: null,
      decidedAt: null,
      decision: null,
      orgId: "org-1",
      metadata: {
        appId: "app-9",
        approverRole: "architect",
        calls: [
          { toolUseId: "tu-1", agent: "agent-esc", inputHash: "a".repeat(64) },
        ],
      },
    },
    ...over,
  };
}

const SENTINEL = "__orchestration__";

function resumeEvents() {
  return ebMock
    .commandCalls(PutEventsCommand)
    .flatMap((c) => c.args[0].input.Entries ?? []);
}

describe("execution-resolver: supervisor orchestration approvals (CIT-032)", () => {
  beforeEach(() => {
    mockRoleGateMode.mockResolvedValue("shadow");
    ddbMock.reset();
    ebMock.reset();
    cwMock.reset();
    cognitoMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    cwMock.on(PutMetricDataCommand).resolves({});
    cognitoMock.on(AdminGetUserCommand).resolves({
      UserAttributes: [
        { Name: "sub", Value: "user-123" },
        { Name: "custom:organization", Value: "org-1" },
      ],
    });
    ddbMock
      .on(GetCommand, { TableName: ORCH_TABLE })
      .resolves({ Item: parkedRow() });
    __resetColdStartForTest();
  });

  describe("approveExecution", () => {
    test("emits exactly one orchestration.resume.requested and no execution.resume.requested", async () => {
      await invoke(
        makeEvent("approveExecution", {
          executionId: "orch-1",
          nodeId: SENTINEL,
        }),
      );

      const entries = resumeEvents();
      expect(entries.map((e) => e.DetailType)).toEqual([
        "orchestration.resume.requested",
      ]);
      expect(entries[0].Source).toBe("citadel.workflows");
      expect(entries[0].EventBusName).toBe("citadel-agents-test");
    });

    test("the event carries the stored token and the verified identity", async () => {
      await invoke(
        makeEvent("approveExecution", {
          executionId: "orch-1",
          nodeId: SENTINEL,
        }),
      );

      const detail = JSON.parse(resumeEvents()[0].Detail!);
      expect(detail).toEqual({
        orchestrationId: "orch-1",
        orgId: "org-1",
        runId: "run-abc",
        approval_decision: {
          decision: "approved",
          node_id: SENTINEL,
          resume_token: "secret-orch-token",
          decided_by: "user-123",
          org_id: "org-1",
        },
      });
    });

    test("reads the orchestration table, never the executions table", async () => {
      await invoke(
        makeEvent("approveExecution", {
          executionId: "orch-1",
          nodeId: SENTINEL,
        }),
      );
      const tables = ddbMock
        .commandCalls(GetCommand)
        .map((c) => c.args[0].input.TableName);
      expect(tables).toEqual([ORCH_TABLE]);
      expect(
        ddbMock.commandCalls(GetCommand)[0].args[0].input.ConsistentRead,
      ).toBe(true);
    });

    test("the response is Execution-shaped and carries no resume token", async () => {
      const result = await invoke<Record<string, unknown>>(
        makeEvent("approveExecution", {
          executionId: "orch-1",
          nodeId: SENTINEL,
        }),
      );
      expect(result.executionId).toBe("orch-1");
      expect(result.status).toBe("awaiting_approval");
      const json = JSON.stringify(result);
      expect(json).not.toContain("resumeToken");
      expect(json).not.toContain("secret-orch-token");
    });

    test("a developer is refused and nothing is read or emitted", async () => {
      await expect(
        invoke(
          makeEvent(
            "approveExecution",
            { executionId: "orch-1", nodeId: SENTINEL },
            { groups: ["developer"] },
          ),
        ),
      ).rejects.toThrow("admin or architect role required");
      expect(resumeEvents()).toEqual([]);
    });

    test("an architect of another org is refused and nothing is emitted", async () => {
      await expect(
        invoke(
          makeEvent(
            "approveExecution",
            { executionId: "orch-1", nodeId: SENTINEL },
            { org: "org-2" },
          ),
        ),
      ).rejects.toThrow("Access denied");
      expect(resumeEvents()).toEqual([]);
    });

    test("an admin of another org may decide while the role gate is shadow, and the event names the row's org", async () => {
      cognitoMock.on(AdminGetUserCommand).resolves({
        UserAttributes: [
          { Name: "sub", Value: "admin-1" },
          { Name: "custom:organization", Value: "org-admin" },
        ],
      });
      await invoke(
        makeEvent(
          "approveExecution",
          { executionId: "orch-1", nodeId: SENTINEL },
          { groups: ["admin"], org: "org-admin", sub: "admin-1" },
        ),
      );
      const detail = JSON.parse(resumeEvents()[0].Detail!);
      expect(detail.orgId).toBe("org-1");
      expect(detail.approval_decision.org_id).toBe("org-1");
    });

    test("strict refuses an admin of another org: no resume event (CIT-657 PR 4)", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      cognitoMock.on(AdminGetUserCommand).resolves({
        UserAttributes: [
          { Name: "sub", Value: "admin-1" },
          { Name: "custom:organization", Value: "org-admin" },
        ],
      });
      await expect(
        invoke(
          makeEvent(
            "approveExecution",
            { executionId: "orch-1", nodeId: SENTINEL },
            { groups: ["admin"], org: "org-admin", sub: "admin-1" },
          ),
        ),
      ).rejects.toThrow("Access denied");
      expect(resumeEvents()).toEqual([]);
    });

    test("an unknown orchestration is not found", async () => {
      ddbMock.on(GetCommand, { TableName: ORCH_TABLE }).resolves({});
      await expect(
        invoke(
          makeEvent("approveExecution", {
            executionId: "nope",
            nodeId: SENTINEL,
          }),
        ),
      ).rejects.toThrow("Execution not found");
      expect(resumeEvents()).toEqual([]);
    });

    test("an orchestration that is not awaiting approval is refused", async () => {
      ddbMock
        .on(GetCommand, { TableName: ORCH_TABLE })
        .resolves({ Item: parkedRow({ status: "failed" }) });
      await expect(
        invoke(
          makeEvent("approveExecution", {
            executionId: "orch-1",
            nodeId: SENTINEL,
          }),
        ),
      ).rejects.toThrow("Cannot approve execution: status is 'failed'");
      expect(resumeEvents()).toEqual([]);
    });

    test("an already decided request is refused with the decision", async () => {
      const row = parkedRow({ status: undefined });
      (row.approvalRequest as Record<string, unknown>).decision = "denied";
      ddbMock.on(GetCommand, { TableName: ORCH_TABLE }).resolves({ Item: row });
      await expect(
        invoke(
          makeEvent("approveExecution", {
            executionId: "orch-1",
            nodeId: SENTINEL,
          }),
        ),
      ).rejects.toThrow("already denied");
      expect(resumeEvents()).toEqual([]);
    });

    test("a row that holds no orchestration request is refused", async () => {
      const row = parkedRow();
      (row.approvalRequest as Record<string, unknown>).scope = "execution";
      ddbMock.on(GetCommand, { TableName: ORCH_TABLE }).resolves({ Item: row });
      await expect(
        invoke(
          makeEvent("approveExecution", {
            executionId: "orch-1",
            nodeId: SENTINEL,
          }),
        ),
      ).rejects.toThrow("No approval request found");
    });

    test("a request without a token is refused", async () => {
      const row = parkedRow();
      delete (row.approvalRequest as Record<string, unknown>).resumeToken;
      ddbMock.on(GetCommand, { TableName: ORCH_TABLE }).resolves({ Item: row });
      await expect(
        invoke(
          makeEvent("approveExecution", {
            executionId: "orch-1",
            nodeId: SENTINEL,
          }),
        ),
      ).rejects.toThrow("No resume token found");
      expect(resumeEvents()).toEqual([]);
    });

    test("an expired request is refused, so a late click is not sent on", async () => {
      const row = parkedRow();
      (row.approvalRequest as Record<string, unknown>).expiresAt = PAST;
      ddbMock.on(GetCommand, { TableName: ORCH_TABLE }).resolves({ Item: row });
      await expect(
        invoke(
          makeEvent("approveExecution", {
            executionId: "orch-1",
            nodeId: SENTINEL,
          }),
        ),
      ).rejects.toThrow("expired");
      expect(resumeEvents()).toEqual([]);
    });

    test("the orchestration table is not configured: refused", async () => {
      let isolated: typeof import("../execution-resolver") | undefined;
      const saved = process.env.ORCHESTRATION_TABLE;
      delete process.env.ORCHESTRATION_TABLE;
      try {
        await jest.isolateModulesAsync(async () => {
          isolated = await import("../execution-resolver");
        });
      } finally {
        process.env.ORCHESTRATION_TABLE = saved;
      }
      await expect(
        (isolated!.handler as unknown as (e: HandlerEvent) => Promise<unknown>)(
          makeEvent("approveExecution", {
            executionId: "orch-1",
            nodeId: SENTINEL,
          }),
        ),
      ).rejects.toThrow("not available");
    });
  });

  describe("denyExecution", () => {
    test("emits a denied decision with the reason", async () => {
      await invoke(
        makeEvent("denyExecution", {
          executionId: "orch-1",
          nodeId: SENTINEL,
          reason: "too risky",
        }),
      );
      const entries = resumeEvents();
      expect(entries.map((e) => e.DetailType)).toEqual([
        "orchestration.resume.requested",
      ]);
      const detail = JSON.parse(entries[0].Detail!);
      expect(detail.approval_decision).toEqual({
        decision: "denied",
        node_id: SENTINEL,
        resume_token: "secret-orch-token",
        decided_by: "user-123",
        org_id: "org-1",
        reason: "too risky",
      });
    });

    test("the reason is capped", async () => {
      await invoke(
        makeEvent("denyExecution", {
          executionId: "orch-1",
          nodeId: SENTINEL,
          reason: "x".repeat(5000),
        }),
      );
      const detail = JSON.parse(resumeEvents()[0].Detail!);
      expect(detail.approval_decision.reason.length).toBeLessThanOrEqual(500);
    });

    test("a developer is refused", async () => {
      await expect(
        invoke(
          makeEvent(
            "denyExecution",
            { executionId: "orch-1", nodeId: SENTINEL, reason: "no" },
            { groups: ["developer"] },
          ),
        ),
      ).rejects.toThrow("admin or architect role required");
    });

    test("a cross-org architect is refused", async () => {
      await expect(
        invoke(
          makeEvent(
            "denyExecution",
            { executionId: "orch-1", nodeId: SENTINEL, reason: "no" },
            { org: "org-2" },
          ),
        ),
      ).rejects.toThrow("Access denied");
      expect(resumeEvents()).toEqual([]);
    });

    test("an already approved request cannot be denied", async () => {
      const row = parkedRow({ status: undefined });
      (row.approvalRequest as Record<string, unknown>).decision = "approved";
      ddbMock.on(GetCommand, { TableName: ORCH_TABLE }).resolves({ Item: row });
      await expect(
        invoke(
          makeEvent("denyExecution", {
            executionId: "orch-1",
            nodeId: SENTINEL,
            reason: "no",
          }),
        ),
      ).rejects.toThrow("already approved");
    });
  });

  describe("execution approvals are unchanged", () => {
    test("a normal node id still reads the executions table", async () => {
      ddbMock.on(GetCommand, { TableName: EXEC_TABLE }).resolves({
        Item: {
          executionId: "exec-1",
          workflowId: "wf-1",
          orgId: "org-1",
          status: "awaiting_approval",
          approvalRequests: {
            "node-a": {
              requestType: "approval_required",
              resumeToken: "exec-token",
              decision: null,
            },
          },
        },
      });
      await invoke(
        makeEvent("approveExecution", {
          executionId: "exec-1",
          nodeId: "node-a",
        }),
      );
      expect(resumeEvents().map((e) => e.DetailType)).toEqual([
        "execution.resume.requested",
      ]);
    });
  });

  describe("listAwaitingApprovals", () => {
    const execItem = (id: string) => ({
      executionId: id,
      workflowId: "wf-1",
      orgId: "org-1",
      status: "awaiting_approval",
      startedAt: "2026-12-04T00:00:00Z",
      triggeredBy: "u",
      approvalRequests: {
        "node-a": {
          requestType: "approval_required",
          resumeToken: "exec-token",
        },
      },
    });

    beforeEach(() => {
      ddbMock
        .on(ScanCommand, { TableName: EXEC_TABLE })
        .resolves({ Items: [] });
      ddbMock
        .on(ScanCommand, { TableName: ORCH_TABLE })
        .resolves({ Items: [parkedRow()] });
    });

    test("includes parked orchestrations next to parked executions", async () => {
      ddbMock
        .on(ScanCommand, { TableName: EXEC_TABLE })
        .resolves({ Items: [execItem("exec-1")] });
      const result = await invoke<{ items: Array<Record<string, unknown>> }>(
        makeEvent("listAwaitingApprovals", {}),
      );
      expect(result.items.map((i) => i.executionId)).toEqual([
        "exec-1",
        "orch-1",
      ]);
    });

    test("maps an orchestration into the Execution shape the page already renders", async () => {
      const result = await invoke<{ items: Array<Record<string, unknown>> }>(
        makeEvent("listAwaitingApprovals", {}),
      );
      const [item] = result.items;
      expect(item).toMatchObject({
        executionId: "orch-1",
        workflowId: "supervisor",
        appId: "app-9",
        orgId: "org-1",
        status: "awaiting_approval",
        triggeredBy: "supervisor",
        runId: "run-abc",
      });
      expect(item.startedAt).toBe(new Date(1780000000 * 1000).toISOString());
      expect(item.approvalRequests).toEqual([
        {
          nodeId: SENTINEL,
          requestType: "escalation",
          reason: "escalation:needs a human agent=agent-esc",
          requestedBy: "supervisor",
          requestedAt: "2026-12-05T00:00:00+00:00",
          expiresAt: FUTURE,
          decidedBy: null,
          decidedAt: null,
          decision: null,
          scope: "orchestration",
        },
      ]);
    });

    test("never returns the resume token or the held-call metadata", async () => {
      const result = await invoke(makeEvent("listAwaitingApprovals", {}));
      const json = JSON.stringify(result);
      expect(json).not.toContain("resumeToken");
      expect(json).not.toContain("secret-orch-token");
      expect(json).not.toContain("inputHash");
    });

    test("a non-admin's orchestration scan is filtered to their org", async () => {
      await invoke(makeEvent("listAwaitingApprovals", {}));
      const scan = ddbMock
        .commandCalls(ScanCommand)
        .find((c) => c.args[0].input.TableName === ORCH_TABLE)!.args[0].input;
      expect(scan.FilterExpression).toContain("#status = :awaiting");
      expect(scan.FilterExpression).toContain("#orgId = :orgId");
      expect(scan.ExpressionAttributeValues).toMatchObject({
        ":awaiting": "awaiting_approval",
        ":orgId": "org-1",
      });
    });

    test("an admin's orchestration scan has no org filter", async () => {
      await invoke(
        makeEvent("listAwaitingApprovals", {}, { groups: ["admin"] }),
      );
      const scan = ddbMock
        .commandCalls(ScanCommand)
        .find((c) => c.args[0].input.TableName === ORCH_TABLE)!.args[0].input;
      expect(scan.FilterExpression).not.toContain("orgId");
    });

    test("the scan does not pull the conversation", async () => {
      await invoke(makeEvent("listAwaitingApprovals", {}));
      const scan = ddbMock
        .commandCalls(ScanCommand)
        .find((c) => c.args[0].input.TableName === ORCH_TABLE)!.args[0].input;
      expect(scan.ProjectionExpression).toBeDefined();
      expect(scan.ProjectionExpression).not.toContain("conversation");
    });

    test("rows that are decided or hold another request kind are left out", async () => {
      const decided = parkedRow({ orchestrationId: "orch-decided" });
      (decided.approvalRequest as Record<string, unknown>).decision =
        "approved";
      const other = parkedRow({ orchestrationId: "orch-other" });
      (other.approvalRequest as Record<string, unknown>).scope = "execution";
      const noRequest = parkedRow({ orchestrationId: "orch-none" });
      delete (noRequest as Record<string, unknown>).approvalRequest;
      ddbMock
        .on(ScanCommand, { TableName: ORCH_TABLE })
        .resolves({ Items: [decided, other, noRequest, parkedRow()] });
      const result = await invoke<{ items: Array<Record<string, unknown>> }>(
        makeEvent("listAwaitingApprovals", {}),
      );
      expect(result.items.map((i) => i.executionId)).toEqual(["orch-1"]);
    });

    test("a failing orchestration scan does not take the execution approvals down", async () => {
      const spy = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      ddbMock
        .on(ScanCommand, { TableName: EXEC_TABLE })
        .resolves({ Items: [execItem("exec-1")] });
      ddbMock
        .on(ScanCommand, { TableName: ORCH_TABLE })
        .rejects(new Error("boom"));
      const result = await invoke<{ items: Array<Record<string, unknown>> }>(
        makeEvent("listAwaitingApprovals", {}),
      );
      expect(result.items.map((i) => i.executionId)).toEqual(["exec-1"]);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });

    test("the next token carries one cursor per source that has more", async () => {
      ddbMock.on(ScanCommand, { TableName: EXEC_TABLE }).resolves({
        Items: [],
        LastEvaluatedKey: { executionId: "exec-9" },
      });
      ddbMock.on(ScanCommand, { TableName: ORCH_TABLE }).resolves({
        Items: [parkedRow()],
        LastEvaluatedKey: { orchestrationId: "orch-9" },
      });
      const result = await invoke<{ nextToken?: string }>(
        makeEvent("listAwaitingApprovals", {}),
      );
      expect(JSON.parse(result.nextToken!)).toEqual({
        e: { executionId: "exec-9" },
        o: { orchestrationId: "orch-9" },
      });
    });

    test("no more pages in either source: no next token", async () => {
      const result = await invoke<{ nextToken?: string }>(
        makeEvent("listAwaitingApprovals", {}),
      );
      expect(result.nextToken).toBeUndefined();
    });

    test("a token resumes each source from its own cursor and skips an exhausted one", async () => {
      const token = JSON.stringify({ o: { orchestrationId: "orch-9" } });
      await invoke(makeEvent("listAwaitingApprovals", { nextToken: token }));
      const scans = ddbMock
        .commandCalls(ScanCommand)
        .map((c) => c.args[0].input);
      expect(scans.map((s) => s.TableName)).toEqual([ORCH_TABLE]);
      expect(scans[0].ExclusiveStartKey).toEqual({ orchestrationId: "orch-9" });
    });

    test("a token from before this change resumes the executions scan only", async () => {
      const legacy = JSON.stringify({ executionId: "exec-5" });
      await invoke(makeEvent("listAwaitingApprovals", { nextToken: legacy }));
      const scans = ddbMock
        .commandCalls(ScanCommand)
        .map((c) => c.args[0].input);
      expect(scans.map((s) => s.TableName)).toEqual([EXEC_TABLE]);
      expect(scans[0].ExclusiveStartKey).toEqual({ executionId: "exec-5" });
    });

    test("more matches than the limit: nothing is dropped, the cursor is the last returned row", async () => {
      ddbMock.on(ScanCommand, { TableName: ORCH_TABLE }).resolves({
        Items: [
          parkedRow({ orchestrationId: "orch-a" }),
          parkedRow({ orchestrationId: "orch-b" }),
          parkedRow({ orchestrationId: "orch-c" }),
        ],
        LastEvaluatedKey: { orchestrationId: "orch-z" },
      });
      const result = await invoke<{
        items: Array<Record<string, unknown>>;
        nextToken?: string;
      }>(makeEvent("listAwaitingApprovals", { limit: 2 }));
      expect(result.items.map((i) => i.executionId)).toEqual([
        "orch-a",
        "orch-b",
      ]);
      expect(JSON.parse(result.nextToken!)).toEqual({
        o: { orchestrationId: "orch-b" },
      });
    });

    test("a developer is still refused", async () => {
      await expect(
        invoke(
          makeEvent("listAwaitingApprovals", {}, { groups: ["developer"] }),
        ),
      ).rejects.toThrow("admin or architect role required");
    });
  });
});
