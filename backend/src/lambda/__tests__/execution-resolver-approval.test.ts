/**
 * CIT-030: Tests for pauseExecution, approveExecution, denyExecution,
 * listAwaitingApprovals mutations.
 *
 * Covers: role gate (developer refused, architect/admin ok), cross-org
 * refused, approve emits decision payload with stored token, token absent
 * from all responses, pause marker written, list scoping.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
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

// Set env vars BEFORE importing the handler so module-level constants
// (EVENT_BUS_NAME, EXECUTIONS_TABLE, etc.) capture the test values.
process.env.EXECUTIONS_TABLE = "citadel-executions-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";

import { handler, __resetColdStartForTest } from "../execution-resolver";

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
  const groups = options?.groups ?? [];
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

const EXECUTION_AWAITING = {
  executionId: "exec-1",
  workflowId: "wf-1",
  orgId: "org-1",
  status: "awaiting_approval",
  nodeResults: {
    "node-a": {
      nodeId: "node-a",
      agentId: "agent-1",
      status: "awaiting_approval",
      retryCount: 0,
    },
  },
  approvalRequests: {
    "node-a": {
      requestType: "approval_required",
      reason: "Needs human sign-off",
      requestedBy: "system",
      requestedAt: "2026-10-05T00:00:00Z",
      resumeToken: "secret-token-uuid",
      expiresAt: "2099-01-01T00:00:00Z",
      decidedBy: null,
      decidedAt: null,
      decision: null,
      orgId: "org-1",
    },
  },
  startedAt: "2026-10-04T00:00:00Z",
  triggeredBy: "user-100",
  runId: "run-abc",
};

const EXECUTION_RUNNING = {
  executionId: "exec-2",
  workflowId: "wf-1",
  orgId: "org-1",
  status: "running",
  nodeResults: {},
  startedAt: "2026-10-04T00:00:00Z",
  triggeredBy: "user-100",
};

describe("execution-resolver — CIT-030 approval mutations", () => {
  beforeEach(() => {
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
    __resetColdStartForTest();
  });

  // ─── Role Gate Tests ───────────────────────────────────────────

  describe("role gate — developer refused, architect/admin ok", () => {
    test("developer is refused on pauseExecution", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_RUNNING } });
      await expect(
        invoke(
          makeEvent(
            "pauseExecution",
            { executionId: "exec-2", reason: "hold" },
            { groups: ["developer"], org: "org-1" },
          ),
        ),
      ).rejects.toThrow("admin or architect role required");
    });

    test("developer is refused on approveExecution", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });
      await expect(
        invoke(
          makeEvent(
            "approveExecution",
            { executionId: "exec-1", nodeId: "node-a" },
            { groups: ["developer"], org: "org-1" },
          ),
        ),
      ).rejects.toThrow("admin or architect role required");
    });

    test("developer is refused on denyExecution", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });
      await expect(
        invoke(
          makeEvent(
            "denyExecution",
            { executionId: "exec-1", nodeId: "node-a", reason: "no" },
            { groups: ["developer"], org: "org-1" },
          ),
        ),
      ).rejects.toThrow("admin or architect role required");
    });

    test("developer is refused on listAwaitingApprovals", async () => {
      await expect(
        invoke(
          makeEvent(
            "listAwaitingApprovals",
            {},
            { groups: ["developer"], org: "org-1" },
          ),
        ),
      ).rejects.toThrow("admin or architect role required");
    });

    test("architect can approve", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      const result = await invoke<Record<string, unknown>>(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "node-a" },
          { groups: ["architect"], org: "org-1" },
        ),
      );
      expect(result).toBeDefined();
      expect(result.executionId).toBe("exec-1");
    });

    test("admin can approve", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      const result = await invoke<Record<string, unknown>>(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "node-a" },
          { groups: ["admin"], org: "org-1", sub: "admin-1" },
        ),
      );
      expect(result).toBeDefined();
    });
  });

  // ─── Cross-Org Refused ─────────────────────────────────────────

  describe("cross-org access refused", () => {
    test("architect in org-2 cannot approve execution in org-1", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });
      await expect(
        invoke(
          makeEvent(
            "approveExecution",
            { executionId: "exec-1", nodeId: "node-a" },
            { groups: ["architect"], org: "org-2" },
          ),
        ),
      ).rejects.toThrow("Access denied");
    });

    test("architect in org-2 cannot pause execution in org-1", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_RUNNING } });
      await expect(
        invoke(
          makeEvent(
            "pauseExecution",
            { executionId: "exec-2", reason: "hold" },
            { groups: ["architect"], org: "org-2" },
          ),
        ),
      ).rejects.toThrow("Access denied");
    });
  });

  // ─── approveExecution ──────────────────────────────────────────

  describe("approveExecution", () => {
    test("emits decision payload with stored resume token", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      await invoke(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "node-a" },
          { groups: ["architect"], org: "org-1" },
        ),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      expect(ebCalls.length).toBeGreaterThanOrEqual(1);

      const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
      const resumeEvent = entries.find(
        (e) => e.DetailType === "execution.resume.requested",
      );
      expect(resumeEvent).toBeDefined();

      const detail = JSON.parse(resumeEvent!.Detail!);
      expect(detail.approval_decision).toBeDefined();
      expect(detail.approval_decision.decision).toBe("approved");
      expect(detail.approval_decision.node_id).toBe("node-a");
      expect(detail.approval_decision.resume_token).toBe("secret-token-uuid");
      expect(detail.approval_decision.decided_by).toBe("user-123");
      expect(detail.approval_decision.org_id).toBe("org-1");
    });

    test("resume token is absent from the response", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      const result = await invoke<Record<string, unknown>>(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "node-a" },
          { groups: ["architect"], org: "org-1" },
        ),
      );

      // resumeToken must not appear anywhere in the response
      const resultStr = JSON.stringify(result);
      expect(resultStr).not.toContain("resumeToken");
      expect(resultStr).not.toContain("secret-token-uuid");
    });

    test("rejects if execution is not awaiting_approval", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_RUNNING } });

      await expect(
        invoke(
          makeEvent(
            "approveExecution",
            { executionId: "exec-2", nodeId: "node-a" },
            { groups: ["architect"], org: "org-1" },
          ),
        ),
      ).rejects.toThrow("Cannot approve execution");
    });
  });

  // ─── denyExecution ─────────────────────────────────────────────

  describe("denyExecution", () => {
    test("emits denied decision payload with stored resume token and reason", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      await invoke(
        makeEvent(
          "denyExecution",
          {
            executionId: "exec-1",
            nodeId: "node-a",
            reason: "Risky operation",
          },
          { groups: ["architect"], org: "org-1" },
        ),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
      const resumeEvent = entries.find(
        (e) => e.DetailType === "execution.resume.requested",
      );
      expect(resumeEvent).toBeDefined();

      const detail = JSON.parse(resumeEvent!.Detail!);
      expect(detail.approval_decision.decision).toBe("denied");
      expect(detail.approval_decision.resume_token).toBe("secret-token-uuid");
      expect(detail.approval_decision.reason).toBe("Risky operation");
    });

    test("token absent from deny response", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      const result = await invoke<Record<string, unknown>>(
        makeEvent(
          "denyExecution",
          { executionId: "exec-1", nodeId: "node-a", reason: "no" },
          { groups: ["architect"], org: "org-1" },
        ),
      );

      const resultStr = JSON.stringify(result);
      expect(resultStr).not.toContain("resumeToken");
      expect(resultStr).not.toContain("secret-token-uuid");
    });
  });

  // ─── pauseExecution ────────────────────────────────────────────

  describe("pauseExecution", () => {
    test("writes pauseRequested marker and emits event", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_RUNNING } });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          ...EXECUTION_RUNNING,
          pauseRequested: {
            reason: "Deploying hotfix",
            requestedBy: "user-123",
            requestedAt: "2026-10-05T01:00:00Z",
          },
        },
      });

      const result = await invoke<Record<string, unknown>>(
        makeEvent(
          "pauseExecution",
          { executionId: "exec-2", reason: "Deploying hotfix" },
          { groups: ["admin"], org: "org-1" },
        ),
      );

      expect(result.pauseRequested).toBeDefined();

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
      const pauseEvent = entries.find(
        (e) => e.DetailType === "execution.pause.requested",
      );
      expect(pauseEvent).toBeDefined();

      const detail = JSON.parse(pauseEvent!.Detail!);
      expect(detail.executionId).toBe("exec-2");
      expect(detail.reason).toBe("Deploying hotfix");
    });

    test("rejects pause on terminal execution", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { ...EXECUTION_RUNNING, status: "completed" },
      });

      await expect(
        invoke(
          makeEvent(
            "pauseExecution",
            { executionId: "exec-2", reason: "hold" },
            { groups: ["admin"], org: "org-1" },
          ),
        ),
      ).rejects.toThrow("Cannot pause execution in terminal state");
    });
  });

  // ─── listAwaitingApprovals ─────────────────────────────────────

  describe("listAwaitingApprovals", () => {
    test("returns executions with awaiting_approval status", async () => {
      ddbMock.on(ScanCommand).resolves({
        Items: [
          {
            ...EXECUTION_AWAITING,
            approvalRequests: {
              "node-a": {
                ...EXECUTION_AWAITING.approvalRequests["node-a"],
              },
            },
          },
        ],
      });

      const result = await invoke<{ items: Record<string, unknown>[] }>(
        makeEvent(
          "listAwaitingApprovals",
          {},
          { groups: ["admin"], org: "org-1" },
        ),
      );

      expect(result.items).toHaveLength(1);
      expect(result.items[0].status).toBe("awaiting_approval");
    });

    test("strips resumeToken from listed results", async () => {
      ddbMock.on(ScanCommand).resolves({
        Items: [{ ...EXECUTION_AWAITING }],
      });

      const result = await invoke<{ items: Record<string, unknown>[] }>(
        makeEvent(
          "listAwaitingApprovals",
          {},
          { groups: ["admin"], org: "org-1" },
        ),
      );

      const resultStr = JSON.stringify(result);
      expect(resultStr).not.toContain("resumeToken");
      expect(resultStr).not.toContain("secret-token-uuid");
    });

    test("architect scoped to own org", async () => {
      ddbMock.on(ScanCommand).resolves({ Items: [] });

      await invoke(
        makeEvent(
          "listAwaitingApprovals",
          {},
          { groups: ["architect"], org: "org-1" },
        ),
      );

      const scanCalls = ddbMock.commandCalls(ScanCommand);
      expect(scanCalls.length).toBe(1);
      const filter = scanCalls[0].args[0].input.FilterExpression;
      expect(filter).toContain("#orgId = :orgId");
    });

    test("admin sees all orgs (no org filter)", async () => {
      ddbMock.on(ScanCommand).resolves({ Items: [] });

      await invoke(
        makeEvent(
          "listAwaitingApprovals",
          {},
          { groups: ["admin"], org: "org-1" },
        ),
      );

      const scanCalls = ddbMock.commandCalls(ScanCommand);
      expect(scanCalls.length).toBe(1);
      const filter = scanCalls[0].args[0].input.FilterExpression;
      expect(filter).not.toContain("orgId");
    });

    // CIT-252 H14: two-org negative tests

    test("CIT-252 H14: org-less architect is DENIED (OrgUnresolvedError, not empty list)", async () => {
      // Build the event manually to ensure NO custom:organization claim
      // (the makeEvent helper defaults to "org-1" when org is undefined).
      const orglessEvent = {
        info: { fieldName: "listAwaitingApprovals" },
        arguments: {},
        identity: {
          sub: "architect-no-org",
          "cognito:groups": ["architect"],
          claims: {
            sub: "architect-no-org",
            "cognito:groups": ["architect"],
          },
        },
      } as unknown as HandlerEvent;

      await expect(invoke(orglessEvent)).rejects.toThrow(
        "Organisation could not be determined for this account",
      );

      // No DynamoDB scan should have been made.
      expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
    });

    test("CIT-252 H14: orgA architect cannot see orgB awaiting approvals (two-org negative)", async () => {
      // DDB contains one orgA and one orgB awaiting-approval execution.
      const orgAExec = {
        ...EXECUTION_AWAITING,
        executionId: "exec-org-a",
        orgId: "org-a",
        approvalRequests: {
          "node-a": {
            ...EXECUTION_AWAITING.approvalRequests["node-a"],
            orgId: "org-a",
          },
        },
      };
      // orgB execution exists in DDB but is filtered out server-side by
      // the orgId = callerOrg constraint — it is never returned to the caller.

      // The scan filter enforces orgId = callerOrg server-side,
      // so DDB only returns org-a items to an org-a caller.
      ddbMock.on(ScanCommand).resolves({ Items: [orgAExec] });

      const result = await invoke<{ items: Record<string, unknown>[] }>(
        makeEvent(
          "listAwaitingApprovals",
          {},
          { groups: ["architect"], org: "org-a" },
        ),
      );

      // Only org-a execution returned.
      expect(result.items).toHaveLength(1);
      expect(result.items[0].executionId).toBe("exec-org-a");

      // Verify the scan filter included the org constraint.
      const scanCalls = ddbMock.commandCalls(ScanCommand);
      const filter = scanCalls[0].args[0].input.FilterExpression;
      expect(filter).toContain("#orgId = :orgId");
      expect(
        (
          scanCalls[0].args[0].input.ExpressionAttributeValues as Record<
            string,
            unknown
          >
        )[":orgId"],
      ).toBe("org-a");
    });
  });

  // ─── getExecution strips token ─────────────────────────────────

  describe("getExecution strips resumeToken", () => {
    test("resumeToken not present in getExecution response", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      const result = await invoke<Record<string, unknown>>(
        makeEvent(
          "getExecution",
          { executionId: "exec-1" },
          { groups: ["architect"], org: "org-1" },
        ),
      );

      const resultStr = JSON.stringify(result);
      expect(resultStr).not.toContain("resumeToken");
      expect(resultStr).not.toContain("secret-token-uuid");
    });

    test("approvalRequests carry nodeId from the map key", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      const result = await invoke<Record<string, unknown>>(
        makeEvent(
          "getExecution",
          { executionId: "exec-1" },
          { groups: ["architect"], org: "org-1" },
        ),
      );

      const requests = result.approvalRequests as Array<
        Record<string, unknown>
      >;
      expect(requests).toHaveLength(1);
      expect(requests[0].nodeId).toBe("node-a");
    });
  });

  // ─── Event bus/source/detail-type parity ───────────────────────

  describe("emitEvent uses correct bus, source, and detail type", () => {
    test("pauseExecution emits on EVENT_BUS_NAME with Source citadel.workflows", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_RUNNING } });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          ...EXECUTION_RUNNING,
          pauseRequested: {
            reason: "hold",
            requestedBy: "user-123",
            requestedAt: "2026-10-05T01:00:00Z",
          },
        },
      });

      await invoke(
        makeEvent(
          "pauseExecution",
          { executionId: "exec-2", reason: "hold" },
          { groups: ["admin"], org: "org-1" },
        ),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
      const pauseEntry = entries.find(
        (e) => e.DetailType === "execution.pause.requested",
      );
      expect(pauseEntry).toBeDefined();
      expect(pauseEntry!.EventBusName).toBe("citadel-agents-test");
      expect(pauseEntry!.Source).toBe("citadel.workflows");
      expect(pauseEntry!.DetailType).toBe("execution.pause.requested");
    });

    test("approveExecution emits on EVENT_BUS_NAME with Source citadel.workflows", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      await invoke(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "node-a" },
          { groups: ["architect"], org: "org-1" },
        ),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
      const resumeEntry = entries.find(
        (e) => e.DetailType === "execution.resume.requested",
      );
      expect(resumeEntry).toBeDefined();
      expect(resumeEntry!.EventBusName).toBe("citadel-agents-test");
      expect(resumeEntry!.Source).toBe("citadel.workflows");
    });

    test("denyExecution emits on EVENT_BUS_NAME with Source citadel.workflows", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

      await invoke(
        makeEvent(
          "denyExecution",
          { executionId: "exec-1", nodeId: "node-a", reason: "no" },
          { groups: ["architect"], org: "org-1" },
        ),
      );

      const ebCalls = ebMock.commandCalls(PutEventsCommand);
      const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
      const resumeEntry = entries.find(
        (e) => e.DetailType === "execution.resume.requested",
      );
      expect(resumeEntry).toBeDefined();
      expect(resumeEntry!.EventBusName).toBe("citadel-agents-test");
      expect(resumeEntry!.Source).toBe("citadel.workflows");
    });
  });

  // ─── FailedEntryCount surfaces error ───────────────────────────

  describe("FailedEntryCount > 0 surfaces an error", () => {
    test("pauseExecution throws when PutEvents has FailedEntryCount", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_RUNNING } });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: {
          ...EXECUTION_RUNNING,
          pauseRequested: {
            reason: "hold",
            requestedBy: "user-123",
            requestedAt: "2026-10-05T01:00:00Z",
          },
        },
      });
      ebMock.on(PutEventsCommand).resolves({
        FailedEntryCount: 1,
        Entries: [{ ErrorCode: "InternalFailure", ErrorMessage: "bus down" }],
      });

      await expect(
        invoke(
          makeEvent(
            "pauseExecution",
            { executionId: "exec-2", reason: "hold" },
            { groups: ["admin"], org: "org-1" },
          ),
        ),
      ).rejects.toThrow("EventBridge publish failed");
    });

    test("approveExecution throws when PutEvents has FailedEntryCount", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });
      ebMock.on(PutEventsCommand).resolves({
        FailedEntryCount: 1,
        Entries: [
          { ErrorCode: "ThrottlingException", ErrorMessage: "rate exceeded" },
        ],
      });

      await expect(
        invoke(
          makeEvent(
            "approveExecution",
            { executionId: "exec-1", nodeId: "node-a" },
            { groups: ["architect"], org: "org-1" },
          ),
        ),
      ).rejects.toThrow("EventBridge publish failed");
    });

    test("denyExecution throws when PutEvents has FailedEntryCount", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });
      ebMock.on(PutEventsCommand).resolves({
        FailedEntryCount: 1,
        Entries: [{ ErrorCode: "InternalFailure", ErrorMessage: "bus error" }],
      });

      await expect(
        invoke(
          makeEvent(
            "denyExecution",
            { executionId: "exec-1", nodeId: "node-a", reason: "no" },
            { groups: ["architect"], org: "org-1" },
          ),
        ),
      ).rejects.toThrow("EventBridge publish failed");
    });
  });
});

// ─── approvalRequests normalisation (map → array, no resumeToken) ────

describe("approvalRequests normalisation on every return path", () => {
  beforeEach(() => {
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
    __resetColdStartForTest();
  });

  const MAP_SHAPED_EXECUTION = {
    executionId: "exec-map",
    workflowId: "wf-1",
    orgId: "org-1",
    status: "awaiting_approval",
    nodeResults: {
      "node-a": {
        nodeId: "node-a",
        agentId: "agent-1",
        status: "awaiting_approval",
        retryCount: 0,
      },
    },
    approvalRequests: {
      "node-a": {
        requestType: "approval_required",
        reason: "Needs sign-off",
        requestedBy: "system",
        requestedAt: "2026-10-05T00:00:00Z",
        resumeToken: "secret-resume-tok",
        expiresAt: "2099-01-01T00:00:00Z",
        decidedBy: null,
        decidedAt: null,
        decision: null,
        orgId: "org-1",
      },
    },
    startedAt: "2026-10-04T00:00:00Z",
    triggeredBy: "user-100",
  };

  test("listExecutions converts map-shaped approvalRequests to array with nodeId and no resumeToken", async () => {
    // Workflow lookup (org gate)
    ddbMock.on(GetCommand).resolves({
      Item: { workflowId: "wf-1", orgId: "org-1", status: "PUBLISHED" },
    });
    // Query returns raw DDB item with map-shaped approvalRequests
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    ddbMock.on(QueryCommand).resolves({
      Items: [{ ...MAP_SHAPED_EXECUTION }],
    });

    const result = await invoke<{ items: Record<string, unknown>[] }>(
      makeEvent(
        "listExecutions",
        { workflowId: "wf-1" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    expect(result.items).toHaveLength(1);
    const item = result.items[0];

    // approvalRequests must be an array (LIST), not a map
    const ar = item.approvalRequests as Array<Record<string, unknown>>;
    expect(Array.isArray(ar)).toBe(true);
    expect(ar).toHaveLength(1);
    expect(ar[0].nodeId).toBe("node-a");
    expect(ar[0].requestType).toBe("approval_required");

    // resumeToken must be stripped
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain("resumeToken");
    expect(serialised).not.toContain("secret-resume-tok");
  });

  test("startExecution return has no raw approvalRequests map (fresh execution has none)", async () => {
    const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
    ddbMock.on(GetCommand).resolves({
      Item: {
        workflowId: "wf-1",
        orgId: "org-1",
        status: "PUBLISHED",
        definition: JSON.stringify({
          nodes: [{ id: "n1", agentId: "a1", type: "agent" }],
          edges: [],
        }),
      },
    });
    ddbMock.on(PutCommand).resolves({});

    const result = await invoke<Record<string, unknown>>(
      makeEvent(
        "startExecution",
        { workflowId: "wf-1" },
        { groups: ["admin"], org: "org-1" },
      ),
    );

    // Fresh execution: no approvalRequests key at all (or undefined)
    expect(result.approvalRequests).toBeUndefined();
    // No resumeToken leak
    expect(JSON.stringify(result)).not.toContain("resumeToken");
  });

  test("cancelExecution normalises approvalRequests on its return", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { ...MAP_SHAPED_EXECUTION, status: "running" },
    });
    ddbMock.on(UpdateCommand).resolves({
      Attributes: {
        ...MAP_SHAPED_EXECUTION,
        status: "cancelled",
      },
    });

    const result = await invoke<Record<string, unknown>>(
      makeEvent(
        "cancelExecution",
        { executionId: "exec-map" },
        { groups: ["admin"], org: "org-1" },
      ),
    );

    const ar = result.approvalRequests as Array<Record<string, unknown>>;
    expect(Array.isArray(ar)).toBe(true);
    expect(ar[0].nodeId).toBe("node-a");
    expect(JSON.stringify(result)).not.toContain("resumeToken");
  });

  test("resumeExecution normalises approvalRequests on its return", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { ...MAP_SHAPED_EXECUTION },
    });

    const result = await invoke<Record<string, unknown>>(
      makeEvent(
        "resumeExecution",
        { executionId: "exec-map" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    const ar = result.approvalRequests as Array<Record<string, unknown>>;
    expect(Array.isArray(ar)).toBe(true);
    expect(ar[0].nodeId).toBe("node-a");
    expect(JSON.stringify(result)).not.toContain("resumeToken");
  });

  test("stripResumeTokens is idempotent: already-array input returns array without resumeToken", async () => {
    // Simulate an item whose approvalRequests is already an array
    // (e.g. if a double-transform occurred). The mapper must not break.
    const alreadyArrayExec = {
      ...MAP_SHAPED_EXECUTION,
      approvalRequests: [
        {
          nodeId: "node-a",
          requestType: "approval_required",
          resumeToken: "leftover-token",
        },
      ],
    };
    ddbMock.on(GetCommand).resolves({ Item: alreadyArrayExec });

    const result = await invoke<Record<string, unknown>>(
      makeEvent(
        "getExecution",
        { executionId: "exec-map" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    const ar = result.approvalRequests as Array<Record<string, unknown>>;
    expect(Array.isArray(ar)).toBe(true);
    expect(ar).toHaveLength(1);
    expect(ar[0].nodeId).toBe("node-a");
    expect(JSON.stringify(result)).not.toContain("resumeToken");
    expect(JSON.stringify(result)).not.toContain("leftover-token");
  });
});

// ─── Contract: no code path returns raw result.Items ─────────────

describe("contract: no code path returns raw DynamoDB Items", () => {
  test("execution-resolver.ts never returns result.Items without mapping", async () => {
    // Grep-style structural assertion: read the source and verify that
    // every reference to result.Items (or .Items) flows through toApiExecution.
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../lambda/execution-resolver.ts"),
      "utf-8",
    );

    // Find all lines that reference .Items (QueryCommand/ScanCommand results).
    // Each must flow through toApiExecution or be in a safe pattern.
    const itemsLines = src
      .split("\n")
      .filter(
        (line: string) => /\.Items/.test(line) && !line.trim().startsWith("//"),
      );

    // Every .Items reference should be mapped through toApiExecution
    for (const line of itemsLines) {
      const trimmed = line.trim();
      // Allowed: `.map((item) => toApiExecution(...)` or `(result.Items || []).map`
      // Disallowed: `items: result.Items` (raw return)
      expect(trimmed).not.toMatch(/^\s*items:\s*result\.Items/);
    }
  });
});

// ─── Single-writer contract: API delegates decision write to step runner ───

describe("single-writer contract: approve/deny never write decision to DDB", () => {
  beforeEach(() => {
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
    __resetColdStartForTest();
  });

  test("approveExecution issues no UpdateCommand on approvalRequests", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

    await invoke(
      makeEvent(
        "approveExecution",
        { executionId: "exec-1", nodeId: "node-a" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    const updateCalls = ddbMock.commandCalls(UpdateCommand);
    expect(updateCalls).toHaveLength(0);
  });

  test("denyExecution issues no UpdateCommand on approvalRequests", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

    await invoke(
      makeEvent(
        "denyExecution",
        { executionId: "exec-1", nodeId: "node-a", reason: "no" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    const updateCalls = ddbMock.commandCalls(UpdateCommand);
    expect(updateCalls).toHaveLength(0);
  });

  test("approveExecution emits execution.resume.requested event", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

    await invoke(
      makeEvent(
        "approveExecution",
        { executionId: "exec-1", nodeId: "node-a" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
    const resumeEvent = entries.find(
      (e) => e.DetailType === "execution.resume.requested",
    );
    expect(resumeEvent).toBeDefined();
    const detail = JSON.parse(resumeEvent!.Detail!);
    expect(detail.approval_decision.decision).toBe("approved");
  });

  test("denyExecution emits execution.resume.requested event", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

    await invoke(
      makeEvent(
        "denyExecution",
        { executionId: "exec-1", nodeId: "node-a", reason: "risky" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
    const resumeEvent = entries.find(
      (e) => e.DetailType === "execution.resume.requested",
    );
    expect(resumeEvent).toBeDefined();
    const detail = JSON.parse(resumeEvent!.Detail!);
    expect(detail.approval_decision.decision).toBe("denied");
    expect(detail.approval_decision.reason).toBe("risky");
  });

  test("already-decided request returns error when node is no longer awaiting", async () => {
    const alreadyDecided = {
      ...EXECUTION_AWAITING,
      nodeResults: {
        "node-a": {
          nodeId: "node-a",
          agentId: "agent-1",
          status: "pending",
          retryCount: 0,
        },
      },
      approvalRequests: {
        "node-a": {
          ...EXECUTION_AWAITING.approvalRequests["node-a"],
          decision: "approved",
          decidedBy: "other-user",
          decidedAt: "2026-10-05T01:00:00Z",
        },
      },
    };
    ddbMock.on(GetCommand).resolves({ Item: alreadyDecided });

    await expect(
      invoke(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "node-a" },
          { groups: ["architect"], org: "org-1" },
        ),
      ),
    ).rejects.toThrow("already approved");
  });

  test("approveExecution writes audit record", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    await invoke(
      makeEvent(
        "approveExecution",
        { executionId: "exec-1", nodeId: "node-a" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    const auditCalls = logSpy.mock.calls.filter((call) => {
      try {
        const parsed = JSON.parse(call[0] as string);
        return parsed.auditType === "approval_decision";
      } catch {
        return false;
      }
    });

    expect(auditCalls.length).toBeGreaterThanOrEqual(1);
    const auditRecord = JSON.parse(auditCalls[0][0] as string);
    expect(auditRecord.decision).toBe("approved");
    expect(auditRecord.decidedBy).toBe("user-123");
    expect(auditRecord.executionId).toBe("exec-1");
    expect(auditRecord.nodeId).toBe("node-a");

    logSpy.mockRestore();
  });

  test("returned execution has request still undecided", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

    const result = await invoke<Record<string, unknown>>(
      makeEvent(
        "approveExecution",
        { executionId: "exec-1", nodeId: "node-a" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    // approvalRequests should still show decision: null (undecided)
    const ar = result.approvalRequests as Array<Record<string, unknown>>;
    expect(Array.isArray(ar)).toBe(true);
    expect(ar[0].decision).toBeNull();
  });
});

// ─── Pre-check fix: re-emit for parked nodes with pre-stamped decision ───

describe("approve/deny pre-check — stamped decision + node status", () => {
  beforeEach(() => {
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
    __resetColdStartForTest();
  });

  // --- approveExecution ---

  test("approve: stamped 'approved' + node still awaiting_approval → event emitted (idempotent)", async () => {
    const exec = {
      ...EXECUTION_AWAITING,
      approvalRequests: {
        "node-a": {
          ...EXECUTION_AWAITING.approvalRequests["node-a"],
          decision: "approved",
        },
      },
    };
    ddbMock.on(GetCommand).resolves({ Item: exec });

    const result = await invoke<Record<string, unknown>>(
      makeEvent(
        "approveExecution",
        { executionId: "exec-1", nodeId: "node-a" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    expect(result.executionId).toBe("exec-1");

    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
    const resumeEvent = entries.find(
      (e) => e.DetailType === "execution.resume.requested",
    );
    expect(resumeEvent).toBeDefined();

    const detail = JSON.parse(resumeEvent!.Detail!);
    expect(detail.approval_decision.decision).toBe("approved");
    expect(detail.approval_decision.node_id).toBe("node-a");
  });

  test("approve: stamped 'denied' (opposite) + node still awaiting → error", async () => {
    const exec = {
      ...EXECUTION_AWAITING,
      approvalRequests: {
        "node-a": {
          ...EXECUTION_AWAITING.approvalRequests["node-a"],
          decision: "denied",
        },
      },
    };
    ddbMock.on(GetCommand).resolves({ Item: exec });

    await expect(
      invoke(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "node-a" },
          { groups: ["architect"], org: "org-1" },
        ),
      ),
    ).rejects.toThrow("already denied");
  });

  test("approve: node already pending (not awaiting_approval) → error", async () => {
    const exec = {
      ...EXECUTION_AWAITING,
      nodeResults: {
        "node-a": {
          nodeId: "node-a",
          agentId: "agent-1",
          status: "pending",
          retryCount: 0,
        },
      },
      approvalRequests: {
        "node-a": {
          ...EXECUTION_AWAITING.approvalRequests["node-a"],
          decision: "approved",
        },
      },
    };
    ddbMock.on(GetCommand).resolves({ Item: exec });

    await expect(
      invoke(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "node-a" },
          { groups: ["architect"], org: "org-1" },
        ),
      ),
    ).rejects.toThrow("already approved");
  });

  test("approve: node already completed → error", async () => {
    const exec = {
      ...EXECUTION_AWAITING,
      nodeResults: {
        "node-a": {
          nodeId: "node-a",
          agentId: "agent-1",
          status: "completed",
          retryCount: 0,
        },
      },
      approvalRequests: {
        "node-a": {
          ...EXECUTION_AWAITING.approvalRequests["node-a"],
          decision: "approved",
        },
      },
    };
    ddbMock.on(GetCommand).resolves({ Item: exec });

    await expect(
      invoke(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "node-a" },
          { groups: ["architect"], org: "org-1" },
        ),
      ),
    ).rejects.toThrow("already approved");
  });

  test("approve: clean (no stamped decision) + awaiting → event emitted", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

    const result = await invoke<Record<string, unknown>>(
      makeEvent(
        "approveExecution",
        { executionId: "exec-1", nodeId: "node-a" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    expect(result.executionId).toBe("exec-1");

    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
    const resumeEvent = entries.find(
      (e) => e.DetailType === "execution.resume.requested",
    );
    expect(resumeEvent).toBeDefined();
  });

  // --- denyExecution ---

  test("deny: stamped 'denied' + node still awaiting_approval → event emitted (idempotent)", async () => {
    const exec = {
      ...EXECUTION_AWAITING,
      approvalRequests: {
        "node-a": {
          ...EXECUTION_AWAITING.approvalRequests["node-a"],
          decision: "denied",
        },
      },
    };
    ddbMock.on(GetCommand).resolves({ Item: exec });

    const result = await invoke<Record<string, unknown>>(
      makeEvent(
        "denyExecution",
        { executionId: "exec-1", nodeId: "node-a", reason: "risky" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    expect(result.executionId).toBe("exec-1");

    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
    const resumeEvent = entries.find(
      (e) => e.DetailType === "execution.resume.requested",
    );
    expect(resumeEvent).toBeDefined();

    const detail = JSON.parse(resumeEvent!.Detail!);
    expect(detail.approval_decision.decision).toBe("denied");
  });

  test("deny: stamped 'approved' (opposite) + node still awaiting → error", async () => {
    const exec = {
      ...EXECUTION_AWAITING,
      approvalRequests: {
        "node-a": {
          ...EXECUTION_AWAITING.approvalRequests["node-a"],
          decision: "approved",
        },
      },
    };
    ddbMock.on(GetCommand).resolves({ Item: exec });

    await expect(
      invoke(
        makeEvent(
          "denyExecution",
          { executionId: "exec-1", nodeId: "node-a", reason: "risky" },
          { groups: ["architect"], org: "org-1" },
        ),
      ),
    ).rejects.toThrow("already approved");
  });

  test("deny: node already pending (not awaiting_approval) → error", async () => {
    const exec = {
      ...EXECUTION_AWAITING,
      nodeResults: {
        "node-a": {
          nodeId: "node-a",
          agentId: "agent-1",
          status: "pending",
          retryCount: 0,
        },
      },
      approvalRequests: {
        "node-a": {
          ...EXECUTION_AWAITING.approvalRequests["node-a"],
          decision: "denied",
        },
      },
    };
    ddbMock.on(GetCommand).resolves({ Item: exec });

    await expect(
      invoke(
        makeEvent(
          "denyExecution",
          { executionId: "exec-1", nodeId: "node-a", reason: "risky" },
          { groups: ["architect"], org: "org-1" },
        ),
      ),
    ).rejects.toThrow("already denied");
  });

  test("deny: clean (no stamped decision) + awaiting → event emitted", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { ...EXECUTION_AWAITING } });

    const result = await invoke<Record<string, unknown>>(
      makeEvent(
        "denyExecution",
        { executionId: "exec-1", nodeId: "node-a", reason: "no" },
        { groups: ["architect"], org: "org-1" },
      ),
    );

    expect(result.executionId).toBe("exec-1");

    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    const entries = ebCalls.flatMap((c) => c.args[0].input.Entries ?? []);
    const resumeEvent = entries.find(
      (e) => e.DetailType === "execution.resume.requested",
    );
    expect(resumeEvent).toBeDefined();
  });
});

// ─── Continuum 01a2484c4c7f: approve is refused after expiresAt ──────────
describe("approveExecution refuses an expired approval request (CIT-631)", () => {
  const PAST = "2020-01-01T00:00:00Z";
  const FUTURE = "2099-01-01T00:00:00Z";

  beforeEach(() => {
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
    __resetColdStartForTest();
  });

  function withExpiry(expiresAt: string | null | undefined) {
    const request: Record<string, unknown> = {
      ...EXECUTION_AWAITING.approvalRequests["node-a"],
    };
    if (expiresAt === undefined) delete request.expiresAt;
    else request.expiresAt = expiresAt;
    return {
      ...EXECUTION_AWAITING,
      approvalRequests: { "node-a": request },
    };
  }

  function approve() {
    return invoke(
      makeEvent(
        "approveExecution",
        { executionId: "exec-1", nodeId: "node-a" },
        { groups: ["architect"], org: "org-1" },
      ),
    );
  }

  function resumeEvents() {
    return ebMock
      .commandCalls(PutEventsCommand)
      .flatMap((c) => c.args[0].input.Entries ?? [])
      .filter((e) => e.DetailType === "execution.resume.requested");
  }

  test("an expired node request is refused and no resume event is emitted", async () => {
    ddbMock.on(GetCommand).resolves({ Item: withExpiry(PAST) });

    await expect(approve()).rejects.toThrow(/expired/);
    expect(resumeEvents()).toHaveLength(0);
  });

  test("an unexpired node request is accepted", async () => {
    ddbMock.on(GetCommand).resolves({ Item: withExpiry(FUTURE) });

    await approve();
    expect(resumeEvents()).toHaveLength(1);
  });

  test("a node request without expiresAt is accepted", async () => {
    ddbMock.on(GetCommand).resolves({ Item: withExpiry(undefined) });

    await approve();
    expect(resumeEvents()).toHaveLength(1);
  });

  test("a node request with a null expiresAt is accepted", async () => {
    ddbMock.on(GetCommand).resolves({ Item: withExpiry(null) });

    await approve();
    expect(resumeEvents()).toHaveLength(1);
  });

  test("an unparseable expiresAt is not treated as expired", async () => {
    ddbMock.on(GetCommand).resolves({ Item: withExpiry("not-a-date") });

    await approve();
    expect(resumeEvents()).toHaveLength(1);
  });

  test("denyExecution stays allowed after the request expired", async () => {
    ddbMock.on(GetCommand).resolves({ Item: withExpiry(PAST) });

    await invoke(
      makeEvent(
        "denyExecution",
        { executionId: "exec-1", nodeId: "node-a", reason: "too late" },
        { groups: ["architect"], org: "org-1" },
      ),
    );
    expect(resumeEvents()).toHaveLength(1);
  });

  test("an expired __execution__ request is refused", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        ...EXECUTION_AWAITING,
        approvalRequests: {
          __execution__: {
            ...EXECUTION_AWAITING.approvalRequests["node-a"],
            expiresAt: PAST,
            scope: "execution",
            nodeIds: ["node-a"],
          },
        },
      },
    });

    await expect(
      invoke(
        makeEvent(
          "approveExecution",
          { executionId: "exec-1", nodeId: "__execution__" },
          { groups: ["architect"], org: "org-1" },
        ),
      ),
    ).rejects.toThrow(/expired/);
    expect(resumeEvents()).toHaveLength(0);
  });
});
