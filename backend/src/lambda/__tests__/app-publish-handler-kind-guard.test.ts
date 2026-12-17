/**
 * CIT-856 (remainder of CIT-854, Continuum round 15 decision aa827c4e Q3 A):
 * publishApp and unpublishApp read the app's registry record and gate on its
 * manifest `access` map. Agents, apps and tools share the registry's `agent`
 * record type and recordId space, and an agent record's manifest is
 * caller-written (publishAgentManifest, importAgent), so a manifest that
 * names the caller an owner must not make an agent or tool record
 * publishable. Both handlers refuse a record that is not an app, before the
 * owner gate and before any provisioning, key, IAM, event or status write.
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
import { mockClient } from "aws-sdk-client-mock";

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
const APP_ORG = "org-1";

const FORGED_ID = APP_ID;

function seedNonApp(kind: "agent" | "tool"): void {
  seedMockRegistry("agent", FORGED_ID, {
    name: "Not An App",
    description: "A record of another kind",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      citadelKind: kind,
      orgId: APP_ORG,
      manifest: {
        orgId: APP_ORG,
        createdBy: OWNER_ID,
        access: {
          [OWNER_ID]: {
            role: "owner",
            grantedAt: "2024-01-01T00:00:00Z",
            grantedBy: "system",
          },
        },
        version: 1,
        status: "ACTIVE",
        workflowIds: ["wf-1"],
        agentBindings: [{ agentId: "agent-gate-1", status: "READY" }],
      },
    }),
  });
  // The binding the record's manifest names, so that without the kind guard
  // the publish path would run to the end.
  seedMockRegistry("agent", "agent-gate-1", {
    name: "agent-gate-1",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      orgId: APP_ORG,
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

function apiGwProvisioningCallCount(): number {
  return apiGwMock.commandCalls(CreateApiCommand).length;
}
function apiGwDeleteCallCount(): number {
  return apiGwMock.commandCalls(DeleteApiCommand).length;
}
function apiKeyPutCallCount(): number {
  return ddbMock
    .commandCalls(PutCommand)
    .filter((c) =>
      String(c.args[0].input.Item?.sortId ?? "").startsWith("APIKEY#"),
    ).length;
}
function statusUpdateCallCount(): number {
  return ddbMock.commandCalls(UpdateCommand).length;
}
function eventBridgePublishCount(): number {
  return ebMock.commandCalls(PutEventsCommand).length;
}

let ensureRoleSpy: jest.SpyInstance;
let deleteRoleSpy: jest.SpyInstance;

function expectZeroSideEffects() {
  expect(apiGwProvisioningCallCount()).toBe(0);
  expect(apiGwDeleteCallCount()).toBe(0);
  expect(apiKeyPutCallCount()).toBe(0);
  expect(statusUpdateCallCount()).toBe(0);
  expect(eventBridgePublishCount()).toBe(0);
  expect(ensureRoleSpy).not.toHaveBeenCalled();
  expect(deleteRoleSpy).not.toHaveBeenCalled();
}

// The governance-ledger audit row (see *-ledger-audit tests) is stubbed here
// so this suite stays focused on its own behaviour.
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

describe("app-publish-handler — kind guard (CIT-856)", () => {
  beforeEach(() => {
    resetMockRegistry();
    setupDefaultAwsMocks();
    apiKeyHash.__resetApiKeyPepperCacheForTest();
    jest.spyOn(apiKeyHash, "getApiKeyPepper").mockResolvedValue(TEST_PEPPER);
    ensureRoleSpy = jest
      .spyOn(PolicyManager.prototype, "ensureRole")
      .mockResolvedValue(undefined as never);
    deleteRoleSpy = jest
      .spyOn(PolicyManager.prototype, "deleteRole")
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(PolicyManager.prototype, "getAccountContext")
      .mockResolvedValue({ accountId: "123456789012" } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe.each(["publishApp", "unpublishApp"] as const)("%s", (field) => {
    test.each(["agent", "tool"] as const)(
      "refuses a %s record whose manifest names the caller an owner, with ZERO side effects",
      async (kind) => {
        seedNonApp(kind);
        const event = makeEvent(field, { userId: OWNER_ID, orgId: APP_ORG });

        await expect(handler(event)).rejects.toThrow(/App not found/);
        expectZeroSideEffects();
      },
    );

    test("refuses a platform admin on a record that is not an app", async () => {
      seedNonApp("agent");
      const event = makeEvent(field, {
        userId: "admin-1",
        orgId: APP_ORG,
        groups: ["admin"],
      });

      await expect(handler(event)).rejects.toThrow(/App not found/);
      expectZeroSideEffects();
    });
  });
});
