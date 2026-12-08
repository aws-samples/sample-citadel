/**
 * CIT-462 part B (decision 0c1463eb): bindWorkflowToApp and
 * unbindWorkflowFromApp rewrite the app manifest (workflowIds mirror), so
 * they run read -> re-authorize -> write under the same per-app lock item as
 * commitManifestMutation. Before this, they authorized on a read taken
 * before the lock, so an editor revoked while the call waited for the lock
 * still got the write through.
 *
 * The AppsTable is the in-memory fake with real conditional-write semantics
 * (fixtures/fake-apps-table.ts); the registry is the shared mock fixture.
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
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import {
  DynamoDBDocumentClient,
  GetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const cwMock = mockClient(CloudWatchClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  seedMockRegistry,
  resetMockRegistry,
  getUpdateResourceCallCount,
  readMockDescriptor,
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

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue(undefined),
}));

// CIT-721: bindWorkflowToApp now asks the workflow write gate for registry:update
// when the workflow has no app. The gate is covered by
// registry-agent-record-resolver-workflow-binding-write-gate.test.ts; this
// suite is about the binding itself, so the gate allows here.
jest.mock("../../utils/write-gate", () => ({
  ...jest.requireActual("../../utils/write-gate"),
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../registry-agent-record-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const APP_ID = "app-1";
const WF_ID = "wf-1";
const APP_ORG = "org-1";
const OWNER_ID = "owner-user";
const EDITOR_ID = "editor-user";
const LOCK_KEY = `${APP_ID}#LOCK`;

function makeEvent(fieldName: string, userId: string): HandlerEvent {
  return {
    info: { fieldName },
    arguments: { appId: APP_ID, workflowId: WF_ID },
    identity: {
      sub: userId,
      claims: { sub: userId, "custom:organization": APP_ORG },
    },
  } as unknown as HandlerEvent;
}

const grant = (role: string) => ({
  role,
  grantedAt: "2024-01-01T00:00:00Z",
  grantedBy: OWNER_ID,
});

function seedApp(opts: { editorCanWrite: boolean; bound: boolean }): void {
  const access: Record<string, unknown> = { [OWNER_ID]: grant("owner") };
  if (opts.editorCanWrite) access[EDITOR_ID] = grant("editor");
  else access[EDITOR_ID] = grant("viewer");
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      manifest: {
        orgId: APP_ORG,
        version: 1,
        status: "DRAFT",
        workflowIds: opts.bound ? [WF_ID] : [],
        agentBindings: [],
        permissions: [],
        configSchema: null,
        configValues: null,
        authConfig: null,
        createdBy: OWNER_ID,
        access,
        routingConfig: null,
      },
    }),
  });
}

let table: FakeAppsTable;
/** Lock row presence observed at each binding TransactWrite. */
let lockHeldAtTransact: boolean[];
let bound: boolean;

beforeEach(() => {
  resetMockRegistry();
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  cwMock.reset();
  cwMock.on(PutMetricDataCommand).resolves({});
  ddbMock.reset();
  table = new FakeAppsTable();
  table.install(ddbMock);
  lockHeldAtTransact = [];
  ddbMock.on(TransactWriteCommand).callsFake(() => {
    lockHeldAtTransact.push(table.has(LOCK_KEY));
    return {};
  });
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === process.env.WORKFLOWS_TABLE) {
      return {
        Item: {
          workflowId: input.Key.workflowId,
          orgId: APP_ORG,
          name: "Test Workflow",
          status: "DRAFT",
          ...(bound && { appId: APP_ID }),
        },
      };
    }
    return {
      Item: {
        appId: input.Key.appId,
        orgId: APP_ORG,
        name: "Test App",
        workflowIds: bound ? [WF_ID] : [],
      },
    };
  });
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

/**
 * Revokes the editor the moment the lock row is first acquired: the caller's
 * pre-lock read still shows an editor, the manifest under the lock does not.
 */
function revokeEditorOnceLockIsTaken(): void {
  const originalPut = table.put.bind(table);
  let revoked = false;
  table.put = (input) => {
    const result = originalPut(input);
    if (!revoked && String(input.Item.appId) === LOCK_KEY) {
      revoked = true;
      seedApp({ editorCanWrite: false, bound });
    }
    return result;
  };
}

const OPS = [
  { fieldName: "bindWorkflowToApp", startsBound: false },
  { fieldName: "unbindWorkflowFromApp", startsBound: true },
] as const;

describe.each(OPS)(
  "$fieldName runs under the per-app manifest lock",
  ({ fieldName, startsBound }) => {
    beforeEach(() => {
      bound = startsBound;
      seedApp({ editorCanWrite: true, bound: startsBound });
    });

    test("holds the lock across the binding write and releases it afterwards", async () => {
      await invokeHandler(makeEvent(fieldName, EDITOR_ID));

      expect(lockHeldAtTransact).toEqual([true]);
      expect(table.get(LOCK_KEY)).toBeUndefined();
      expect(getUpdateResourceCallCount()).toBe(1);
    });

    test("acquires the lock once for the whole operation (the mirror does not re-acquire)", async () => {
      await invokeHandler(makeEvent(fieldName, EDITOR_ID));

      expect(table.log.filter((l) => l === `put:${LOCK_KEY}:ok`)).toHaveLength(
        1,
      );
      expect(
        table.log.filter((l) => l === `delete:${LOCK_KEY}:ok`),
      ).toHaveLength(1);
    });

    test("mirrors the new workflow list into the manifest", async () => {
      await invokeHandler(makeEvent(fieldName, EDITOR_ID));

      expect(readMockDescriptor("agent", APP_ID).manifest.workflowIds).toEqual(
        startsBound ? [] : [WF_ID],
      );
    });

    test("refuses a caller revoked after their pre-lock read, with no binding write", async () => {
      revokeEditorOnceLockIsTaken();

      await expect(
        invokeHandler(makeEvent(fieldName, EDITOR_ID)),
      ).rejects.toThrow(/Access denied/i);

      expect(lockHeldAtTransact).toEqual([]);
      expect(getUpdateResourceCallCount()).toBe(0);
      expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
      expect(table.get(LOCK_KEY)).toBeUndefined();
    });

    test("throws a Conflict, with no binding write, when the lock stays held by another writer", async () => {
      table.seed({
        appId: LOCK_KEY,
        sortId: "LOCK",
        ownerToken: "other-writer",
        expiresAtMs: Date.now() + 60_000,
      });
      jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => {
        fn();
        return 0 as unknown as NodeJS.Timeout;
      }) as unknown as typeof setTimeout);

      await expect(
        invokeHandler(makeEvent(fieldName, EDITOR_ID)),
      ).rejects.toThrow(/app_manifest_conflict: .*modified concurrently/);

      expect(lockHeldAtTransact).toEqual([]);
      expect(getUpdateResourceCallCount()).toBe(0);
      expect(table.get(LOCK_KEY)?.ownerToken).toBe("other-writer");
    });

    test("a caller with no access never touches the lock", async () => {
      await expect(
        invokeHandler({
          ...makeEvent(fieldName, "stranger"),
          identity: {
            sub: "stranger",
            claims: { sub: "stranger", "custom:organization": "org-evil" },
          },
        } as unknown as HandlerEvent),
      ).rejects.toThrow(/Access denied/i);

      expect(table.log).toEqual([]);
    });
  },
);
