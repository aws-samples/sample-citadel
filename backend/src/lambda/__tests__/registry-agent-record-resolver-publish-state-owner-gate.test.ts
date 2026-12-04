/**
 * RED-first tests: publish state is owner-only on updateApp.
 *
 * updateApp is an editor-level mutation. It validates `input.status` against
 * the Registry but also writes the value to the manifest AND to the AppsTable
 * #META mirror, and the mirror is the store the publish path
 * (app-publish-handler) and getApp read for the PUBLISHED state. Before this
 * fix an editor could therefore set PUBLISHED (APPROVED -> PUBLISHED, no
 * endpoint, no key, publishApp then short-circuits as "already published"),
 * or overwrite a PUBLISHED mirror with another status, even though
 * publishApp/unpublishApp themselves are owner-only.
 *
 * Contract asserted here:
 *   - an editor cannot set status=PUBLISHED (zero Registry writes, zero
 *     mirror writes)
 *   - an editor cannot change status while the publish state is PUBLISHED in
 *     either store (manifest status or AppsTable mirror status)
 *   - the mirror read the editor path needs fails CLOSED
 *   - owners and admins are unaffected
 *   - editors keep their legitimate lifecycle moves (submit) and content edits
 */
process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.AWS_REGION = "us-east-1";
delete process.env.MODEL_CATALOG_TABLE;

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  ScanCommand,
  DeleteCommand,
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
  getUpdateResourceStatusCallCount,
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

import { handler } from "../registry-agent-record-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const APP_ID = "app-1";
const OWNER_ID = "owner-user";
const EDITOR_ID = "editor-user";
const APP_ORG = "org-1";
const APPS_TABLE = "citadel-apps-test";

function makeEvent(
  args: Record<string, unknown>,
  opts: { userId: string; orgId?: string; groups?: string[] },
) {
  const claims: Record<string, unknown> = { sub: opts.userId };
  if (opts.orgId !== undefined) claims["custom:organization"] = opts.orgId;
  if (opts.groups !== undefined) claims["cognito:groups"] = opts.groups;
  return {
    info: { fieldName: "updateApp" },
    arguments: args,
    identity: { sub: opts.userId, claims },
  } as unknown as HandlerEvent;
}

const asEditor = { userId: EDITOR_ID, orgId: APP_ORG };
const asOwner = { userId: OWNER_ID, orgId: APP_ORG };

function seedApp(
  opts: { registryStatus?: string; manifestStatus?: string } = {},
) {
  const registryStatus = opts.registryStatus ?? "APPROVED";
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: registryStatus,
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      manifest: {
        orgId: APP_ORG,
        version: 1,
        status: opts.manifestStatus ?? registryStatus,
        workflowIds: [],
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
          [EDITOR_ID]: {
            role: "editor",
            grantedAt: "2024-01-01T00:00:00Z",
            grantedBy: OWNER_ID,
          },
        },
        routingConfig: null,
      },
    }),
  });
}

/** AppsTable mirror row as the publish path / getApp see it. */
function seedMirror(status: string | undefined) {
  ddbMock
    .on(GetCommand, { TableName: APPS_TABLE })
    .resolves(status === undefined ? {} : { Item: { appId: APP_ID, status } });
}

function mirrorWrites() {
  return ddbMock
    .commandCalls(UpdateCommand)
    .filter((c) => c.args[0].input.TableName === APPS_TABLE);
}

function expectNoWrites() {
  expect(getUpdateResourceCallCount()).toBe(0);
  expect(getUpdateResourceStatusCallCount()).toBe(0);
  expect(mirrorWrites()).toHaveLength(0);
  expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
}

beforeEach(() => {
  resetMockRegistry();
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  ddbMock.reset();
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(DeleteCommand).resolves({});
  ddbMock.on(QueryCommand).resolves({ Items: [], LastEvaluatedKey: undefined });
  ddbMock.on(ScanCommand).resolves({ Items: [], LastEvaluatedKey: undefined });
  seedMirror(undefined);
});

