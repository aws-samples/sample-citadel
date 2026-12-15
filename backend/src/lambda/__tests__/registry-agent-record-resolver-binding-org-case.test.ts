/**
 * Organisation ids that differ only by letter case. Four apps store
 * "default" in their manifest while the agents they bind carry "Default",
 * so the strict `===` in assertAgentBindableToApp refused every bind.
 *
 * Both sides now go through utils/org-identity.ts. Organisation names are
 * reserved by exact case, so "Acme" and "acme" can be two organisations: a
 * case-only difference is accepted only when the organisations table proves
 * both strings are one organisation, and every other outcome fails closed.
 * The stored manifests are not rewritten.
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.ORGANIZATIONS_TABLE = "citadel-orgs-test";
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
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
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

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const APP_ID = "app-1";
// A 12-character Registry record id, so getApp resolves it on the recordId path.
const AGENT_ID = "agentrecid01";
const ORGS_TABLE = "citadel-orgs-test";
const NOT_FOUND = "Agent not found in registry or legacy catalog";

// The organisation of the seeded app: an admin writes its own organisation, so
// the admin caller below belongs to it (CIT-657 PR 6). The comparison under
// test is the agent's organisation against the app's.
let seededAppOrg = "Default";

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  admin = false,
) {
  const claims: Record<string, unknown> = {
    sub: "user-123",
    "custom:organization": "Default",
  };
  if (admin) {
    claims["custom:role"] = "admin";
    claims["cognito:groups"] = ["admin"];
    claims["custom:organization"] = seededAppOrg;
  }
  return {
    info: { fieldName },
    arguments: args,
    identity: { sub: "user-123", claims },
  } as unknown as HandlerEvent;
}

function seedApp(orgId: string, bound: boolean): void {
  seededAppOrg = orgId;
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      manifest: {
        orgId,
        version: 1,
        status: "DRAFT",
        workflowIds: [],
        agentBindings: bound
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

function seedAgentRecord(orgId: string): void {
  seedMockRegistry("agent", AGENT_ID, {
    name: "Bound Agent",
    description: "agent",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      orgId,
    }),
  });
}

/** What the organisations table scan returns: the live organisation names. */
function liveOrganisations(...names: string[]): void {
  ddbMock
    .on(ScanCommand, { TableName: ORGS_TABLE })
    .resolves({ Items: names.map((name) => ({ name })) });
}

/**
 * The scan result with live organisation rows (uuid orgId) and tombstone rows
 * of deleted organisation names.
 */
function organisationsWithDeleted(live: string[], deleted: string[]): void {
  const liveRows = live.map((name) => ({ orgId: `uuid-${name}`, name }));
  const tombstones = deleted.map((name) => ({
    orgId: `NAME#${name}`,
    itemType: "name_tombstone",
    name,
  }));
  // DynamoDB applies the filter server side: a scan that does not ask for
  // tombstone rows (itemType = :tombstone) never sees them.
  ddbMock.on(ScanCommand, { TableName: ORGS_TABLE }).callsFake((input) => ({
    Items: String(input.FilterExpression).includes("itemType = :tombstone")
      ? [...liveRows, ...tombstones]
      : liveRows,
  }));
}

const orgScans = () =>
  ddbMock
    .commandCalls(ScanCommand)
    .filter((c) => c.args[0].input.TableName === ORGS_TABLE);

// An admin caller, so the editor gate (covered by
// registry-agent-record-resolver-caller-org-and-last-owner.test.ts) is out of
// the way of the comparison under test.
const addAgent = () =>
  invokeHandler(
    makeEvent(
      "addAppComponent",
      {
        appId: APP_ID,
        component: {
          type: "agent",
          data: JSON.stringify({ agentId: AGENT_ID }),
        },
      },
      true,
    ),
  );

const updateBinding = () =>
  invokeHandler(
    makeEvent(
      "updateAgentBinding",
      {
        input: { appId: APP_ID, agentId: AGENT_ID, systemPromptAddition: "hi" },
      },
      true,
    ),
  );

const bindingsOf = (): Array<{ agentId: string }> =>
  readMockDescriptor("agent", APP_ID).manifest.agentBindings;

