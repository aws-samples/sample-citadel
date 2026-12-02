/**
 * CIT-486 (Continuum LOW 01a233d757d57f): `addAppComponent` and
 * `updateAgentBinding` bound any agent id to an app with no organisation
 * check, and `addAppComponent` had no kind check either.
 *
 * Both paths now resolve the bound record inside the app's manifest lock and
 * require: kind `agent`, and the app's organisation or the explicit
 * `ALL_ORGS` sentinel. An unreadable record fails closed.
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

/** Controls injected into the registry mock (names start with `mock`). */
const mockHooks: {
  resolveError?: Error;
  onAgentLookup?: (id: string) => void;
} = {};

jest.mock("../../services/registry-service", () => {
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  const actual = jest.requireActual("../../services/registry-service");
  const build = () => {
    const svc = getMockRegistryService();
    return {
      ...svc,
      async resolveRecordId(type: string, id: string) {
        mockHooks.onAgentLookup?.(id);
        if (mockHooks.resolveError) throw mockHooks.resolveError;
        return svc.resolveRecordId(type, id);
      },
    };
  };
  return {
    RegistryService: jest.fn().mockImplementation(build),
    getRegistryService: jest.fn(build),
    _resetRegistryService: jest.fn(),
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

import {
  handler,
  addAppComponent,
  updateAgentBinding,
} from "../registry-agent-record-resolver";
import { RecordResolutionTimeoutError } from "../../services/registry-service";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const APP_ID = "app-1";
const LOCK_KEY = `${APP_ID}#LOCK`;
const APP_ORG = "org-1";
const OTHER_ORG = "org-2";
const ALL_ORGS = "All Organizations";
const AGENT_ID = "agent-1";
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

function seedApp(opts: { orgId?: string | null; bound?: boolean } = {}): void {
  const orgId = opts.orgId === undefined ? APP_ORG : opts.orgId;
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      manifest: {
        ...(orgId !== null && { orgId }),
        version: 1,
        status: "DRAFT",
        workflowIds: [],
        agentBindings: opts.bound
          ? [{ agentId: AGENT_ID, status: "DESIGN", addedAt: "2024-01-01" }]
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

function seedAgentRecord(
  descriptor: Record<string, unknown>,
  id: string = AGENT_ID,
): void {
  seedMockRegistry("agent", id, {
    name: "Bound Agent",
    description: "agent",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify(descriptor),
  });
}

function seedLegacyRow(item: Record<string, unknown> | undefined): void {
  ddbMock
    .on(GetCommand, { TableName: "citadel-agents-test" })
    .resolves(item ? { Item: { agentId: AGENT_ID, ...item } } : {});
}

const addAgent = (data: Record<string, unknown> = { agentId: AGENT_ID }) =>
  invokeHandler(
    makeEvent("addAppComponent", {
      appId: APP_ID,
      component: { type: "agent", data: JSON.stringify(data) },
    }),
  );

const updateBinding = () =>
  invokeHandler(
    makeEvent("updateAgentBinding", {
      input: { appId: APP_ID, agentId: AGENT_ID, systemPromptAddition: "hi" },
    }),
  );

const bindingsOf = (): Array<{ agentId: string }> =>
  readMockDescriptor("agent", APP_ID).manifest.agentBindings;

let table: FakeAppsTable;

beforeEach(() => {
  resetMockRegistry();
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  ddbMock.reset();
  table = new FakeAppsTable();
  table.install(ddbMock);
  seedLegacyRow(undefined);
  delete mockHooks.resolveError;
  delete mockHooks.onAgentLookup;
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

// Each case runs through BOTH mutation paths. `bound` seeds the binding that
// updateAgentBinding needs to find; addAppComponent starts from no bindings.
const paths = [
  {
    name: "addAppComponent",
    run: () => addAgent(),
    seed: (o: Parameters<typeof seedApp>[0] = {}) =>
      seedApp({ ...o, bound: false }),
  },
  {
    name: "updateAgentBinding",
    run: () => updateBinding(),
    seed: (o: Parameters<typeof seedApp>[0] = {}) =>
      seedApp({ ...o, bound: true }),
  },
] as const;

describe.each(paths)("$name: binding guard (CIT-486)", ({ run, seed }) => {
  describe("registry-resolved agent", () => {
    test("binds an agent from the app's organisation", async () => {
      seed();
      seedAgentRecord({ citadelKind: "agent", orgId: APP_ORG });

      await expect(run()).resolves.toBeDefined();
      expect(bindingsOf().map((b) => b.agentId)).toEqual([AGENT_ID]);
    });

    test("binds an ALL_ORGS system-shared agent", async () => {
      seed();
      seedAgentRecord({ citadelKind: "agent", orgId: ALL_ORGS });

      await expect(run()).resolves.toBeDefined();
    });

    test("refuses an agent from another organisation without writing", async () => {
      seed();
      seedAgentRecord({ citadelKind: "agent", orgId: OTHER_ORG });

      await expect(run()).rejects.toThrow(NOT_FOUND);
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("the cross-org refusal does not reveal that the id exists", async () => {
      seed();
      seedAgentRecord({ citadelKind: "agent", orgId: OTHER_ORG });
      const crossOrg = await run().catch((e: Error) => e.message);

      resetMockRegistry();
      seed();
      const unknown = await run().catch((e: Error) => e.message);

      expect(crossOrg).toBe(unknown);
    });

    test("refuses an agent record with no orgId (fails closed)", async () => {
      seed();
      seedAgentRecord({ citadelKind: "agent" });

      await expect(run()).rejects.toThrow(NOT_FOUND);
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("refuses an agent record whose orgId is the empty string", async () => {
      seed();
      seedAgentRecord({ citadelKind: "agent", orgId: "" });

      await expect(run()).rejects.toThrow(NOT_FOUND);
    });

    test("refuses a record of kind app", async () => {
      seed();
      seedAgentRecord({ citadelKind: "app", orgId: APP_ORG });

      await expect(run()).rejects.toThrow("only agents can be bound to an app");
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("refuses a record of kind tool", async () => {
      seed();
      seedAgentRecord({ citadelKind: "tool", orgId: APP_ORG });

      await expect(run()).rejects.toThrow("only agents can be bound to an app");
    });

    test("refuses an app-shaped record that has no explicit kind", async () => {
      seed();
      seedAgentRecord({
        appId: "x",
        orgId: APP_ORG,
        manifest: { agentBindings: [] },
      });

      await expect(run()).rejects.toThrow("only agents can be bound to an app");
    });
  });

  describe("fail closed when the record cannot be read", () => {
    test("a lookup error other than not-found refuses the bind", async () => {
      seed();
      seedAgentRecord({ citadelKind: "agent", orgId: APP_ORG });
      mockHooks.resolveError = new Error("ThrottlingException: slow down");

      await expect(run()).rejects.toThrow("Agent could not be verified");
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("a resolution timeout is surfaced, not treated as success", async () => {
      seed();
      mockHooks.resolveError = new RecordResolutionTimeoutError(
        "agent",
        AGENT_ID,
      );

      await expect(run()).rejects.toBeInstanceOf(RecordResolutionTimeoutError);
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("no registry record and no legacy row refuses the bind", async () => {
      seed();

      await expect(run()).rejects.toThrow(NOT_FOUND);
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("a failing legacy-table read refuses the bind", async () => {
      seed();
      ddbMock
        .on(GetCommand, { TableName: "citadel-agents-test" })
        .rejects(Object.assign(new Error("denied"), { name: "AccessDenied" }));

      await expect(run()).rejects.toThrow();
      expect(getUpdateResourceCallCount()).toBe(0);
    });
  });

  describe("legacy agents-table agent (no registry record)", () => {
    test("binds a legacy agent from the app's organisation", async () => {
      seed();
      seedLegacyRow({ state: "active", orgId: APP_ORG });

      await expect(run()).resolves.toBeDefined();
    });

    test("binds a legacy ALL_ORGS agent", async () => {
      seed();
      seedLegacyRow({ state: "active", orgId: ALL_ORGS });

      await expect(run()).resolves.toBeDefined();
    });

    test("refuses a legacy agent from another organisation", async () => {
      seed();
      seedLegacyRow({ state: "active", orgId: OTHER_ORG });

      await expect(run()).rejects.toThrow(NOT_FOUND);
      expect(getUpdateResourceCallCount()).toBe(0);
    });

    test("refuses a legacy row with no orgId (fails closed)", async () => {
      seed();
      seedLegacyRow({ state: "active" });

      await expect(run()).rejects.toThrow(NOT_FOUND);
    });
  });

  test("the agent is resolved while the app's manifest lock is held", async () => {
    seed();
    seedAgentRecord({ citadelKind: "agent", orgId: APP_ORG });
    const lockHeldAtLookup: boolean[] = [];
    mockHooks.onAgentLookup = () => {
      lockHeldAtLookup.push(table.has(LOCK_KEY));
    };

    await run();

    expect(lockHeldAtLookup).toEqual([true]);
    expect(table.has(LOCK_KEY)).toBe(false);
  });
});

describe("addAppComponent: agentId input", () => {
  test.each([
    ["missing", {}],
    ["empty", { agentId: "" }],
    ["not a string", { agentId: 42 }],
  ])("refuses a %s agentId before any lookup", async (_label, data) => {
    seedApp();
    const lookups: string[] = [];
    mockHooks.onAgentLookup = (id) => lookups.push(id);

    await expect(addAgent(data)).rejects.toThrow("agentId is required");
    expect(lookups).toEqual([]);
    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("permission components are unaffected by the agent guard", async () => {
    seedApp();

    await expect(
      invokeHandler(
        makeEvent("addAppComponent", {
          appId: APP_ID,
          component: {
            type: "permission",
            data: JSON.stringify({
              permissionId: "perm-1",
              actions: ["s3:GetObject"],
              resources: ["arn:aws:s3:::bucket/*"],
            }),
          },
        }),
      ),
    ).resolves.toBeDefined();
  });
});

// ensureAppAgentBindings reaches both cores without an AppSync event (no
// editor gate), so the org guard is the only tenant check on that route.
describe("server-internal calls without an event (ensureAppAgentBindings route)", () => {
  test("addAppComponent refuses a cross-org agent", async () => {
    seedApp();
    seedAgentRecord({ citadelKind: "agent", orgId: OTHER_ORG });

    await expect(
      addAppComponent(
        APP_ID,
        { type: "agent", data: JSON.stringify({ agentId: AGENT_ID }) },
        "user-123",
      ),
    ).rejects.toThrow(NOT_FOUND);
    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("updateAgentBinding refuses a cross-org agent", async () => {
    seedApp({ bound: true });
    seedAgentRecord({ citadelKind: "agent", orgId: OTHER_ORG });

    await expect(
      updateAgentBinding(
        { appId: APP_ID, agentId: AGENT_ID, systemPromptAddition: "hi" },
        "user-123",
      ),
    ).rejects.toThrow(NOT_FOUND);
    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test.each([
    ["addAppComponent", "add"],
    ["updateAgentBinding", "update"],
  ])("%s refuses when the app has no organisation", async (_n, which) => {
    seedApp({ orgId: null, bound: which === "update" });
    seedAgentRecord({ citadelKind: "agent", orgId: ALL_ORGS });

    const call =
      which === "add"
        ? addAppComponent(
            APP_ID,
            { type: "agent", data: JSON.stringify({ agentId: AGENT_ID }) },
            "user-123",
          )
        : updateAgentBinding(
            { appId: APP_ID, agentId: AGENT_ID, systemPromptAddition: "hi" },
            "user-123",
          );

    await expect(call).rejects.toThrow("the app's organisation is unknown");
    expect(getUpdateResourceCallCount()).toBe(0);
  });
});
