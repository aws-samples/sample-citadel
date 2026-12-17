/**
 * Tests for the app's OWN registry-approval gate in publishApp
 * (app-publish-handler.ts, step 2b, CIT-481): the app's registry record must
 * be APPROVED before any provisioning, API key mint, or status write. The
 * gate is unconditional (independent of the governance enforcement mode) and
 * fails closed when the status is absent or unreadable.
 *
 * Synthetic ids only.
 */
process.env.REGISTRY_ID = "test-registry-id";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";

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

const mockGetGovernanceEnforce = jest.fn();
jest.mock("../../utils/governance-flag", () => ({
  __esModule: true,
  getGovernanceEnforce: mockGetGovernanceEnforce,
}));

import {
  ApiGatewayV2Client,
  CreateApiCommand,
  CreateStageCommand,
  CreateIntegrationCommand,
  CreateRouteCommand,
  CreateAuthorizerCommand,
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
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import {
  IAMClient,
  CreateRoleCommand,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  seedMockRegistry,
  resetMockRegistry,
} from "./fixtures/registry-service-mock";
import { publishApp, AppMetadata } from "../app-publish-handler";
import { PolicyManager } from "../../utils/policy-manager";
import * as apiKeyHash from "../../utils/api-key-hash";

const PUBLISH_OWNER_ID = "user-1";
const PUBLISH_APP_ORG = "org-1";

const OWNER_EVENT = {
  identity: {
    sub: PUBLISH_OWNER_ID,
    claims: { sub: PUBLISH_OWNER_ID, "custom:organization": PUBLISH_APP_ORG },
  },
};

function seedOwnerApp(
  appId: string = "app-1",
  manifestOverrides: Record<string, unknown> = {},
  recordStatus: string | null = "APPROVED",
) {
  seedMockRegistry("agent", appId, {
    name: "Test App",
    ...(recordStatus === null ? {} : { status: recordStatus }),
    customDescriptorContent: JSON.stringify({
      appId,
      manifest: {
        orgId: PUBLISH_APP_ORG,
        createdBy: PUBLISH_OWNER_ID,
        access: {},
        agentBindings: [{ agentId: "agent-1", status: "READY" }],
        ...manifestOverrides,
      },
    }),
  });
}

function makeMetadata(overrides: Partial<AppMetadata> = {}): AppMetadata {
  return {
    appId: "app-1",
    name: "Test App",
    status: "ACTIVE",
    workflowIds: ["wf-1"],
    orgId: "org-1",
    sortId: "METADATA",
    groupId: "APP#app-1",
    version: 1,
    ...overrides,
  };
}

const apiGwMock = mockClient(ApiGatewayV2Client);
const cwLogsMock = mockClient(CloudWatchLogsClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const stsMock = mockClient(STSClient);
const iamMock = mockClient(IAMClient);

const TEST_PEPPER = "e".repeat(64);

function setupDefaultMocks() {
  apiGwMock.reset();
  cwLogsMock.reset();
  ddbMock.reset();
  ebMock.reset();
  stsMock.reset();
  iamMock.reset();

  apiGwMock.on(CreateApiCommand).resolves({
    ApiId: "api-123",
    ApiEndpoint: "https://api-123.execute-api.us-east-1.amazonaws.com",
  });
  apiGwMock.on(CreateStageCommand).resolves({});
  apiGwMock.on(CreateIntegrationCommand).resolves({ IntegrationId: "int-456" });
  apiGwMock.on(CreateAuthorizerCommand).resolves({ AuthorizerId: "auth-789" });
  apiGwMock.on(CreateRouteCommand).resolves({});

  cwLogsMock.on(CreateLogGroupCommand).resolves({});
  cwLogsMock.on(DescribeLogGroupsCommand).resolves({
    logGroups: [
      {
        logGroupName: "/aws/apigateway/citadel-app-app-1-dev",
        arn: "arn:aws:logs:us-east-1:123456789012:log-group:/aws/apigateway/citadel-app-app-1-dev:*",
      },
    ],
  });

  ebMock.on(PutEventsCommand).resolves({});
  stsMock.on(GetCallerIdentityCommand).resolves({
    Account: "123456789012",
    Arn: "arn:aws:sts::123456789012:assumed-role/test-role/session",
  });
  iamMock.on(CreateRoleCommand).resolves({});
  iamMock.on(PutRolePolicyCommand).resolves({});
}

// The governance-ledger audit row (see *-ledger-audit tests) is stubbed here
// so this suite stays focused on its own behaviour.
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

describe("publishApp: app registry-approval gate (CIT-481)", () => {
  const mockPolicyManager = {
    getAccountContext: jest
      .fn()
      .mockResolvedValue({ accountId: "123456789012", region: "us-east-1" }),
    ensureRole: jest.fn().mockResolvedValue(undefined),
    deleteRole: jest.fn().mockResolvedValue(undefined),
  } as unknown as PolicyManager;

  let defaultDeps: Parameters<typeof publishApp>[3];

  beforeEach(() => {
    setupDefaultMocks();
    resetMockRegistry();
    // The bound agent is approved, so only the app's own status varies.
    seedMockRegistry("agent", "agent-1", {
      name: "agent-1",
      status: "APPROVED",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        orgId: PUBLISH_APP_ORG,
      }),
    });
    mockGetGovernanceEnforce.mockReset();
    mockGetGovernanceEnforce.mockResolvedValue("strict");
    jest.spyOn(apiKeyHash, "getApiKeyPepper").mockResolvedValue(TEST_PEPPER);
    ddbMock.on(QueryCommand).resolves({
      Items: [makeMetadata({ status: "DRAFT", workflowIds: [] })],
    });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
    defaultDeps = {
      docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      apiGwClient: new ApiGatewayV2Client({}),
      eventBridgeClient: new EventBridgeClient({}),
      policyManager: mockPolicyManager,
      appsTable: "citadel-apps-test",
      eventBusName: "citadel-agents-test",
      environment: "dev",
      authorizerFnArn: "arn:aws:lambda:us-east-1:123:function:auth",
      region: "us-east-1",
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function expectNothingProvisioned() {
    expect(apiGwMock.commandCalls(CreateApiCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    expect((mockPolicyManager.ensureRole as jest.Mock).mock.calls).toHaveLength(
      0,
    );
  }

  test.each(["DRAFT", "PENDING_APPROVAL", "REJECTED", "DEPRECATED", "ACTIVE"])(
    "app record in %s status is refused before any provisioning",
    async (status) => {
      seedOwnerApp("app-1", {}, status);

      await expect(
        publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps),
      ).rejects.toThrow(`not approved for publish (status: ${status})`);

      expectNothingProvisioned();
    },
  );

  test("the refusal tells the user to submit the app for review and have an administrator approve it", async () => {
    seedOwnerApp("app-1", {}, "DRAFT");

    await expect(
      publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps),
    ).rejects.toThrow(
      "App app-1 is not approved for publish (status: DRAFT). Submit it for review from the app page and have an administrator approve it, then publish.",
    );

    expectNothingProvisioned();
  });

  test.each(["permissive", "shadow"] as const)(
    "gate is unconditional: %s governance mode still refuses a DRAFT app",
    async (mode) => {
      mockGetGovernanceEnforce.mockResolvedValue(mode);
      seedOwnerApp("app-1", {}, "DRAFT");

      await expect(
        publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps),
      ).rejects.toThrow("not approved for publish");

      expectNothingProvisioned();
    },
  );

  test("fails closed when the app record carries no status", async () => {
    seedOwnerApp("app-1", {}, null);

    await expect(
      publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps),
    ).rejects.toThrow("status unavailable");

    expectNothingProvisioned();
  });

  test("fails closed when the app record status is not a string", async () => {
    seedOwnerApp("app-1", {}, 42 as unknown as string);

    await expect(
      publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps),
    ).rejects.toThrow("status unavailable");

    expectNothingProvisioned();
  });

  test("a refused publish logs ids and the status value only, never app content", async () => {
    seedOwnerApp("app-1", {}, "PENDING_APPROVAL");
    const errSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const warnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    await expect(
      publishApp("app-1", "user-1", OWNER_EVENT, defaultDeps),
    ).rejects.toThrow("not approved for publish");

    const logged = [...errSpy.mock.calls, ...warnSpy.mock.calls]
      .map((c) => JSON.stringify(c))
      .join("\n");
    expect(logged).toContain("app-1");
    expect(logged).toContain("PENDING_APPROVAL");
    expect(logged).not.toContain("Test App");
    expect(logged).not.toContain("customDescriptorContent");
  });

  test("an APPROVED app record publishes and returns the endpoint and key", async () => {
    seedOwnerApp("app-1", {}, "APPROVED");

    const result = await publishApp(
      "app-1",
      "user-1",
      OWNER_EVENT,
      defaultDeps,
    );

    expect(result.app.status).toBe("PUBLISHED");
    expect(result.apiKey).not.toBe("");
    expect(apiGwMock.commandCalls(CreateApiCommand)).toHaveLength(1);
  });
});
