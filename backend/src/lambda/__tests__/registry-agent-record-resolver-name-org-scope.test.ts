/**
 * CIT-737 (Continuum 01a257e4915f): another organisation's agent record that
 * carries the same name as this organisation's legacy-only agent (a row in the
 * agents table with no registry record) used to shadow it. The name resolved
 * over the whole registry to the foreign record, the CIT-486 guard refused it,
 * and the legacy row was never consulted, so bind and READY failed with "not
 * found". Name resolution is now scoped to the app's organisation (or
 * ALL_ORGS), so the lookup misses and the legacy row answers.
 *
 * Name resolution runs through the REAL RegistryService.resolveRecordId over a
 * mocked SDK; the other registry calls use the in-memory registry fixture.
 * Synthetic ids only.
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
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  seedMockRegistry,
  resetMockRegistry,
  getUpdateResourceCallCount,
  readMockDescriptor,
} from "./fixtures/registry-service-mock";
import { FakeAppsTable } from "./fixtures/fake-apps-table";

// The SDK the real RegistryService talks to. `mockSdkRecords` is what the
// registry "contains" for name enumeration and record reads.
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
  const build = () => {
    const svc = getMockRegistryService();
    return {
      ...svc,
      resolveRecordId: (type: string, id: string, scope?: unknown) =>
        realService().resolveRecordId(type, id, scope),
    };
  };
  return {
    RegistryService: jest.fn().mockImplementation(build),
    getRegistryService: jest.fn(build),
    _resetRegistryService: jest.fn(() => {
      real = undefined;
    }),
    isRegistryEnabled: jest.fn(() => true),
    TypeMismatchError: actual.TypeMismatchError,
    RegistryLifecycleError: actual.RegistryLifecycleError,
    RecordResolutionTimeoutError: actual.RecordResolutionTimeoutError,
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

// The real module has no `_resetRegistryService`; the `jest.mock` factory above
// supplies it, so read it from the mocked module (typed) instead of importing it.
const { _resetRegistryService } = jest.requireMock(
  "../../services/registry-service",
) as { _resetRegistryService: () => void };

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const APP_ID = "app-1";
const APP_ORG = "org-1";
const OTHER_ORG = "org-2";
const ALL_ORGS = "All Organizations";
// A human-readable id: no 12-character recordId shape, so it resolves by name.
const NAME = "legacy_email_validator";
const FOREIGN_RECORD = "foreignrec01";
const OWN_RECORD = "ownrecord001";
const NOT_FOUND = "Agent not found in registry or legacy catalog";

function makeEvent(fieldName: string, args: Record<string, unknown>) {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "user-123",
      claims: { sub: "user-123", "custom:organization": APP_ORG },
    },
  } as unknown as HandlerEvent;
}

function seedApp(opts: { bound?: boolean } = {}): void {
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
        workflowIds: [],
        agentBindings: opts.bound
          ? [{ agentId: NAME, status: "DESIGN", addedAt: "2024-01-01" }]
          : [],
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

/** A registry agent record named NAME, visible to both the SDK and the fixture. */
function seedNamedAgent(recordId: string, orgId: string): void {
  const descriptor = {
    citadelKind: "agent",
    manifest: { name: NAME, tools: [] },
    orgId,
    state: "active",
  };
  mockSdkRecords.push({ recordId, name: NAME, descriptor });
  seedMockRegistry("agent", recordId, {
    name: NAME,
    description: "agent",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify(descriptor),
  });
}

function seedLegacyRow(item: Record<string, unknown> | undefined): void {
  ddbMock
    .on(GetCommand, { TableName: "citadel-agents-test" })
    .resolves(item ? { Item: { agentId: NAME, ...item } } : {});
}

const addAgent = () =>
  invokeHandler(
    makeEvent("addAppComponent", {
      appId: APP_ID,
      component: { type: "agent", data: JSON.stringify({ agentId: NAME }) },
    }),
  );

const updateBinding = (status?: string) =>
  invokeHandler(
    makeEvent("updateAgentBinding", {
      input: {
        appId: APP_ID,
        agentId: NAME,
        ...(status ? { status } : { systemPromptAddition: "hi" }),
      },
    }),
  );

const bindingsOf = (): Array<{ agentId: string; status: string }> =>
  readMockDescriptor("agent", APP_ID).manifest.agentBindings;

let table: FakeAppsTable;

beforeEach(() => {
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
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  ddbMock.reset();
  table = new FakeAppsTable();
  table.install(ddbMock);
  seedLegacyRow(undefined);
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const paths = [
  {
    name: "addAppComponent",
    run: () => addAgent(),
    seed: () => seedApp({ bound: false }),
  },
  {
    name: "updateAgentBinding",
    run: () => updateBinding(),
    seed: () => seedApp({ bound: true }),
  },
] as const;

describe.each(paths)(
  "$name: name resolution is scoped to the app's organisation (CIT-737)",
  ({ run, seed }) => {
    test("binds the organisation's legacy agent although another organisation registered a record with the same name", async () => {
      seed();
      seedNamedAgent(FOREIGN_RECORD, OTHER_ORG);
      seedLegacyRow({ orgId: APP_ORG, state: "active" });

      await expect(run()).resolves.toBeDefined();
      expect(bindingsOf().map((b) => b.agentId)).toEqual([NAME]);
    });

    test("still refuses when the only match is another organisation's record and there is no legacy row", async () => {
      seed();
      seedNamedAgent(FOREIGN_RECORD, OTHER_ORG);

      await expect(run()).rejects.toThrow(NOT_FOUND);
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("still refuses another organisation's legacy row when a foreign record has the name", async () => {
      seed();
      seedNamedAgent(FOREIGN_RECORD, OTHER_ORG);
      seedLegacyRow({ orgId: OTHER_ORG, state: "active" });

      await expect(run()).rejects.toThrow(NOT_FOUND);
    });

    test("binds a record of the app's own organisation by name (the registry record answers, not the legacy row)", async () => {
      seed();
      seedNamedAgent(FOREIGN_RECORD, OTHER_ORG);
      seedNamedAgent(OWN_RECORD, APP_ORG);

      await expect(run()).resolves.toBeDefined();
      expect(bindingsOf().map((b) => b.agentId)).toEqual([NAME]);
    });

    test("binds an ALL_ORGS system agent by name", async () => {
      seed();
      seedNamedAgent(OWN_RECORD, ALL_ORGS);

      await expect(run()).resolves.toBeDefined();
    });
  },
);

describe("updateAgentBinding READY gate (CIT-737)", () => {
  test("marks the organisation's legacy agent READY although another organisation registered a record with the same name", async () => {
    seedApp({ bound: true });
    seedNamedAgent(FOREIGN_RECORD, OTHER_ORG);
    seedLegacyRow({
      orgId: APP_ORG,
      state: "active",
      registryStatus: "APPROVED",
    });

    await expect(updateBinding("READY")).resolves.toBeDefined();
    expect(bindingsOf()).toEqual([
      expect.objectContaining({ agentId: NAME, status: "READY" }),
    ]);
  });

  test("the READY decision reads the legacy row's state, not the foreign record's", async () => {
    seedApp({ bound: true });
    seedNamedAgent(FOREIGN_RECORD, OTHER_ORG);
    seedLegacyRow({ orgId: APP_ORG, state: "inactive" });

    await expect(updateBinding("READY")).rejects.toThrow(
      "Agent must be active before it can be marked as ready",
    );
  });
});
