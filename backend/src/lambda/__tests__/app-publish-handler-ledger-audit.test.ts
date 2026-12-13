/**
 * Ledger audit row for publishApp (scope 'app-publish-approval').
 *
 *   - written AFTER the publish succeeded (status PUBLISHED, key minted) and
 *     before the response; tenant = the app's org, decidedBy = the caller
 *   - FAIL-CLOSED: a LedgerWriteError fails the mutation
 *   - refused publishes and idempotent already-PUBLISHED re-calls write nothing
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.ENVIRONMENT = "test";
process.env.AUTHORIZER_FUNCTION_ARN =
  "arn:aws:lambda:us-east-1:123456789012:function:test-authorizer";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AWS_REGION = "us-east-1";

import {
  ApiGatewayV2Client,
  CreateApiCommand,
  CreateStageCommand,
  CreateIntegrationCommand,
  CreateAuthorizerCommand,
  CreateRouteCommand,
  DeleteApiCommand,
} from "@aws-sdk/client-apigatewayv2";
import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  DescribeLogGroupsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  UpdateCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";

import {
  seedMockRegistry,
  resetMockRegistry,
} from "./fixtures/registry-service-mock";
import * as apiKeyHash from "../../utils/api-key-hash";
import { PolicyManager } from "../../utils/policy-manager";

const apiGwMock = mockClient(ApiGatewayV2Client);
const cwLogsMock = mockClient(CloudWatchLogsClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const ssmMock = mockClient(SSMClient);

jest.mock("../../services/registry-service", () => {
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  const actual = jest.requireActual("../../services/registry-service");
  return {
    RegistryService: jest
      .fn()
      .mockImplementation(() => getMockRegistryService()),
    TypeMismatchError: actual.TypeMismatchError,
    RegistryLifecycleError: actual.RegistryLifecycleError,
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

import { handler } from "../app-publish-handler";

const TEST_PEPPER = "e".repeat(64);

const APP_ID = "app-1";
const OWNER_ID = "owner-user";
const ATTACKER_ID = "attacker-user";
const APP_ORG = "org-1";
const OTHER_ORG = "org-2";

function seedApp(
  opts: {
    status?: string;
    orgId?: string | null;
    access?: Record<
      string,
      { role: string; grantedAt: string; grantedBy: string }
    > | null;
    createdBy?: string | null;
  } = {},
) {
  const manifest: Record<string, unknown> = {
    orgId: opts.orgId === undefined ? APP_ORG : opts.orgId,
    version: 1,
    status: opts.status ?? "ACTIVE",
    workflowIds: ["wf-1"],
    agentBindings: [{ agentId: "agent-gate-1", status: "READY" }],
    permissions: [],
    configSchema: null,
    configValues: null,
    authConfig: null,
    routingConfig: null,
  };
  if (opts.createdBy !== null) {
    manifest.createdBy = opts.createdBy ?? OWNER_ID;
  }
  manifest.access =
    opts.access !== undefined
      ? opts.access
      : {
          [OWNER_ID]: {
            role: "owner",
            grantedAt: "2024-01-01T00:00:00Z",
            grantedBy: "system",
          },
        };

  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      manifest,
    }),
  });

  // Publish re-runs the bind-time guard (CIT-486) for every binding: the bound
  // agent must be an agent record in the app's organisation.
  seedMockRegistry("agent", "agent-gate-1", {
    name: "agent-gate-1",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      orgId: typeof manifest.orgId === "string" ? manifest.orgId : APP_ORG,
    }),
  });
}

function makeEvent(
  fieldName: "publishApp" | "unpublishApp",
  opts: { userId?: string; orgId?: string; groups?: string[] } = {},
) {
  const claims: Record<string, unknown> = {};
  if (opts.userId !== undefined) claims.sub = opts.userId;
  if (opts.orgId !== undefined) claims["custom:organization"] = opts.orgId;
  if (opts.groups !== undefined) claims["cognito:groups"] = opts.groups;
  return {
    info: { fieldName },
    arguments: { appId: APP_ID },
    identity:
      opts.userId !== undefined ? { sub: opts.userId, claims } : { claims: {} },
  };
}

function setupDefaultAwsMocks() {
  apiGwMock.reset();
  cwLogsMock.reset();
  ddbMock.reset();
  ebMock.reset();

  apiGwMock.on(CreateApiCommand).resolves({ ApiId: "api-123" });
  apiGwMock.on(CreateStageCommand).resolves({});
  apiGwMock.on(CreateIntegrationCommand).resolves({ IntegrationId: "int-1" });
  apiGwMock.on(CreateAuthorizerCommand).resolves({ AuthorizerId: "auth-1" });
  apiGwMock.on(CreateRouteCommand).resolves({});
  apiGwMock.on(DeleteApiCommand).resolves({});

  cwLogsMock.on(CreateLogGroupCommand).resolves({});
  cwLogsMock.on(DescribeLogGroupsCommand).resolves({
    logGroups: [
      {
        logGroupName: "/aws/apigateway/citadel-app-app-1-test",
        arn: "arn:aws:logs:us-east-1:123456789012:log-group:test:*",
      },
    ],
  });

  ddbMock.on(QueryCommand).resolves({
    Items: [
      {
        appId: APP_ID,
        sortId: "METADATA",
        groupId: `APP#${APP_ID}`,
        name: "Test App",
        status: "ACTIVE",
        workflowIds: ["wf-1"],
        orgId: APP_ORG,
        version: 1,
      },
    ],
  });
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(PutCommand).resolves({});

  ebMock.on(PutEventsCommand).resolves({ Entries: [] });
}

function statusUpdateCallCount(): number {
  return ddbMock.commandCalls(UpdateCommand).length;
}
function eventBridgePublishCount(): number {
  return ebMock.commandCalls(PutEventsCommand).length;
}

const mockWriteAuditRow = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
}));
import { LedgerWriteError } from "../../utils/governance-ledger-writer";

describe("app-publish-handler — app-publish-approval ledger audit row", () => {
  beforeEach(() => {
    resetMockRegistry();
    setupDefaultAwsMocks();
    mockWriteAuditRow.mockReset();
    mockWriteAuditRow.mockResolvedValue("finding-1");
    apiKeyHash.__resetApiKeyPepperCacheForTest();
    jest.spyOn(apiKeyHash, "getApiKeyPepper").mockResolvedValue(TEST_PEPPER);
    jest
      .spyOn(PolicyManager.prototype, "ensureRole")
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(PolicyManager.prototype, "deleteRole")
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(PolicyManager.prototype, "getAccountContext")
      .mockResolvedValue({ accountId: "123456789012" } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("a successful publish writes a permit row for the app's org, decided by the caller", async () => {
    seedApp({ status: "ACTIVE" });

    const result = await handler(
      makeEvent("publishApp", { userId: OWNER_ID, orgId: APP_ORG }),
    );

    expect(result.apiKey).toBeTruthy();
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
    expect(mockWriteAuditRow).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "app-publish-approval",
        decision: "permit",
        targetAgent: APP_ID,
        orgId: APP_ORG,
        decidedBy: OWNER_ID,
      }),
    );
  });

  test("an admin publishing from another org stamps the APP's org, not the admin's (role-gate mode shadow: strict refuses it, CIT-657 PR 6)", async () => {
    process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
    __resetRoleGateModeForTest();
    ssmMock.reset();
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: "shadow" } });
    seedApp({ status: "ACTIVE", access: {}, createdBy: null });

    await handler(
      makeEvent("publishApp", {
        userId: ATTACKER_ID,
        orgId: OTHER_ORG,
        groups: ["admin"],
      }),
    );

    expect(mockWriteAuditRow.mock.calls[0][0].orgId).toBe(APP_ORG);
    delete process.env.ROLE_GATE_PARAMETER;
    __resetRoleGateModeForTest();
  });

  test("strict: an admin of another org is refused before any ledger row (CIT-657 PR 6)", async () => {
    process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
    __resetRoleGateModeForTest();
    ssmMock.reset();
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: "strict" } });
    seedApp({ status: "ACTIVE", access: {}, createdBy: null });

    await expect(
      handler(
        makeEvent("publishApp", {
          userId: ATTACKER_ID,
          orgId: OTHER_ORG,
          groups: ["admin"],
        }),
      ),
    ).rejects.toThrow("Access denied: requires owner role");

    expect(mockWriteAuditRow).not.toHaveBeenCalled();
    delete process.env.ROLE_GATE_PARAMETER;
    __resetRoleGateModeForTest();
  });

  test("the row is written only after the status update and event emission", async () => {
    seedApp({ status: "ACTIVE" });
    mockWriteAuditRow.mockImplementation(async () => {
      expect(statusUpdateCallCount()).toBeGreaterThanOrEqual(1);
      expect(eventBridgePublishCount()).toBeGreaterThanOrEqual(1);
      return "finding-1";
    });

    await handler(
      makeEvent("publishApp", { userId: OWNER_ID, orgId: APP_ORG }),
    );

    expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
  });

  test("fails the mutation, with the ledger error, when the ledger write fails (fail-closed)", async () => {
    seedApp({ status: "ACTIVE" });
    mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

    await expect(
      handler(makeEvent("publishApp", { userId: OWNER_ID, orgId: APP_ORG })),
    ).rejects.toThrow(/ledger down/);
  });

  test("a refused (cross-org) publish writes no row", async () => {
    seedApp({ status: "ACTIVE" });

    await expect(
      handler(
        makeEvent("publishApp", { userId: ATTACKER_ID, orgId: OTHER_ORG }),
      ),
    ).rejects.toThrow(/Access denied/i);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  test("an idempotent re-publish of an already PUBLISHED app writes no second row", async () => {
    seedApp({ status: "PUBLISHED" });
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          appId: APP_ID,
          sortId: "METADATA",
          groupId: `APP#${APP_ID}`,
          name: "Test App",
          status: "PUBLISHED",
          workflowIds: ["wf-1"],
          orgId: APP_ORG,
          version: 1,
        },
      ],
    });

    await handler(
      makeEvent("publishApp", { userId: OWNER_ID, orgId: APP_ORG }),
    );

    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });
});
