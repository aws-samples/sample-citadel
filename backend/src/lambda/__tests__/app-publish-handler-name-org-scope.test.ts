/**
 * CIT-737 (Continuum 01a257e4915f): publishApp resolves each bound agent's
 * name twice (the CIT-486 organisation guard, then the record-approval gate).
 * Another organisation's record with the same name as this organisation's
 * legacy-only agent used to make the guard refuse the publish. Name
 * resolution is now scoped to the app's organisation, so the lookup misses and
 * the legacy row answers. Name resolution runs through the REAL
 * RegistryService.resolveRecordId over a mocked SDK. Synthetic ids only.
 */
process.env.REGISTRY_ID = "test-registry-id";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";

const mockSdkSend = jest.fn();
const mockSdkRecords: Array<{
  recordId: string;
  name: string;
  descriptor: Record<string, unknown>;
}> = [];

jest.mock("@aws-sdk/client-agent-registry-control", () => ({
  AgentRegistryControlClient: jest.fn().mockImplementation(() => ({
    send: mockSdkSend,
  })),
  CreateRegistryRecordCommand: jest.fn(),
  GetRegistryRecordCommand: jest.fn((input) => ({ __type: "Get", input })),
  UpdateRegistryRecordCommand: jest.fn(),
  UpdateRegistryRecordStatusCommand: jest.fn(),
  DeleteRegistryRecordCommand: jest.fn(),
  ListRegistryRecordsCommand: jest.fn((input) => ({ __type: "List", input })),
  SubmitRegistryRecordForApprovalCommand: jest.fn(),
  RegistryRecordStatus: {},
  RegistryRecordFilterName: {
    NAME: "name",
    RECORD_TYPE: "recordType",
    STATUS: "status",
  },
  RecordType: {
    AGENT: "AGENT",
    CUSTOM: "CUSTOM",
    GATEWAY: "GATEWAY",
    MCP: "MCP",
    SKILL: "SKILL",
  },
}));

jest.mock("../../services/registry-service", () => {
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  const actual = jest.requireActual("../../services/registry-service");
  // One real service per test (its name cache must not outlive a test).
  let real: InstanceType<typeof actual.RegistryService> | undefined;
  const realService = () =>
    (real ??= new actual.RegistryService({
      registryId: "test-registry-id",
      region: "us-east-1",
    }));
  const build = () => ({
    ...getMockRegistryService(),
    resolveRecordId: (type: string, id: string, scope?: unknown) =>
      realService().resolveRecordId(type, id, scope),
  });
  return {
    RegistryService: jest.fn().mockImplementation(build),
    getRegistryService: jest.fn(build),
    _resetRegistryService: jest.fn(() => {
      real = undefined;
    }),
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
import { RecordNotApprovedError } from "../record-approval-check";
import { PolicyManager } from "../../utils/policy-manager";
import * as apiKeyHash from "../../utils/api-key-hash";
import { ALL_ORGS } from "../../utils/org-constants";

// The real module has no `_resetRegistryService`; the `jest.mock` factory above
// supplies it, so read it from the mocked module (typed) instead of importing it.
const { _resetRegistryService } = jest.requireMock(
  "../../services/registry-service",
) as { _resetRegistryService: () => void };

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

const NAME = "legacy_email_validator";

/** A registry agent record named NAME, visible to both the SDK and the fixture. */
function seedNamedAgent(recordId: string, orgId: string) {
  const descriptor = {
    citadelKind: "agent",
    manifest: { name: NAME, tools: [] },
    orgId,
  };
  mockSdkRecords.push({ recordId, name: NAME, descriptor });
  seedMockRegistry("agent", recordId, {
    name: NAME,
    status: "APPROVED",
    customDescriptorContent: JSON.stringify(descriptor),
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

describe("publishApp: name resolution is scoped to the app's organisation (CIT-737)", () => {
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
    _resetRegistryService();
    mockSdkRecords.length = 0;
    mockSdkSend.mockReset();
    mockSdkSend.mockImplementation(
      async (command: { __type?: string; input?: { recordId?: string } }) => {
        if (command.__type === "Get") {
          const rec = mockSdkRecords.find(
            (r) => r.recordId === command.input?.recordId,
          );
          if (!rec) {
            const err = new Error("not found");
            err.name = "ResourceNotFoundException";
            throw err;
          }
          return {
            recordId: rec.recordId,
            name: rec.name,
            status: "APPROVED",
            descriptors: { custom: { data: JSON.stringify(rec.descriptor) } },
          };
        }
        return {
          registryRecords: mockSdkRecords.map((r) => ({
            recordId: r.recordId,
            name: r.name,
            status: "APPROVED",
          })),
        };
      },
    );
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

  function seedLegacyRow(orgId: string) {
    ddbMock.on(GetCommand).resolves({
      Item: {
        agentId: NAME,
        state: "active",
        orgId,
        registryStatus: "APPROVED",
      },
    });
  }

  test("publishes an app bound to the organisation's legacy agent although another organisation registered a record with the same name", async () => {
    seedApp([NAME]);
    seedNamedAgent("foreignrec01", OTHER_ORG);
    seedLegacyRow(APP_ORG);

    const result = await publishApp("app-1", OWNER_ID, OWNER_EVENT, deps);

    expect(result.app.status).toBe("PUBLISHED");
  });

  test("the approval gate reads the legacy row, not the foreign record", async () => {
    seedApp([NAME]);
    // The foreign record is APPROVED; the organisation's own legacy row is not.
    seedNamedAgent("foreignrec01", OTHER_ORG);
    ddbMock.on(GetCommand).resolves({
      Item: {
        agentId: NAME,
        state: "active",
        orgId: APP_ORG,
        registryStatus: "REJECTED",
      },
    });

    const err = await publishApp("app-1", OWNER_ID, OWNER_EVENT, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(RecordNotApprovedError);
    expect(apiGwMock.commandCalls(CreateApiCommand)).toHaveLength(0);
  });

  test("still refuses when the only match is another organisation's record and there is no legacy row", async () => {
    seedApp([NAME]);
    seedNamedAgent("foreignrec01", OTHER_ORG);

    await expect(
      publishApp("app-1", OWNER_ID, OWNER_EVENT, deps),
    ).rejects.toThrow(/Publish refused/);
    expectNothingProvisioned();
  });

  test("publishes when the name resolves to a record shared with ALL_ORGS", async () => {
    seedApp([NAME]);
    seedNamedAgent("sharedrec001", ALL_ORGS);

    const result = await publishApp("app-1", OWNER_ID, OWNER_EVENT, deps);

    expect(result.app.status).toBe("PUBLISHED");
  });
});
