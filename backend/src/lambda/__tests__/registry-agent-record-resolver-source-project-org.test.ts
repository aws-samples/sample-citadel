/**
 * Tenant-isolation tests for the caller-supplied `sourceProjectId` on
 * createApp / updateApp.
 *
 * `sourceProjectId` is persisted onto the app and later drives an
 * `intake.progress.updated` emission in the publish handler, so accepting an
 * id for a project in ANOTHER organisation would let one tenant write another
 * tenant's project progress. The resolver must therefore accept the field only
 * when the project belongs to the caller's organisation (assertProjectAccess),
 * and reject it otherwise before any write.
 *
 * The real `assertProjectAccess` runs here against a mocked DynamoDB Projects
 * table, so the org comparison itself is exercised (not a stubbed verdict).
 */
// Env vars MUST be set BEFORE `import { handler }` — the resolver captures
// them at module-load time.
process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AWS_REGION = "us-east-1";
process.env.PROJECTS_TABLE = "citadel-projects-test";
delete process.env.AUTHORITY_UNITS_TABLE;

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

/**
 * GetCommand calls other than the #META workflowIds read that builds every
 * mutation response (an app's workflow list is owned by its #META row).
 */
function readsExceptWorkflowIdsOverlay() {
  return ddbMock
    .commandCalls(GetCommand)
    .filter((c) => c.args[0].input.ProjectionExpression !== "workflowIds");
}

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

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

import { handler } from "../registry-agent-record-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const CALLER_ORG = "org-1";
const OTHER_ORG = "org-2";

function makeEvent(fieldName: string, args: Record<string, unknown>) {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-123",
      claims: { sub: "user-123", "custom:organization": CALLER_ORG },
    },
  } as unknown as HandlerEvent;
}

/** Seeds a Projects-table row keyed by `id` with the given organization. */
function seedProject(id: string, organization: string) {
  ddbMock
    .on(GetCommand, { TableName: "citadel-projects-test", Key: { id } })
    .resolves({ Item: { id, owner: "someone", organization } });
}

function seedApp() {
  seedMockRegistry("agent", "app-1", {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: "app-1",
      manifest: {
        orgId: CALLER_ORG,
        version: 1,
        status: "DRAFT",
        workflowIds: [],
        agentBindings: [],
        permissions: [],
        configSchema: null,
        configValues: null,
        authConfig: null,
        createdBy: "user-123",
        access: {},
        routingConfig: null,
      },
    }),
  });
}

describe("registry-agent-record-resolver — sourceProjectId org ownership", () => {
  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    ddbMock.reset();
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});
    ddbMock.on(DeleteCommand).resolves({});
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(ScanCommand).resolves({ Items: [] });
    // Unknown project ids resolve to "no item" (assertProjectAccess denies).
    ddbMock.on(GetCommand).resolves({});
  });

  afterAll(() => {
    delete process.env.PROJECTS_TABLE;
  });

  describe("createApp", () => {
    test("rejects a sourceProjectId whose project belongs to another organisation", async () => {
      seedProject("proj-other", OTHER_ORG);

      await expect(
        invokeHandler(
          makeEvent("createApp", {
            input: {
              name: "Cross Org App",
              orgId: CALLER_ORG,
              sourceProjectId: "proj-other",
            },
          }),
        ),
      ).rejects.toThrow(/^UnauthorizedError: sourceProjectId/);
    });

    test("writes nothing when the sourceProjectId is rejected", async () => {
      seedProject("proj-other", OTHER_ORG);

      await expect(
        invokeHandler(
          makeEvent("createApp", {
            input: {
              name: "Cross Org App",
              orgId: CALLER_ORG,
              sourceProjectId: "proj-other",
            },
          }),
        ),
      ).rejects.toThrow();

      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      const created = ebMock
        .commandCalls(PutEventsCommand)
        .flatMap((c) => c.args[0].input.Entries ?? [])
        .filter((e) => e.DetailType === "app.created");
      expect(created).toHaveLength(0);
    });

    test("rejects a sourceProjectId that does not exist (fail closed)", async () => {
      await expect(
        invokeHandler(
          makeEvent("createApp", {
            input: {
              name: "Ghost Project App",
              orgId: CALLER_ORG,
              sourceProjectId: "proj-missing",
            },
          }),
        ),
      ).rejects.toThrow(/^UnauthorizedError: sourceProjectId/);
    });

    test("accepts a sourceProjectId whose project belongs to the caller's organisation", async () => {
      seedProject("proj-mine", CALLER_ORG);

      const result = (await invokeHandler(
        makeEvent("createApp", {
          input: {
            name: "Same Org App",
            orgId: CALLER_ORG,
            sourceProjectId: "proj-mine",
          },
        }),
      )) as { sourceProjectId: string; orgId: string };

      expect(result.sourceProjectId).toBe("proj-mine");
      expect(result.orgId).toBe(CALLER_ORG);
    });

    test("does not consult the Projects table when no sourceProjectId is supplied", async () => {
      await invokeHandler(
        makeEvent("createApp", {
          input: { name: "Plain App", orgId: CALLER_ORG },
        }),
      );

      expect(readsExceptWorkflowIdsOverlay()).toHaveLength(0);
    });
  });

  describe("updateApp", () => {
    test("rejects a sourceProjectId whose project belongs to another organisation", async () => {
      seedApp();
      seedProject("proj-other", OTHER_ORG);

      await expect(
        invokeHandler(
          makeEvent("updateApp", {
            input: {
              appId: "app-1",
              version: 1,
              sourceProjectId: "proj-other",
            },
          }),
        ),
      ).rejects.toThrow(/^UnauthorizedError: sourceProjectId/);
    });

    test("does not write the registry record when the sourceProjectId is rejected", async () => {
      seedApp();
      seedProject("proj-other", OTHER_ORG);
      const before = getUpdateResourceCallCount();

      await expect(
        invokeHandler(
          makeEvent("updateApp", {
            input: {
              appId: "app-1",
              version: 1,
              sourceProjectId: "proj-other",
            },
          }),
        ),
      ).rejects.toThrow();

      expect(getUpdateResourceCallCount()).toBe(before);
    });

    test("accepts a sourceProjectId whose project belongs to the caller's organisation", async () => {
      seedApp();
      seedProject("proj-mine", CALLER_ORG);

      const result = (await invokeHandler(
        makeEvent("updateApp", {
          input: {
            appId: "app-1",
            version: 1,
            sourceProjectId: "proj-mine",
          },
        }),
      )) as { sourceProjectId: string };

      expect(result.sourceProjectId).toBe("proj-mine");
    });

    test("does not consult the Projects table when sourceProjectId is absent from the update", async () => {
      seedApp();

      await invokeHandler(
        makeEvent("updateApp", {
          input: { appId: "app-1", version: 1, name: "Renamed" },
        }),
      );

      expect(readsExceptWorkflowIdsOverlay()).toHaveLength(0);
    });
  });
});
