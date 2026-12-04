/**
 * An app's workflow list is owned by the AppsTable #META row. The registry
 * manifest's `workflowIds` is an informational mirror that goes stale (for
 * example deleteWorkflow clears #META.workflowIds and skips the mirror), so
 * no reader of an app's workflows may take it from the manifest.
 *
 * One test group per reader in this resolver: getApp, listApps and the
 * bind / unbind responses. The publish check, the binding service and the
 * reconciler have their own suites.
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
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
mockClient(CloudWatchClient);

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
  appId?: string;
  workflowIds: string[];
}
interface ListResult {
  items: Projection[];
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

/** An app whose registry manifest carries `manifestWorkflowIds`. */
function seedApp(manifestWorkflowIds: string[]): void {
  seedMockRegistry("agent", "app-1", {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      citadelKind: "app",
      appId: "app-1",
      orgId: "org-1",
      createdBy: "user-123",
      manifest: {
        orgId: "org-1",
        version: 1,
        status: "DRAFT",
        workflowIds: manifestWorkflowIds,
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

/** The #META row the AppsTable returns for app-1; `undefined` = no row. */
function seedMeta(row: Record<string, unknown> | undefined): void {
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === "citadel-apps-test") {
      return { Item: row ? { appId: input.Key.appId, ...row } : undefined };
    }
    if (input.TableName === "citadel-workflows-test") {
      return {
        Item: {
          workflowId: input.Key.workflowId,
          orgId: "org-1",
          appId: "app-1",
          status: "DRAFT",
        },
      };
    }
    return { Item: undefined };
  });
}

beforeEach(() => {
  resetMockRegistry();
  ebMock.reset();
  ddbMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(TransactWriteCommand).resolves({});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("getApp reads the workflow list from #META only", () => {
  test("an emptied #META list wins over a stale manifest list", async () => {
    seedApp(["wf-stale"]);
    seedMeta({ orgId: "org-1", status: "DRAFT", workflowIds: [] });

    const app = (await invokeHandler(
      makeEvent("getApp", { appId: "app-1" }),
    )) as Projection;

    expect(app.workflowIds).toEqual([]);
  });

  test("the #META list is returned when the manifest list differs", async () => {
    seedApp(["wf-stale"]);
    seedMeta({ orgId: "org-1", status: "DRAFT", workflowIds: ["wf-live"] });

    const app = (await invokeHandler(
      makeEvent("getApp", { appId: "app-1" }),
    )) as Projection;

    expect(app.workflowIds).toEqual(["wf-live"]);
  });

  test("a #META row with no workflowIds attribute yields an empty list", async () => {
    seedApp(["wf-stale"]);
    seedMeta({ orgId: "org-1", status: "DRAFT" });

    const app = (await invokeHandler(
      makeEvent("getApp", { appId: "app-1" }),
    )) as Projection;

    expect(app.workflowIds).toEqual([]);
  });

  test("a missing #META row yields an empty list, not the manifest list", async () => {
    seedApp(["wf-stale"]);
    seedMeta(undefined);

    const app = (await invokeHandler(
      makeEvent("getApp", { appId: "app-1" }),
    )) as Projection;

    expect(app.workflowIds).toEqual([]);
  });

  test("a failed #META read yields an empty list, not the manifest list", async () => {
    seedApp(["wf-stale"]);
    ddbMock.on(GetCommand).rejects(new Error("ddb unavailable"));

    const app = (await invokeHandler(
      makeEvent("getApp", { appId: "app-1" }),
    )) as Projection;

    expect(app.workflowIds).toEqual([]);
  });
});

describe("listApps reads the workflow list from #META only", () => {
  test("each listed app carries its #META list, whatever the manifest holds", async () => {
    seedApp(["wf-stale"]);
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          appId: "app-1",
          orgId: "org-1",
          name: "Test App",
          status: "DRAFT",
          workflowIds: ["wf-live"],
          createdBy: "user-123",
        },
        {
          appId: "app-2",
          orgId: "org-1",
          name: "Emptied App",
          status: "DRAFT",
          workflowIds: [],
          createdBy: "user-123",
        },
      ],
    });

    const result = (await invokeHandler(
      makeEvent("listApps", { orgId: "org-1" }),
    )) as ListResult;

    const byId = Object.fromEntries(
      result.items.map((a) => [a.appId, a.workflowIds]),
    );
    expect(byId).toEqual({ "app-1": ["wf-live"], "app-2": [] });
  });
});

describe("bind and unbind responses read the workflow list from #META only", () => {
  test("bindWorkflowToApp returns the #META list when the manifest mirror is stale", async () => {
    seedApp(["wf-stale"]);
    seedMeta({
      orgId: "org-1",
      status: "DRAFT",
      workflowIds: ["wf-live", "wf-new"],
    });

    const app = (await invokeHandler(
      makeEvent("bindWorkflowToApp", {
        appId: "app-1",
        workflowId: "wf-live",
      }),
    )) as Projection;

    expect(app.workflowIds).toEqual(["wf-live", "wf-new"]);
  });

  test("unbindWorkflowFromApp returns the #META list when the manifest mirror is stale", async () => {
    seedApp(["wf-stale", "wf-gone"]);
    seedMeta({ orgId: "org-1", status: "DRAFT", workflowIds: [] });

    const app = (await invokeHandler(
      makeEvent("unbindWorkflowFromApp", {
        appId: "app-1",
        workflowId: "wf-gone",
      }),
    )) as Projection;

    expect(app.workflowIds).toEqual([]);
  });

  test("the response read of #META is strongly consistent", async () => {
    seedApp([]);
    seedMeta({ orgId: "org-1", status: "DRAFT", workflowIds: ["wf-live"] });

    await invokeHandler(
      makeEvent("bindWorkflowToApp", {
        appId: "app-1",
        workflowId: "wf-live",
      }),
    );

    const appGets = ddbMock
      .commandCalls(GetCommand)
      .filter((c) => c.args[0].input.TableName === "citadel-apps-test");
    expect(appGets.some((c) => c.args[0].input.ConsistentRead === true)).toBe(
      true,
    );
  });
});
