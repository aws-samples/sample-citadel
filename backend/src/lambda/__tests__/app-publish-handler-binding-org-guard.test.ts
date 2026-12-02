/**
 * publishApp re-checks the organisation of every bound agent (CIT-486 guard,
 * assertAgentBindableToApp). Bindings created before the bind-time guard can
 * point at another tenant's agent; publish must refuse them before anything is
 * provisioned. Synthetic ids only.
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
    RecordResolutionTimeoutError: actual.RecordResolutionTimeoutError,
  };
});

const mockGetGovernanceEnforce = jest.fn();
jest.mock("../../utils/governance-flag", () => ({
  __esModule: true,
  getGovernanceEnforce: mockGetGovernanceEnforce,
}));

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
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
  GetCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  seedMockRegistry,
  resetMockRegistry,
} from "./fixtures/registry-service-mock";
import { publishApp, AppMetadata } from "../app-publish-handler";
import { PolicyManager } from "../../utils/policy-manager";
import * as apiKeyHash from "../../utils/api-key-hash";
import { ALL_ORGS } from "../../utils/org-constants";

const OWNER_ID = "user-1";
const APP_ORG = "org-1";
const OTHER_ORG = "org-2";

const OWNER_EVENT = {
  identity: {
    sub: OWNER_ID,
    claims: { sub: OWNER_ID, "custom:organization": APP_ORG },
  },
};

function seedApp(agentIds: string[]) {
  seedMockRegistry("agent", "app-1", {
    name: "Test App",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      appId: "app-1",
      manifest: {
        orgId: APP_ORG,
        createdBy: OWNER_ID,
        access: {},
        agentBindings: agentIds.map((agentId) => ({
          agentId,
          status: "READY",
        })),
      },
    }),
  });
}

function seedAgent(agentId: string, orgId: string | undefined) {
  seedMockRegistry("agent", agentId, {
    name: agentId,
    status: "APPROVED",
    customDescriptorContent: JSON.stringify(
      orgId === undefined
        ? { citadelKind: "agent" }
        : { citadelKind: "agent", orgId },
    ),
  });
}

function makeMetadata(): AppMetadata {
  return {
    appId: "app-1",
    name: "Test App",
    status: "ACTIVE",
    workflowIds: ["wf-1"],
    orgId: APP_ORG,
    sortId: "METADATA",
    groupId: "APP#app-1",
    version: 1,
  };
}

const apiGwMock = mockClient(ApiGatewayV2Client);
const cwLogsMock = mockClient(CloudWatchLogsClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const stsMock = mockClient(STSClient);

describe("publishApp: bound-agent organisation guard", () => {
  const mockPolicyManager = {
    getAccountContext: jest
      .fn()
      .mockResolvedValue({ accountId: "123456789012", region: "us-east-1" }),
    ensureRole: jest.fn().mockResolvedValue(undefined),
    deleteRole: jest.fn().mockResolvedValue(undefined),
  } as unknown as PolicyManager;

  let deps: Parameters<typeof publishApp>[3];

  beforeEach(() => {
    for (const m of [apiGwMock, cwLogsMock, ddbMock, ebMock, stsMock]) {
      m.reset();
    }
    apiGwMock.on(CreateApiCommand).resolves({
      ApiId: "api-123",
      ApiEndpoint: "https://api-123.execute-api.us-east-1.amazonaws.com",
    });
    apiGwMock.on(CreateStageCommand).resolves({});
    apiGwMock
      .on(CreateIntegrationCommand)
      .resolves({ IntegrationId: "int-456" });
    apiGwMock
      .on(CreateAuthorizerCommand)
      .resolves({ AuthorizerId: "auth-789" });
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
    ddbMock.on(QueryCommand).resolves({ Items: [makeMetadata()] });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
    ddbMock.on(GetCommand).resolves({ Item: undefined });

    resetMockRegistry();
    mockGetGovernanceEnforce.mockReset();
    mockGetGovernanceEnforce.mockResolvedValue("strict");
    jest.spyOn(apiKeyHash, "getApiKeyPepper").mockResolvedValue("e".repeat(64));
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    deps = {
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
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  }

  test("refuses to publish an app bound to an agent in another organisation", async () => {
    seedApp(["agent-same", "agent-foreign"]);
    seedAgent("agent-same", APP_ORG);
    seedAgent("agent-foreign", OTHER_ORG);

    await expect(
      publishApp("app-1", OWNER_ID, OWNER_EVENT, deps),
    ).rejects.toThrow(/agent-foreign/);

    expectNothingProvisioned();
  });

  test("the refusal does not reveal the other organisation", async () => {
    seedApp(["agent-foreign"]);
    seedAgent("agent-foreign", OTHER_ORG);

    const err = await publishApp("app-1", OWNER_ID, OWNER_EVENT, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).not.toContain(OTHER_ORG);
  });

  test("refuses a bound agent record that carries no organisation (fails closed)", async () => {
    seedApp(["agent-orphan"]);
    seedAgent("agent-orphan", undefined);

    await expect(
      publishApp("app-1", OWNER_ID, OWNER_EVENT, deps),
    ).rejects.toThrow(/agent-orphan/);

    expectNothingProvisioned();
  });

  test("refuses a legacy agents-table row owned by another organisation", async () => {
    seedApp(["agent-legacy-foreign"]);
    ddbMock.on(GetCommand).resolves({
      Item: {
        agentId: "agent-legacy-foreign",
        state: "active",
        orgId: OTHER_ORG,
        registryStatus: "APPROVED",
      },
    });

    await expect(
      publishApp("app-1", OWNER_ID, OWNER_EVENT, deps),
    ).rejects.toThrow(/agent-legacy-foreign/);

    expectNothingProvisioned();
  });

  test("publishes when every bound agent is in the app's organisation", async () => {
    seedApp(["agent-a", "agent-b"]);
    seedAgent("agent-a", APP_ORG);
    seedAgent("agent-b", APP_ORG);

    const result = await publishApp("app-1", OWNER_ID, OWNER_EVENT, deps);

    expect(result.app.status).toBe("PUBLISHED");
  });

  test("publishes when a bound agent is explicitly shared with ALL_ORGS", async () => {
    seedApp(["agent-shared"]);
    seedAgent("agent-shared", ALL_ORGS);

    const result = await publishApp("app-1", OWNER_ID, OWNER_EVENT, deps);

    expect(result.app.status).toBe("PUBLISHED");
  });
});
