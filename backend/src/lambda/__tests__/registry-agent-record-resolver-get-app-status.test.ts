/**
 * CIT-864: getApp takes an app's status from its registry record.
 *
 * Only PUBLISHED lives on the AppsTable metadata row alone; every other
 * status is the registry record's. A content edit settles an approved app on
 * DRAFT in the registry, and nothing used to write that to the AppsTable row,
 * so getApp overlaid the stale row status (APPROVED) on the console. The
 * console then offered Publish and hid "Submit for review" for an app that
 * the publish handler's approval gate refuses.
 *
 * The owner's case: an app whose agents are READY and whose workflow is
 * PUBLISHED, registry record DRAFT, AppsTable row APPROVED.
 */
process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AWS_REGION = "us-east-1";
delete process.env.AUTHORITY_UNITS_TABLE;

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  seedMockRegistry,
  resetMockRegistry,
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

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue(undefined),
}));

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

interface Projection {
  status: string;
  endpointUrl?: string;
  apiId?: string;
}

function makeEvent(fieldName: string, args: Record<string, unknown>) {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-123",
      claims: { sub: "user-123", "custom:organization": "org-1" },
    },
  } as unknown as HandlerEvent;
}

/** An app whose registry record carries `registryStatus`. */
function seedApp(registryStatus: string): void {
  seedMockRegistry("agent", "app-1", {
    name: "Test App",
    description: "Test",
    status: registryStatus,
    customDescriptorContent: JSON.stringify({
      citadelKind: "app",
      appId: "app-1",
      orgId: "org-1",
      createdBy: "user-123",
      manifest: {
        orgId: "org-1",
        version: 1,
        status: registryStatus,
        workflowIds: [],
        agentBindings: [],
        permissions: [],
        configSchema: null,
        configValues: null,
        authConfig: null,
        access: {},
        createdBy: "user-123",
        routingConfig: null,
      },
    }),
  });
}

/** The AppsTable metadata row app-1 reads back; `undefined` = no row. */
function seedMeta(row: Record<string, unknown> | undefined): void {
  ddbMock.on(GetCommand).callsFake((input) => ({
    Item: row ? { appId: input.Key.appId, orgId: "org-1", ...row } : undefined,
  }));
}

async function getApp(): Promise<Projection> {
  return (await invokeHandler(
    makeEvent("getApp", { appId: "app-1" }),
  )) as Projection;
}

beforeEach(() => {
  resetMockRegistry();
  ebMock.reset();
  ddbMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("getApp status comes from the registry record (CIT-864)", () => {
  test("the owner's case: registry DRAFT with a stale APPROVED row shows DRAFT", async () => {
    seedApp("DRAFT");
    seedMeta({ status: "APPROVED", workflowIds: ["wf-1"] });

    const app = await getApp();

    expect(app.status).toBe("DRAFT");
  });

  test("registry PENDING_APPROVAL with a stale APPROVED row shows PENDING_APPROVAL", async () => {
    seedApp("PENDING_APPROVAL");
    seedMeta({ status: "APPROVED" });

    const app = await getApp();

    expect(app.status).toBe("PENDING_APPROVAL");
  });

  test("registry APPROVED with a stale DRAFT row (left by unpublish) shows APPROVED", async () => {
    seedApp("APPROVED");
    seedMeta({ status: "DRAFT" });

    const app = await getApp();

    expect(app.status).toBe("APPROVED");
  });

  test("a PUBLISHED row still wins and the endpoint fields are returned", async () => {
    seedApp("APPROVED");
    seedMeta({
      status: "PUBLISHED",
      endpointUrl: "https://example.invalid/app-1",
      apiId: "api-1",
    });

    const app = await getApp();

    expect(app.status).toBe("PUBLISHED");
    expect(app.endpointUrl).toBe("https://example.invalid/app-1");
    expect(app.apiId).toBe("api-1");
  });

  test("a PUBLISHED row wins over a registry record that an edit demoted to DRAFT", async () => {
    seedApp("DRAFT");
    seedMeta({ status: "PUBLISHED", endpointUrl: "https://example.invalid/a" });

    const app = await getApp();

    expect(app.status).toBe("PUBLISHED");
  });

  test("a row with no status shows the registry status", async () => {
    seedApp("APPROVED");
    seedMeta({ workflowIds: [] });

    const app = await getApp();

    expect(app.status).toBe("APPROVED");
  });

  test("a missing row shows the registry status", async () => {
    seedApp("DRAFT");
    seedMeta(undefined);

    const app = await getApp();

    expect(app.status).toBe("DRAFT");
  });

  test("a failed row read shows the registry status", async () => {
    seedApp("DRAFT");
    ddbMock.on(GetCommand).rejects(new Error("ddb unavailable"));

    const app = await getApp();

    expect(app.status).toBe("DRAFT");
  });
});