describe("updateApp — publish state is owner-only", () => {
  describe("setting PUBLISHED", () => {
    test("refuses an editor setting status=PUBLISHED with zero writes", async () => {
      seedApp({ registryStatus: "APPROVED" });

      await expect(
        invokeHandler(
          makeEvent(
            { input: { appId: APP_ID, status: "PUBLISHED" } },
            asEditor,
          ),
        ),
      ).rejects.toThrow(/Access denied: requires owner role/);

      expectNoWrites();
    });

    test("refuses an editor setting PUBLISHED even when it is combined with a content edit", async () => {
      seedApp({ registryStatus: "APPROVED" });

      await expect(
        invokeHandler(
          makeEvent(
            { input: { appId: APP_ID, status: "PUBLISHED", name: "Sneaky" } },
            asEditor,
          ),
        ),
      ).rejects.toThrow(/Access denied: requires owner role/);

      expectNoWrites();
    });

    test("allows the owner to set status=PUBLISHED and mirrors it", async () => {
      seedApp({ registryStatus: "APPROVED" });

      await expect(
        invokeHandler(
          makeEvent({ input: { appId: APP_ID, status: "PUBLISHED" } }, asOwner),
        ),
      ).resolves.toBeDefined();

      const statuses = mirrorWrites().map(
        (c) => c.args[0].input.ExpressionAttributeValues?.[":v_status"],
      );
      expect(statuses).toContain("PUBLISHED");
    });

    test("allows an admin to set status=PUBLISHED", async () => {
      seedApp({ registryStatus: "APPROVED" });

      await expect(
        invokeHandler(
          makeEvent(
            { input: { appId: APP_ID, status: "PUBLISHED" } },
            { userId: "admin-1", orgId: "unrelated-org", groups: ["admin"] },
          ),
        ),
      ).resolves.toBeDefined();
    });
  });

  describe("changing status while the app is published", () => {
    test("refuses an editor changing status when the AppsTable mirror says PUBLISHED", async () => {
      // Registry status stays APPROVED after publishApp (PUBLISHED is never
      // propagated to the Registry); the mirror is where PUBLISHED lives.
      seedApp({ registryStatus: "APPROVED" });
      seedMirror("PUBLISHED");

      await expect(
        invokeHandler(
          makeEvent(
            { input: { appId: APP_ID, status: "DEPRECATED" } },
            asEditor,
          ),
        ),
      ).rejects.toThrow(/Access denied: requires owner role/);

      expectNoWrites();
    });

    test("refuses an editor re-stating the registry status to overwrite a PUBLISHED mirror", async () => {
      // status === current registry status is a no-op transition, but the
      // handler still wrote it to the mirror, flipping PUBLISHED -> APPROVED.
      seedApp({ registryStatus: "APPROVED" });
      seedMirror("PUBLISHED");

      await expect(
        invokeHandler(
          makeEvent({ input: { appId: APP_ID, status: "APPROVED" } }, asEditor),
        ),
      ).rejects.toThrow(/Access denied: requires owner role/);

      expectNoWrites();
    });

    test("refuses an editor changing status when the manifest status says PUBLISHED", async () => {
      seedApp({ registryStatus: "APPROVED", manifestStatus: "PUBLISHED" });

      await expect(
        invokeHandler(
          makeEvent(
            { input: { appId: APP_ID, status: "DEPRECATED" } },
            asEditor,
          ),
        ),
      ).rejects.toThrow(/Access denied: requires owner role/);

      expectNoWrites();
    });

    test("fails closed for an editor when the mirror cannot be read", async () => {
      seedApp({ registryStatus: "APPROVED" });
      ddbMock
        .on(GetCommand, { TableName: APPS_TABLE })
        .rejects(new Error("DDB unavailable"));

      await expect(
        invokeHandler(
          makeEvent(
            { input: { appId: APP_ID, status: "DEPRECATED" } },
            asEditor,
          ),
        ),
      ).rejects.toThrow(/publish state/i);

      expectNoWrites();
    });

    test("allows the owner to change status while the mirror says PUBLISHED", async () => {
      seedApp({ registryStatus: "APPROVED" });
      seedMirror("PUBLISHED");

      await expect(
        invokeHandler(
          makeEvent(
            { input: { appId: APP_ID, status: "DEPRECATED" } },
            asOwner,
          ),
        ),
      ).resolves.toBeDefined();
      expect(getUpdateResourceStatusCallCount()).toBe(1);
    });
  });

  describe("editor lifecycle moves that are NOT publish state keep working", () => {
    test("editor can submit DRAFT -> PENDING_APPROVAL when nothing is published", async () => {
      seedApp({ registryStatus: "DRAFT" });

      await expect(
        invokeHandler(
          makeEvent(
            { input: { appId: APP_ID, status: "PENDING_APPROVAL" } },
            asEditor,
          ),
        ),
      ).resolves.toBeDefined();
      expect(getUpdateResourceCallCount()).toBe(1);
    });

    test("editor content edit without a status never reads or writes publish state", async () => {
      seedApp({ registryStatus: "APPROVED" });
      seedMirror("PUBLISHED");

      await expect(
        invokeHandler(
          makeEvent(
            { input: { appId: APP_ID, version: 1, name: "Renamed" } },
            asEditor,
          ),
        ),
      ).resolves.toBeDefined();

      expect(getUpdateResourceCallCount()).toBe(1);
      expect(readsExceptWorkflowIdsOverlay()).toHaveLength(0);
      const statusWrites = mirrorWrites().filter(
        (c) =>
          c.args[0].input.ExpressionAttributeValues?.[":v_status"] !==
          undefined,
      );
      expect(statusWrites).toHaveLength(0);
    });
  });
});
