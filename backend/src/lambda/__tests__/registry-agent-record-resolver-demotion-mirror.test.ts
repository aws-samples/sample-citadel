/**
 * CIT-864: a content edit that the registry settles from APPROVED (or
 * REJECTED) to DRAFT is mirrored to the AppsTable metadata row.
 *
 * Before this fix the binding and component mutations (addAppComponent,
 * updateAgentBinding, ...) demoted the registry record and left the row at
 * APPROVED, so listApps (which reads the row only) kept showing an approved
 * app that the publish handler refuses. The mirror is conditional: a
 * PUBLISHED row is never touched (PUBLISHED lives only on the row), and a
 * failed mirror never fails the mutation.
 */
process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.AWS_REGION = "us-east-1";

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  seedMockRegistry,
  resetMockRegistry,
  setUpdateResourceSettlesToDraft,
  getMockRegistryService,
} from "./fixtures/registry-service-mock";
import { FakeAppsTable } from "./fixtures/fake-apps-table";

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

import { handler } from "../registry-agent-record-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const APP_ID = "app-1";
const AGENT_ID = "agent-1";
const APP_ORG = "org-1";
const OWNER_ID = "owner-user";

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: OWNER_ID,
      claims: { sub: OWNER_ID, "custom:organization": APP_ORG },
    },
  } as unknown as HandlerEvent;
}

function seedApp(registryStatus: string): void {
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: registryStatus,
    customDescriptorContent: JSON.stringify({
      citadelKind: "app",
      appId: APP_ID,
      orgId: APP_ORG,
      createdBy: OWNER_ID,
      manifest: {
        orgId: APP_ORG,
        version: 1,
        status: registryStatus,
        workflowIds: [],
        agentBindings: [
          { agentId: AGENT_ID, status: "DESIGN", addedAt: "2024-01-01" },
        ],
        permissions: [],
        configSchema: null,
        configValues: null,
        authConfig: null,
        access: {
          [OWNER_ID]: {
            role: "owner",
            grantedAt: "2024-01-01T00:00:00Z",
            grantedBy: OWNER_ID,
          },
        },
        routingConfig: null,
      },
    }),
  });
  seedMockRegistry("agent", AGENT_ID, {
    name: "Bound Agent",
    description: "agent",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      orgId: APP_ORG,
      manifest: { orgId: APP_ORG },
      state: "active",
    }),
  });
}

let table: FakeAppsTable;

function seedRow(status: string): void {
  table.seed({
    appId: APP_ID,
    sortId: "METADATA",
    orgId: APP_ORG,
    status,
    updatedAt: "2026-12-03T00:38:05.297Z",
  });
}

const addPermission = () =>
  makeEvent("addAppComponent", {
    appId: APP_ID,
    component: {
      type: "permission",
      data: JSON.stringify({
        permissionId: "perm-x",
        actions: ["bedrock:InvokeModel"],
        resources: ["*"],
      }),
    },
  });

const updateBinding = () =>
  makeEvent("updateAgentBinding", {
    input: {
      appId: APP_ID,
      agentId: AGENT_ID,
      systemPromptAddition: "be brief",
    },
  });

beforeEach(() => {
  resetMockRegistry();
  setUpdateResourceSettlesToDraft(true);
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  ddbMock.reset();
  table = new FakeAppsTable();
  table.install(ddbMock);
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("a demoting content edit is mirrored to the AppsTable row (CIT-864)", () => {
  test.each([
    ["addAppComponent", addPermission],
    ["updateAgentBinding", updateBinding],
  ])(
    "%s on an APPROVED app leaves the row at DRAFT",
    async (_name, makeCall) => {
      seedApp("APPROVED");
      seedRow("APPROVED");

      await invokeHandler(makeCall());

      const record = await getMockRegistryService().getResource(
        "agent",
        APP_ID,
      );
      expect(record?.status).toBe("DRAFT");
      expect(table.get(APP_ID)?.status).toBe("DRAFT");
    },
  );

  test("an edit that demotes a REJECTED app leaves the row at DRAFT", async () => {
    seedApp("REJECTED");
    seedRow("REJECTED");

    await invokeHandler(addPermission());

    expect(table.get(APP_ID)?.status).toBe("DRAFT");
  });

  test("a PUBLISHED row stays PUBLISHED when the edit demotes the record", async () => {
    seedApp("APPROVED");
    seedRow("PUBLISHED");

    await invokeHandler(addPermission());

    const record = await getMockRegistryService().getResource("agent", APP_ID);
    expect(record?.status).toBe("DRAFT");
    expect(table.get(APP_ID)?.status).toBe("PUBLISHED");
  });

  test("an edit of an app that is already DRAFT writes no status to the row", async () => {
    seedApp("DRAFT");
    seedRow("DRAFT");

    await invokeHandler(addPermission());

    expect(table.log.filter((l) => l.startsWith("demote:"))).toEqual([]);
  });

  test("an edit that leaves the record APPROVED writes no status to the row", async () => {
    setUpdateResourceSettlesToDraft(false);
    seedApp("APPROVED");
    seedRow("APPROVED");

    await invokeHandler(addPermission());

    expect(table.get(APP_ID)?.status).toBe("APPROVED");
  });

  test("a missing row is not created by the mirror", async () => {
    seedApp("APPROVED");

    await invokeHandler(addPermission());

    expect(table.has(APP_ID)).toBe(false);
  });

  test("a failed mirror write does not fail the mutation", async () => {
    seedApp("APPROVED");
    seedRow("APPROVED");
    ddbMock.on(UpdateCommand).callsFake((input) => {
      if (String(input.ConditionExpression ?? "").includes(":published")) {
        throw new Error("ddb throttled");
      }
      return table.update(input);
    });

    await expect(invokeHandler(addPermission())).resolves.toBeDefined();

    const record = await getMockRegistryService().getResource("agent", APP_ID);
    expect(record?.status).toBe("DRAFT");
  });
});
