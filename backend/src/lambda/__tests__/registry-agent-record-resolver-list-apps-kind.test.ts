/**
 * CIT-544: listApps must show apps only.
 *
 * listApps reads the AppsTable `#META` mirror, never the registry, so a META
 * row written for an agent record (older reconciler runs, the fabricator) put
 * that agent in Agent Apps. META rows now carry `citadelKind` and both read
 * paths (admin Scan, OrgIndex Query) keep a row when it has no `citadelKind`
 * (legacy, written before the stamp) or `citadelKind = app`.
 *
 * The AppsTable is the in-memory fake (fixtures/fake-apps-table.ts), which
 * evaluates the kind filter, so these tests exercise the real resolver paths
 * and the filter strings together. Unstamped rows of agent records still list
 * until the sweep script (scripts/sweep-kind-mismatches.ts) removes them: the
 * listing has no registry call to tell them apart.
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.AWS_REGION = "us-east-1";

import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";

mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import { resetMockRegistry } from "./fixtures/registry-service-mock";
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
const invokeHandler = handler as (
  event: HandlerEvent,
) => Promise<{ items: Array<{ appId: string }> }>;

const ORG = "org-1";

function metaRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    sortId: "METADATA",
    orgId: ORG,
    name: "n",
    description: "",
    status: "DRAFT",
    workflowIds: [],
    routingConfig: "",
    createdBy: "u1",
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    version: 1,
    ...over,
  };
}

const adminEvent = (): HandlerEvent =>
  ({
    info: { fieldName: "listApps" },
    arguments: { orgId: "All Organizations" },
    identity: {
      sub: "admin-1",
      "custom:role": "admin",
      "cognito:groups": ["admin"],
      claims: { sub: "admin-1", "custom:role": "admin" },
    },
  }) as unknown as HandlerEvent;

const orgEvent = (): HandlerEvent =>
  ({
    info: { fieldName: "listApps" },
    arguments: { orgId: ORG },
    identity: {
      sub: "user-1",
      claims: { sub: "user-1", "custom:organization": ORG },
    },
  }) as unknown as HandlerEvent;

let table: FakeAppsTable;

beforeEach(() => {
  resetMockRegistry();
  ddbMock.reset();
  table = new FakeAppsTable();
  table.install(ddbMock);
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});

  table.seed(metaRow({ appId: "app-stamped", citadelKind: "app" }));
  table.seed(metaRow({ appId: "app-legacy" })); // no citadelKind (pre-stamp)
  table.seed(metaRow({ appId: "agent-stamped", citadelKind: "agent" }));
  table.seed(metaRow({ appId: "tool-stamped", citadelKind: "tool" }));
  // Non-META rows on the same table never list.
  table.seed({ appId: "app-stamped#APIKEY#k1", sortId: "APIKEY#k1" });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("listApps keeps apps and drops rows stamped as another kind", () => {
  test("admin all-organisations scan lists stamped and unstamped app rows only", async () => {
    const result = await invokeHandler(adminEvent());
    expect(result.items.map((a) => a.appId).sort()).toEqual([
      "app-legacy",
      "app-stamped",
    ]);
  });

  test("org-scoped OrgIndex query lists stamped and unstamped app rows only", async () => {
    const result = await invokeHandler(orgEvent());
    expect(result.items.map((a) => a.appId).sort()).toEqual([
      "app-legacy",
      "app-stamped",
    ]);
  });

  test("a row whose citadelKind is missing still lists (legacy rows are not hidden)", async () => {
    const result = await invokeHandler(adminEvent());
    expect(result.items.some((a) => a.appId === "app-legacy")).toBe(true);
  });
});