beforeEach(() => {
  resetMockRegistry();
  ebMock.reset();
  ebMock.on(PutEventsCommand).resolves({});
  ddbMock.reset();
  new FakeAppsTable().install(ddbMock);
  ddbMock.on(GetCommand, { TableName: "citadel-agents-test" }).resolves({});
  ddbMock.on(BatchGetCommand).resolves({ Responses: {} });
  liveOrganisations("Default");
  process.env.ORGANIZATIONS_TABLE = ORGS_TABLE;
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const paths = [
  {
    name: "addAppComponent",
    run: addAgent,
    seed: (orgId: string) => seedApp(orgId, false),
  },
  {
    name: "updateAgentBinding",
    run: updateBinding,
    seed: (orgId: string) => seedApp(orgId, true),
  },
] as const;

describe.each(paths)("$name: organisation ids that differ by case", (path) => {
  const { run, seed } = path;

  test("binds a 'Default' agent to an app that stores 'default'", async () => {
    seed("default");
    seedAgentRecord("Default");

    await expect(run()).resolves.toBeDefined();
    expect(bindingsOf().map((b) => b.agentId)).toEqual([AGENT_ID]);
  });

  test("binds a 'default' agent to an app that stores 'Default'", async () => {
    seed("Default");
    seedAgentRecord("default");

    await expect(run()).resolves.toBeDefined();
  });

  test("binds a legacy agents-table row whose org differs by case", async () => {
    seed("default");
    ddbMock.on(GetCommand, { TableName: "citadel-agents-test" }).resolves({
      Item: { agentId: AGENT_ID, state: "active", orgId: "Default" },
    });

    await expect(run()).resolves.toBeDefined();
  });

  test("an exact-case match binds without reading the organisations table", async () => {
    seed("Default");
    seedAgentRecord("Default");

    await expect(run()).resolves.toBeDefined();
    expect(orgScans()).toHaveLength(0);
  });

  test("refuses when 'default' and 'Default' are two live organisations", async () => {
    liveOrganisations("Default", "default");
    seed("default");
    seedAgentRecord("Default");

    await expect(run()).rejects.toThrow(NOT_FOUND);
    expect(getUpdateResourceCallCount()).toBe(0);
  });

  // CIT-589: "Default" belonged to a deleted organisation and "default" was
  // created afterwards. A stale "Default" must not bind to the live "default".
  test("refuses an agent whose org is a deleted organisation's name, on an app of the live case variant", async () => {
    organisationsWithDeleted(["default"], ["Default"]);
    seed("default");
    seedAgentRecord("Default");

    await expect(run()).rejects.toThrow(NOT_FOUND);
    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("refuses an app whose org is a deleted organisation's name, for an agent of the live case variant", async () => {
    organisationsWithDeleted(["default"], ["Default"]);
    seed("Default");
    seedAgentRecord("default");

    await expect(run()).rejects.toThrow(NOT_FOUND);
    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("still binds a mis-cased live name when another organisation was deleted", async () => {
    organisationsWithDeleted(["Default"], ["Acme"]);
    seed("default");
    seedAgentRecord("Default");

    await expect(run()).resolves.toBeDefined();
  });

  test("refuses when the organisations table does not list the name", async () => {
    liveOrganisations("Other");
    seed("default");
    seedAgentRecord("Default");

    await expect(run()).rejects.toThrow(NOT_FOUND);
    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("refuses when the organisations table cannot be read", async () => {
    ddbMock
      .on(ScanCommand, { TableName: ORGS_TABLE })
      .rejects(new Error("AccessDeniedException"));
    seed("default");
    seedAgentRecord("Default");

    await expect(run()).rejects.toThrow(NOT_FOUND);
    expect(getUpdateResourceCallCount()).toBe(0);
  });

  test("refuses when no organisations table is configured", async () => {
    delete process.env.ORGANIZATIONS_TABLE;
    seed("default");
    seedAgentRecord("Default");

    await expect(run()).rejects.toThrow(NOT_FOUND);
    expect(orgScans()).toHaveLength(0);
  });

  test("an organisation that differs by more than case is refused without a lookup", async () => {
    seed("default");
    seedAgentRecord("Defaults");

    await expect(run()).rejects.toThrow(NOT_FOUND);
    expect(orgScans()).toHaveLength(0);
  });
});

describe("getApp: bound agent names across a case-only org difference", () => {
  const nameOf = async (): Promise<string | undefined> => {
    const app = (await invokeHandler(
      makeEvent("getApp", { appId: APP_ID }, true),
    )) as { agentBindings: Array<{ name?: string }> };
    return app.agentBindings[0].name;
  };

  test("resolves the agent name when the live organisation proves one org", async () => {
    seedApp("default", true);
    seedAgentRecord("Default");

    await expect(nameOf()).resolves.toBe("Bound Agent");
  });

  test("leaves the name unset when two live organisations differ by case", async () => {
    liveOrganisations("Default", "default");
    seedApp("default", true);
    seedAgentRecord("Default");

    await expect(nameOf()).resolves.toBeUndefined();
  });
});
