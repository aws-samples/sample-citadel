/**
 * CIT-721 (Continuum 01a252987344, decision 8c1964d5, option A):
 * bindWorkflowToApp checked only the caller's role on the APP. Binding sets
 * workflow.appId, and the workflow write gate then judges the workflow by the
 * app ACL (editor on the app) instead of `registry:update`. Any member who
 * can create an app could therefore capture an architect's org-level
 * workflow and, once the role gate is strict, update, delete, publish and run
 * it, while the architect was locked out.
 *
 * Rule pinned here: a caller may move a workflow under an ACL only if they
 * could already write it under its current one. For a workflow with no app,
 * that is the same staged `registry:update` check updateWorkflow applies
 * (utils/write-gate.ts): strict refuses, shadow logs `role_gate_denied` and
 * proceeds. A workflow already bound (to this app or another) is not checked
 * here; the binding service's idempotency and 1:1 rules decide. Unbind is a
 * downgrade, not an escalation, and stays ungated.
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.ORGANIZATIONS_TABLE = "citadel-orgs-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AWS_REGION = "us-east-1";
delete process.env.AUTHORITY_UNITS_TABLE;

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ssmMock = mockClient(SSMClient);

import {
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";

const ddbMock = mockClient(DynamoDBDocumentClient);
const cwMock = mockClient(CloudWatchClient);

import {
  seedMockRegistry,
  resetMockRegistry,
  getUpdateResourceCallCount,
} from "./fixtures/registry-service-mock";

jest.mock("../../services/registry-service", () => {
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  const actual = jest.requireActual("../../services/registry-service");
  return {
    RegistryService: jest
      .fn()
      .mockImplementation(() => getMockRegistryService()),
    getRegistryService: jest.fn(() => getMockRegistryService()),
    _resetRegistryService: jest.fn(),
    isRegistryEnabled: jest.fn(() => true),
    TypeMismatchError: actual.TypeMismatchError,
    RegistryLifecycleError: actual.RegistryLifecycleError,
    decideRecord: actual.decideRecord,
    DECISION_STATUSES: actual.DECISION_STATUSES,
  };
});

jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({
  CognitoIdentityProviderClient: jest.fn().mockImplementation(() => ({
    send: jest
      .fn()
      .mockRejectedValue(new Error("Cognito not reachable in test")),
  })),
  AdminGetUserCommand: jest.fn(),
}));

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue(undefined),
}));

// The live role is covered by utils/__tests__/write-gate-live-role.test.ts;
// here the caller's role is the one in the token.
jest.mock("../../utils/live-membership-mode", () => ({
  getLiveMembershipMode: jest.fn().mockResolvedValue("permissive"),
}));

jest.mock("../../utils/emf", () => ({ emitMetrics: jest.fn() }));

import { handler } from "../registry-agent-record-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";
import { __resetWriteGateForTest } from "../../utils/write-gate";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const APP_ID = "app-1";
const WORKFLOW_ID = "wf-1";
const APP_ORG = "org-1";
const OWNER_ID = "owner-user";
const PARAM = "/citadel/authz/role-gate/test";

function makeEvent(
  fieldName: string,
  opts: { userId: string; orgId?: string; groups?: string[] },
) {
  const claims: Record<string, unknown> = { sub: opts.userId };
  claims["custom:organization"] = opts.orgId ?? APP_ORG;
  if (opts.groups !== undefined) claims["cognito:groups"] = opts.groups;
  return {
    info: { fieldName },
    arguments: { appId: APP_ID, workflowId: WORKFLOW_ID },
    identity: { sub: opts.userId, claims },
  } as unknown as HandlerEvent;
}

function seedApp(workflowIds: string[] = [], orgId: string = APP_ORG) {
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      manifest: {
        orgId,
        version: 1,
        status: "DRAFT",
        workflowIds,
        agentBindings: [],
        permissions: [],
        configSchema: null,
        configValues: null,
        authConfig: null,
        createdBy: OWNER_ID,
        access: {
          [OWNER_ID]: {
            role: "owner",
            grantedAt: "2024-01-01T00:00:00Z",
            grantedBy: "system",
          },
        },
        routingConfig: null,
      },
    }),
  });
}

let workflowRow: Record<string, unknown> | undefined;
let appMeta: Record<string, unknown>;
let appMetaOrg: string;

function setMode(value: string) {
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: value } });
}

beforeEach(() => {
  workflowRow = { workflowId: WORKFLOW_ID, orgId: APP_ORG, name: "Org WF" };
  appMeta = { workflowIds: [] };
  appMetaOrg = APP_ORG;
  resetMockRegistry();
  ebMock.reset();
  ddbMock.reset();
  cwMock.reset();
  ssmMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  ddbMock.on(TransactWriteCommand).resolves({});
  cwMock.on(PutMetricDataCommand).resolves({});
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === process.env.WORKFLOWS_TABLE) {
      return { Item: workflowRow };
    }
    if (input.TableName === process.env.APPS_TABLE) {
      return {
        Item: {
          appId: input.Key.appId,
          orgId: appMetaOrg,
          name: "Test App",
          ...appMeta,
        },
      };
    }
    return { Item: undefined };
  });
  process.env.ROLE_GATE_PARAMETER = PARAM;
  __resetRoleGateModeForTest();
  __resetWriteGateForTest();
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.ROLE_GATE_PARAMETER;
  jest.restoreAllMocks();
});

const bindCalls = () => ddbMock.commandCalls(TransactWriteCommand);

describe("bindWorkflowToApp: write permission on an org-level workflow (CIT-721)", () => {
  test("strict: a developer who owns the app cannot bind an org-level workflow; nothing is written", async () => {
    setMode("strict");
    seedApp();

    await expect(
      invokeHandler(
        makeEvent("bindWorkflowToApp", {
          userId: OWNER_ID,
          groups: ["developer"],
        }),
      ),
    ).rejects.toThrow(/registry:update permission required/);

    expect(bindCalls()).toHaveLength(0);
    expect(getUpdateResourceCallCount()).toBe(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("strict: a caller with no platform role is refused the same way", async () => {
    setMode("strict");
    seedApp();

    await expect(
      invokeHandler(
        makeEvent("bindWorkflowToApp", {
          userId: OWNER_ID,
          groups: ["guest"],
        }),
      ),
    ).rejects.toThrow(/registry:update permission required/);
    expect(bindCalls()).toHaveLength(0);
  });

  test.each(["architect", "admin"])(
    "strict: a %s may bind an org-level workflow",
    async (role) => {
      setMode("strict");
      seedApp();

      await expect(
        invokeHandler(
          makeEvent("bindWorkflowToApp", {
            userId: OWNER_ID,
            groups: [role],
          }),
        ),
      ).resolves.toBeDefined();

      expect(bindCalls()).toHaveLength(1);
      expect(getUpdateResourceCallCount()).toBe(1);
    },
  );

  test.each(["", "undefined"])(
    "strict: a workflow whose appId is %j counts as unbound and is gated",
    async (stored) => {
      setMode("strict");
      seedApp();
      workflowRow = { ...workflowRow, appId: stored };

      await expect(
        invokeHandler(
          makeEvent("bindWorkflowToApp", {
            userId: OWNER_ID,
            groups: ["developer"],
          }),
        ),
      ).rejects.toThrow(/registry:update permission required/);
      expect(bindCalls()).toHaveLength(0);
    },
  );

  test("shadow: a developer's bind proceeds and a role_gate_denied line names the workflow kind", async () => {
    setMode("shadow");
    seedApp();

    await expect(
      invokeHandler(
        makeEvent("bindWorkflowToApp", {
          userId: OWNER_ID,
          groups: ["developer"],
        }),
      ),
    ).resolves.toBeDefined();

    expect(bindCalls()).toHaveLength(1);
    const logged = (console.warn as jest.Mock).mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes("role_gate_denied"));
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0])).toMatchObject({
      kind: "workflow",
      field: "bindWorkflowToApp",
      reason: "missing_permission:registry:update",
      mode: "shadow",
    });
  });

  test("permissive: a developer's bind proceeds", async () => {
    setMode("permissive");
    seedApp();

    await expect(
      invokeHandler(
        makeEvent("bindWorkflowToApp", {
          userId: OWNER_ID,
          groups: ["developer"],
        }),
      ),
    ).resolves.toBeDefined();
    expect(bindCalls()).toHaveLength(1);
  });

  test("strict: a workflow already bound to this app is an idempotent no-op for a developer, with no role check", async () => {
    setMode("strict");
    seedApp([WORKFLOW_ID]);
    workflowRow = { ...workflowRow, appId: APP_ID };
    appMeta = { workflowIds: [WORKFLOW_ID] };

    await expect(
      invokeHandler(
        makeEvent("bindWorkflowToApp", {
          userId: OWNER_ID,
          groups: ["developer"],
        }),
      ),
    ).resolves.toBeDefined();

    expect(bindCalls()).toHaveLength(0);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    expect(console.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("role_gate_denied"),
    );
  });

  test("strict: a workflow bound to another app is refused by the 1:1 rule, not by a role error", async () => {
    setMode("strict");
    seedApp();
    workflowRow = { ...workflowRow, appId: "app-other" };

    await expect(
      invokeHandler(
        makeEvent("bindWorkflowToApp", {
          userId: OWNER_ID,
          groups: ["developer"],
        }),
      ),
    ).rejects.toThrow(/already bound to another app/);
    expect(bindCalls()).toHaveLength(0);
  });

  test("strict: a workflow in another organisation gets the binding service's refusal, not a role error (no existence oracle)", async () => {
    setMode("strict");
    seedApp();
    workflowRow = { ...workflowRow, orgId: "org-other" };

    const attempt = invokeHandler(
      makeEvent("bindWorkflowToApp", {
        userId: OWNER_ID,
        groups: ["developer"],
      }),
    );
    await expect(attempt).rejects.toThrow();
    await attempt.catch((err: Error) => {
      expect(err.message).not.toMatch(/registry:update/);
    });
    expect(bindCalls()).toHaveLength(0);
  });

  test("strict: a caller whose org claim differs from the app's org only by case is still refused (the check follows the app's org, as the binding service does)", async () => {
    setMode("strict");
    seedApp([], "Default");
    appMetaOrg = "Default";
    workflowRow = { workflowId: WORKFLOW_ID, orgId: "Default", name: "Org WF" };
    ddbMock
      .on(ScanCommand)
      .resolves({ Items: [{ orgId: "org-id-1", name: "Default" }] });

    await expect(
      invokeHandler(
        makeEvent("bindWorkflowToApp", {
          userId: OWNER_ID,
          orgId: "default",
          groups: ["developer"],
        }),
      ),
    ).rejects.toThrow(/registry:update permission required/);
    expect(bindCalls()).toHaveLength(0);
  });

  test("strict: the same case-only difference passes for an architect", async () => {
    setMode("strict");
    seedApp([], "Default");
    appMetaOrg = "Default";
    workflowRow = { workflowId: WORKFLOW_ID, orgId: "Default", name: "Org WF" };
    ddbMock
      .on(ScanCommand)
      .resolves({ Items: [{ orgId: "org-id-1", name: "Default" }] });

    await invokeHandler(
      makeEvent("bindWorkflowToApp", {
        userId: OWNER_ID,
        orgId: "default",
        groups: ["architect"],
      }),
    );
    expect(bindCalls()).toHaveLength(1);
  });

  test("strict: an unknown workflow gets the binding service's refusal, not a role error", async () => {
    setMode("strict");
    seedApp();
    workflowRow = undefined;

    await expect(
      invokeHandler(
        makeEvent("bindWorkflowToApp", {
          userId: OWNER_ID,
          groups: ["developer"],
        }),
      ),
    ).rejects.not.toThrow(/registry:update/);
    expect(bindCalls()).toHaveLength(0);
  });

  test("a failed workflow read fails closed: no bind is attempted", async () => {
    setMode("shadow");
    seedApp();
    ddbMock
      .on(GetCommand, { TableName: process.env.WORKFLOWS_TABLE })
      .rejects(new Error("ddb down"));

    await expect(
      invokeHandler(
        makeEvent("bindWorkflowToApp", {
          userId: OWNER_ID,
          groups: ["architect"],
        }),
      ),
    ).rejects.toThrow("ddb down");
    expect(bindCalls()).toHaveLength(0);
  });

  test("strict: a refused bind leaves the workflow unbound, so the next write is still judged by registry:update", async () => {
    setMode("strict");
    seedApp();
    const event = makeEvent("bindWorkflowToApp", {
      userId: OWNER_ID,
      groups: ["developer"],
    });

    await expect(invokeHandler(event)).rejects.toThrow(/registry:update/);
    await expect(invokeHandler(event)).rejects.toThrow(/registry:update/);
    expect(bindCalls()).toHaveLength(0);
  });

  test("unbindWorkflowFromApp stays ungated: a developer may unbind under strict", async () => {
    setMode("strict");
    seedApp([WORKFLOW_ID]);
    workflowRow = { ...workflowRow, appId: APP_ID };
    appMeta = { workflowIds: [WORKFLOW_ID] };

    await expect(
      invokeHandler(
        makeEvent("unbindWorkflowFromApp", {
          userId: OWNER_ID,
          groups: ["developer"],
        }),
      ),
    ).resolves.toBeDefined();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });
});
