/**
 * CIT-865 (remainder of CIT-864): bindWorkflowToApp and unbindWorkflowFromApp
 * rewrite the app manifest through the registry mirror, which settles an
 * APPROVED or REJECTED record on DRAFT. Before this fix the AppsTable row kept
 * the old status, so listApps (which reads the row only) showed an approved
 * app that the publish handler refuses. The mirror is the one
 * commitManifestMutation applies: conditional, never over a PUBLISHED row,
 * never a row creation, and a failure never fails the bind or unbind.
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
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const cwMock = mockClient(CloudWatchClient);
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

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue(undefined),
}));

// The workflow write gate is covered by
// registry-agent-record-resolver-workflow-binding-write-gate.test.ts; this
// suite is about the status mirror, so the gate allows here.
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

function makeEvent(fieldName: string): HandlerEvent {
  return {
    info: { fieldName },
    arguments: { appId: APP_ID, workflowId: WF_ID },
    identity: {
      sub: OWNER_ID,
      claims: { sub: OWNER_ID, "custom:organization": APP_ORG },
    },
  } as unknown as HandlerEvent;
}

const bind = () => makeEvent("bindWorkflowToApp");
const unbind = () => makeEvent("unbindWorkflowFromApp");

function seedApp(registryStatus: string, bound: boolean): void {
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
        workflowIds: bound ? [WF_ID] : [],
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
            grantedBy: OWNER_ID,
          },
        },
        routingConfig: null,
      },
    }),
  });
}

let table: FakeAppsTable;
let workflowBound: boolean;

function seedRow(status: string, bound: boolean): void {
  workflowBound = bound;
  table.seed({
    appId: APP_ID,
    sortId: "METADATA",
    orgId: APP_ORG,
    name: "Test App",
    status,
    workflowIds: bound ? [WF_ID] : [],
    updatedAt: "2026-12-03T00:38:05.297Z",
  });
}

beforeEach(() => {
  resetMockRegistry();
  setUpdateResourceSettlesToDraft(true);
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  cwMock.reset();
  cwMock.on(PutMetricDataCommand).resolves({});
  ddbMock.reset();
  table = new FakeAppsTable();
  table.install(ddbMock);
  workflowBound = false;
  ddbMock.on(TransactWriteCommand).resolves({});
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === process.env.WORKFLOWS_TABLE) {
      return {
        Item: {
          workflowId: input.Key.workflowId,
          orgId: APP_ORG,
          name: "Test Workflow",
          status: "DRAFT",
          ...(workflowBound && { appId: APP_ID }),
        },
      };
    }
    const row = table.get(String(input.Key.appId));
    return row ? { Item: { ...row } } : {};
  });
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function registryStatus(): Promise<string | undefined> {
  const record = await getMockRegistryService().getResource("agent", APP_ID);
  return record?.status;
}

describe("a demoting bind or unbind is mirrored to the AppsTable row (CIT-865)", () => {
  test.each([
    ["bindWorkflowToApp", bind, false],
    ["unbindWorkflowFromApp", unbind, true],
  ] as const)(
    "%s on an APPROVED app leaves the row at DRAFT",
    async (_name, makeCall, startsBound) => {
      seedApp("APPROVED", startsBound);
      seedRow("APPROVED", startsBound);

      await invokeHandler(makeCall());

      expect(await registryStatus()).toBe("DRAFT");
      expect(table.get(APP_ID)?.status).toBe("DRAFT");
    },
  );

  test.each([
    ["bindWorkflowToApp", bind, false],
    ["unbindWorkflowFromApp", unbind, true],
  ] as const)(
    "%s on a REJECTED app leaves the row at DRAFT",
    async (_name, makeCall, startsBound) => {
      seedApp("REJECTED", startsBound);
      seedRow("REJECTED", startsBound);

      await invokeHandler(makeCall());

      expect(table.get(APP_ID)?.status).toBe("DRAFT");
    },
  );

  test.each([
    ["bindWorkflowToApp", bind, false],
    ["unbindWorkflowFromApp", unbind, true],
  ] as const)(
    "%s is refused for a PUBLISHED row, which stays PUBLISHED with no status write",
    async (_name, makeCall, startsBound) => {
      seedApp("APPROVED", startsBound);
      seedRow("PUBLISHED", startsBound);

      await expect(invokeHandler(makeCall())).rejects.toThrow(/PUBLISHED/);

      expect(table.get(APP_ID)?.status).toBe("PUBLISHED");
      expect(await registryStatus()).toBe("APPROVED");
      expect(table.log.filter((l) => l.startsWith("demote:"))).toEqual([]);
    },
  );

  test("the mirror never overwrites a row that was published after the bind read it", async () => {
    seedApp("APPROVED", false);
    seedRow("APPROVED", false);
    // The app is published after the binding service read the row and before
    // the status mirror: the row turns PUBLISHED at the binding write.
    ddbMock.on(TransactWriteCommand).callsFake(() => {
      table.seed({ ...table.get(APP_ID)!, status: "PUBLISHED" });
      return {};
    });

    await invokeHandler(bind());

    expect(await registryStatus()).toBe("DRAFT");
    expect(table.get(APP_ID)?.status).toBe("PUBLISHED");
    expect(table.log).toContain(`demote:${APP_ID}:denied`);
  });

  test("a bind on an app that is already DRAFT writes no status to the row", async () => {
    seedApp("DRAFT", false);
    seedRow("DRAFT", false);

    await invokeHandler(bind());

    expect(table.log.filter((l) => l.startsWith("demote:"))).toEqual([]);
    expect(table.get(APP_ID)?.status).toBe("DRAFT");
  });

  test("an idempotent bind (already bound) changes neither the record nor the row", async () => {
    seedApp("APPROVED", true);
    seedRow("APPROVED", true);
    workflowBound = true;

    await invokeHandler(bind());

    expect(await registryStatus()).toBe("APPROVED");
    expect(table.get(APP_ID)?.status).toBe("APPROVED");
  });

  test("a bind that leaves the record APPROVED writes no status to the row", async () => {
    setUpdateResourceSettlesToDraft(false);
    seedApp("APPROVED", false);
    seedRow("APPROVED", false);

    await invokeHandler(bind());

    expect(table.get(APP_ID)?.status).toBe("APPROVED");
  });

  test("a failed mirror write does not fail the bind", async () => {
    seedApp("APPROVED", false);
    seedRow("APPROVED", false);
    ddbMock.on(UpdateCommand).callsFake((input) => {
      if (String(input.ConditionExpression ?? "").includes(":published")) {
        throw new Error("ddb throttled");
      }
      return table.update(input);
    });

    await expect(invokeHandler(bind())).resolves.toBeDefined();

    expect(await registryStatus()).toBe("DRAFT");
  });
});
