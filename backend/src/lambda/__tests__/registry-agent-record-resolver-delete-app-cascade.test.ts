/**
 * CIT-536 / CIT-541: deleteApp refuses published apps and finishes the
 * delete cascade.
 *
 * Guards (all run before the first destructive write, zero side effects when
 * they refuse):
 *   - kind guard: only app records (an agent or tool recordId is "not found")
 *   - owner or admin access (assertManifestOwnerAccess)
 *   - published signals: METADATA status PUBLISHED, an apiId, a key row that
 *     is not REVOKED, manifest.status PUBLISHED; an unreadable metadata row
 *     or key query fails closed
 *   - the D3 delete audit row is written first and fails the delete closed
 *
 * Cascade, in order: audit row, revoke authority unit (row kept), unbind
 * workflows (appId cleared, workflows kept), delete REVOKED key rows,
 * registry delete (point of no return), agents-table projection row,
 * METADATA row, app.deleted event. Bound agents are never deleted. Running
 * executions of the app's workflows produce a warning, never a refusal.
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EXECUTIONS_TABLE = "citadel-executions-test";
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
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ebMock = mockClient(EventBridgeClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

import {
  seedMockRegistry,
  resetMockRegistry,
  getDeleteResourceCallCount,
} from "./fixtures/registry-service-mock";

// Shared call-order log. Names must start with `mock` to be reachable from
// the hoisted jest.mock factories.
const mockOrder: string[] = [];
let mockRegistryDeleteError: Error | undefined;

jest.mock("../../services/registry-service", () => {
  const { getMockRegistryService } = jest.requireActual(
    "./fixtures/registry-service-mock",
  );
  const actual = jest.requireActual("../../services/registry-service");
  const withOrder = () => {
    const svc = getMockRegistryService();
    const original = svc.deleteResource.bind(svc);
    svc.deleteResource = async (...args: unknown[]) => {
      mockOrder.push("registry:delete");
      if (mockRegistryDeleteError) throw mockRegistryDeleteError;
      return original(...args);
    };
    return svc;
  };
  return {
    RegistryService: jest.fn().mockImplementation(withOrder),
    getRegistryService: jest.fn(withOrder),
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

const mockRevokeFabricatorAuthority = jest.fn();
jest.mock("../registry-agent-authority-lifecycle", () => ({
  grantFabricatorAuthority: jest.fn().mockResolvedValue(undefined),
  revokeFabricatorAuthority: (...args: unknown[]) =>
    mockRevokeFabricatorAuthority(...args),
}));

const mockRecordDeleteAudit = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  recordDeleteAudit: (...args: unknown[]) => mockRecordDeleteAudit(...args),
}));

import { handler } from "../registry-agent-record-resolver";
import { LedgerWriteError } from "../../utils/governance-ledger-writer";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const APP_ID = "app-1";
const APP_ORG = "org-1";
const OWNER_ID = "owner-user";
const EDITOR_ID = "editor-user";
const APPS = "citadel-apps-test";
const WORKFLOWS = "citadel-workflows-test";
const AGENTS = "citadel-agents-test";
const EXECUTIONS = "citadel-executions-test";
const AUTHORITY = "test-authority-units";

type Row = Record<string, unknown>;

interface World {
  meta: Row | undefined;
  keys: Row[];
  executions: Record<string, Row[]>;
  /** Table-scoped failures, keyed `<Command>:<table>`. */
  failures: Record<string, Error>;
}

let world: World;

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  opts: { userId: string; orgId?: string; groups?: string[] },
) {
  const claims: Record<string, unknown> = { sub: opts.userId };
  if (opts.orgId !== undefined) claims["custom:organization"] = opts.orgId;
  if (opts.groups !== undefined) claims["cognito:groups"] = opts.groups;
  return {
    info: { fieldName },
    arguments: args,
    identity: { sub: opts.userId, claims },
  } as unknown as HandlerEvent;
}

const ownerEvent = () =>
  makeEvent(
    "deleteApp",
    { appId: APP_ID },
    { userId: OWNER_ID, orgId: APP_ORG },
  );
const adminEvent = () =>
  makeEvent(
    "deleteApp",
    { appId: APP_ID },
    { userId: "admin-1", orgId: "other-org", groups: ["admin"] },
  );

function seedApp(
  opts: {
    manifest?: Record<string, unknown>;
    descriptor?: Record<string, unknown>;
    status?: string;
  } = {},
) {
  seedMockRegistry("agent", APP_ID, {
    name: "Test App",
    description: "Test",
    status: opts.status ?? "DRAFT",
    customDescriptorContent: JSON.stringify({
      appId: APP_ID,
      ...opts.descriptor,
      manifest: {
        orgId: APP_ORG,
        version: 1,
        status: "DRAFT",
        workflowIds: [],
        agentBindings: [],
        permissions: [],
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
        ...opts.manifest,
      },
    }),
  });
}

function metaRow(extra: Row = {}): Row {
  return {
    appId: APP_ID,
    groupId: `APP#${APP_ID}`,
    sortId: "METADATA",
    status: "DRAFT",
    orgId: APP_ORG,
    workflowIds: [],
    ...extra,
  };
}

function keyRow(keyId: string, status: string): Row {
  return {
    appId: `${APP_ID}#APIKEY#${keyId}`,
    groupId: `APP#${APP_ID}`,
    sortId: `APIKEY#${keyId}`,
    keyId,
    status,
    keyHash: "0123456789abcdef0123456789abcdef0123456789abcdef",
  };
}

function fail(command: string, table: string, message = "boom") {
  world.failures[`${command}:${table}`] = new Error(message);
}

function failIfRigged(command: string, table: unknown) {
  const err = world.failures[`${command}:${String(table)}`];
  if (err) throw err;
}

function installWorld() {
  ddbMock.reset();
  ddbMock.on(GetCommand).callsFake(async (input) => {
    failIfRigged("Get", input.TableName);
    if (input.TableName === APPS && input.Key?.appId === APP_ID) {
      return { Item: world.meta };
    }
    return {};
  });
  ddbMock.on(QueryCommand).callsFake(async (input) => {
    failIfRigged("Query", input.TableName);
    if (input.TableName === APPS && input.IndexName === "GroupIndex") {
      const items = [...(world.meta ? [world.meta] : []), ...world.keys];
      return { Items: items };
    }
    if (input.TableName === EXECUTIONS && input.IndexName === "WorkflowIndex") {
      const wf = input.ExpressionAttributeValues?.[":workflowId"] as string;
      return { Items: world.executions[wf] ?? [] };
    }
    return { Items: [] };
  });
  ddbMock.on(UpdateCommand).callsFake(async (input) => {
    mockOrder.push(`update:${input.TableName}:${input.Key?.workflowId}`);
    failIfRigged("Update", input.TableName);
    return {};
  });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(DeleteCommand).callsFake(async (input) => {
    const key = input.Key as Row;
    mockOrder.push(
      `delete:${input.TableName}:${String(key.appId ?? key.agentId ?? key.workflowId)}`,
    );
    failIfRigged("Delete", input.TableName);
    if (input.TableName === APPS && String(key.appId).includes("#APIKEY#")) {
      failIfRigged("DeleteKey", input.TableName);
      const ids = String(key.appId);
      world.keys = world.keys.filter((k) => k.appId !== ids);
    }
    return {};
  });
}

function deleteCalls(table: string) {
  return ddbMock
    .commandCalls(DeleteCommand)
    .filter((c) => c.args[0].input.TableName === table);
}

function expectNoSideEffects() {
  expect(mockRecordDeleteAudit).not.toHaveBeenCalled();
  expect(mockRevokeFabricatorAuthority).not.toHaveBeenCalled();
  expect(getDeleteResourceCallCount()).toBe(0);
  expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
}

beforeEach(() => {
  resetMockRegistry();
  mockOrder.length = 0;
  mockRegistryDeleteError = undefined;
  ebMock.reset();
  ebMock.on(PutEventsCommand).callsFake(async (input) => {
    const entries = (input.Entries ?? []) as Array<{ DetailType?: string }>;
    for (const e of entries) mockOrder.push(`event:${e.DetailType}`);
    return {};
  });
  world = { meta: metaRow(), keys: [], executions: {}, failures: {} };
  installWorld();
  process.env.EXECUTIONS_TABLE = EXECUTIONS;
  mockRevokeFabricatorAuthority.mockReset();
  mockRevokeFabricatorAuthority.mockImplementation(async () => {
    mockOrder.push("authority:revoke");
  });
  mockRecordDeleteAudit.mockReset();
  mockRecordDeleteAudit.mockImplementation(async () => {
    mockOrder.push("audit");
    return "finding-1";
  });
});

describe("deleteApp — kind guard", () => {
  test("an agent record id is reported as not found with zero side effects", async () => {
    seedApp({ descriptor: { citadelKind: "agent" } });

    await expect(invokeHandler(ownerEvent())).rejects.toThrow(/App not found/i);

    expectNoSideEffects();
  });

  test("a tool record id is reported as not found with zero side effects", async () => {
    seedApp({ descriptor: { citadelKind: "tool" } });

    await expect(invokeHandler(ownerEvent())).rejects.toThrow(/App not found/i);

    expectNoSideEffects();
  });

  test("an explicitly stamped app record is accepted", async () => {
    seedApp({ descriptor: { citadelKind: "app" } });

    await expect(invokeHandler(ownerEvent())).resolves.toMatchObject({
      success: true,
    });
  });
});

describe("deleteApp — access runs before the publish-state read", () => {
  test("an editor is refused and no audit row or table read of publish state leaks", async () => {
    seedApp();
    world.meta = metaRow({ status: "PUBLISHED", apiId: "api-1" });

    await expect(
      invokeHandler(
        makeEvent(
          "deleteApp",
          { appId: APP_ID },
          { userId: EDITOR_ID, orgId: APP_ORG },
        ),
      ),
    ).rejects.toThrow(/Access denied.*owner/i);

    expectNoSideEffects();
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });
});

describe("deleteApp — refuses a published app", () => {
  const refused = (re: RegExp = /published/i) =>
    expect(invokeHandler(ownerEvent())).rejects.toThrow(re);

  test("refuses when the METADATA row status is PUBLISHED", async () => {
    seedApp();
    world.meta = metaRow({ status: "PUBLISHED" });
    await refused();
    expectNoSideEffects();
  });

  test("refuses when the METADATA row still carries an apiId", async () => {
    seedApp();
    world.meta = metaRow({ status: "DRAFT", apiId: "api-1" });
    await refused();
    expectNoSideEffects();
  });

  test("refuses when an ACTIVE key row exists", async () => {
    seedApp();
    world.keys = [keyRow("k1", "ACTIVE")];
    await refused();
    expectNoSideEffects();
  });

  test("refuses when a key row has an unrecognised status", async () => {
    seedApp();
    world.keys = [keyRow("k1", "ROTATING")];
    await refused();
    expectNoSideEffects();
  });

  test("refuses when manifest.status is PUBLISHED even if the mirror says DRAFT", async () => {
    seedApp({ manifest: { status: "PUBLISHED" } });
    await refused();
    expectNoSideEffects();
  });

  test("the refusal tells the caller to unpublish first", async () => {
    seedApp();
    world.meta = metaRow({ status: "PUBLISHED" });
    await refused(/unpublish/i);
  });

  test("fails closed when the METADATA row cannot be read", async () => {
    seedApp();
    fail("Get", APPS, "AppsTable down");
    await refused(/could not be verified|unable to verify/i);
    expectNoSideEffects();
  });

  test("fails closed when the key rows cannot be queried", async () => {
    seedApp();
    fail("Query", APPS, "GroupIndex down");
    await refused(/could not be verified|unable to verify/i);
    expectNoSideEffects();
  });

  test("a missing METADATA row with no key rows is not a published signal", async () => {
    seedApp();
    world.meta = undefined;
    await expect(invokeHandler(ownerEvent())).resolves.toMatchObject({
      success: true,
    });
  });

  test("an unpublished app (METADATA DRAFT, only REVOKED keys) is deletable", async () => {
    seedApp();
    world.keys = [keyRow("k1", "REVOKED")];
    await expect(invokeHandler(ownerEvent())).resolves.toMatchObject({
      success: true,
    });
  });

  test.each([
    "DRAFT",
    "PENDING_APPROVAL",
    "APPROVED",
    "REJECTED",
    "DEPRECATED",
  ])("a %s app that is not published is deletable", async (status) => {
    seedApp({ status, manifest: { status } });
    await expect(invokeHandler(ownerEvent())).resolves.toMatchObject({
      success: true,
    });
  });
});

describe("deleteApp — audit row first", () => {
  test("writes one app-delete audit row with ids and counts before any destructive write", async () => {
    seedApp({
      manifest: {
        agentBindings: [{ agentId: "ag-1" }, { agentId: "ag-2" }],
      },
    });
    world.meta = metaRow({ workflowIds: ["wf-1", "wf-2"] });
    world.keys = [keyRow("k1", "REVOKED"), keyRow("k2", "REVOKED")];

    await invokeHandler(ownerEvent());

    expect(mockRecordDeleteAudit).toHaveBeenCalledTimes(1);
    const input = mockRecordDeleteAudit.mock.calls[0][0];
    expect(input).toMatchObject({
      kind: "app",
      recordId: APP_ID,
      orgId: APP_ORG,
      actor: { sub: OWNER_ID, role: "owner" },
      ids: {
        boundAgentIds: ["ag-1", "ag-2"],
        workflowIds: ["wf-1", "wf-2"],
        keyIds: ["k1", "k2"],
      },
      cascade: { workflowsUnbound: 2, keyRowsRemoved: 2, boundAgentsKept: 2 },
    });
    expect(mockOrder[0]).toBe("audit");
    expect(JSON.stringify(input)).not.toContain("0123456789abcdef");
  });

  test("records the actor role as admin for an admin caller", async () => {
    seedApp();
    await invokeHandler(adminEvent());
    expect(mockRecordDeleteAudit.mock.calls[0][0].actor).toEqual({
      sub: "admin-1",
      role: "admin",
    });
  });

  test("falls back to the caller's org when the record has none", async () => {
    seedApp({ manifest: { orgId: undefined } });
    // callerMeetsManifestRole needs the manifest org; admin bypasses it.
    await invokeHandler(
      makeEvent(
        "deleteApp",
        { appId: APP_ID },
        { userId: "admin-1", orgId: "admin-org", groups: ["admin"] },
      ),
    );
    expect(mockRecordDeleteAudit.mock.calls[0][0].orgId).toBe("admin-org");
  });

  test("refuses with zero side effects when no organisation can be recorded", async () => {
    seedApp({ manifest: { orgId: undefined } });
    await expect(
      invokeHandler(
        makeEvent(
          "deleteApp",
          { appId: APP_ID },
          { userId: "admin-1", groups: ["admin"] },
        ),
      ),
    ).rejects.toThrow(/organi[sz]ation/i);
    expectNoSideEffects();
  });

  test("a failed audit write aborts before anything is destructive", async () => {
    seedApp();
    mockRecordDeleteAudit.mockRejectedValue(
      new LedgerWriteError("ledger down"),
    );

    await expect(invokeHandler(ownerEvent())).rejects.toThrow(/ledger down/);

    expect(mockRevokeFabricatorAuthority).not.toHaveBeenCalled();
    expect(getDeleteResourceCallCount()).toBe(0);
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });
});

describe("deleteApp — cascade", () => {
  beforeEach(() => {
    seedApp({
      manifest: { agentBindings: [{ agentId: "ag-1" }] },
    });
    world.meta = metaRow({ workflowIds: ["wf-1"] });
    world.keys = [keyRow("k1", "REVOKED")];
  });

  test("runs the steps in order, with the registry delete as the point of no return", async () => {
    await invokeHandler(ownerEvent());

    expect(mockOrder).toEqual([
      "audit",
      "authority:revoke",
      `update:${WORKFLOWS}:wf-1`,
      `delete:${APPS}:${APP_ID}#APIKEY#k1`,
      "registry:delete",
      `delete:${AGENTS}:${APP_ID}`,
      `delete:${APPS}:${APP_ID}`,
      "event:app.deleted",
    ]);
  });

  test("deletes only REVOKED key rows, guarded by a status and group condition", async () => {
    await invokeHandler(ownerEvent());

    const keyDeletes = deleteCalls(APPS).filter((c) =>
      String((c.args[0].input.Key as Row).appId).includes("#APIKEY#"),
    );
    expect(keyDeletes).toHaveLength(1);
    const input = keyDeletes[0].args[0].input;
    expect(input.Key).toEqual({ appId: `${APP_ID}#APIKEY#k1` });
    expect(input.ConditionExpression).toMatch(/#status = :revoked/);
    expect(input.ConditionExpression).toMatch(/groupId = :gid/);
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":revoked": "REVOKED",
      ":gid": `APP#${APP_ID}`,
    });
  });

  test("removes the agents-table projection row of the app", async () => {
    await invokeHandler(ownerEvent());

    const projection = deleteCalls(AGENTS);
    expect(projection).toHaveLength(1);
    expect(projection[0].args[0].input.Key).toEqual({ agentId: APP_ID });
  });

  test("keeps the revoked authority unit, bound agents and bound workflows", async () => {
    await invokeHandler(ownerEvent());

    expect(mockRevokeFabricatorAuthority).toHaveBeenCalledWith(APP_ID);
    expect(deleteCalls(AUTHORITY)).toHaveLength(0);
    expect(deleteCalls(WORKFLOWS)).toHaveLength(0);
    expect(deleteCalls(AGENTS).map((c) => c.args[0].input.Key)).toEqual([
      { agentId: APP_ID },
    ]);
    expect(getDeleteResourceCallCount()).toBe(1);
  });

  test("clears appId on each bound workflow instead of deleting it", async () => {
    await invokeHandler(ownerEvent());

    const update = ddbMock
      .commandCalls(UpdateCommand)
      .find((c) => c.args[0].input.TableName === WORKFLOWS);
    expect(update?.args[0].input.Key).toEqual({ workflowId: "wf-1" });
    expect(update?.args[0].input.UpdateExpression).toMatch(/REMOVE #appId/);
  });

  test("emits app.deleted with the cascade counts", async () => {
    await invokeHandler(ownerEvent());

    const entry = ebMock
      .commandCalls(PutEventsCommand)
      .flatMap((c) => c.args[0].input.Entries ?? [])
      .find((e) => e.DetailType === "app.deleted");
    const detail = JSON.parse(entry?.Detail ?? "{}");
    expect(detail).toMatchObject({
      appId: APP_ID,
      orgId: APP_ORG,
      userId: OWNER_ID,
      cascade: { workflowsUnbound: 1, keyRowsRemoved: 1 },
    });
  });

  test("a key row that turned ACTIVE before its delete refuses the delete before the registry delete", async () => {
    fail("DeleteKey", APPS, "ConditionalCheckFailedException");

    await expect(invokeHandler(ownerEvent())).rejects.toThrow(
      /key|ConditionalCheckFailed/i,
    );

    expect(getDeleteResourceCallCount()).toBe(0);
    expect(deleteCalls(AGENTS)).toHaveLength(0);
    expect(mockOrder).not.toContain(`delete:${APPS}:${APP_ID}`);
    expect(mockOrder).not.toContain("event:app.deleted");
  });

  test("a registry delete failure leaves the projection and METADATA rows in place", async () => {
    mockRegistryDeleteError = new Error("registry unavailable");

    await expect(invokeHandler(ownerEvent())).rejects.toThrow(
      /registry unavailable/,
    );

    expect(deleteCalls(AGENTS)).toHaveLength(0);
    expect(mockOrder).not.toContain(`delete:${APPS}:${APP_ID}`);
    expect(mockOrder).not.toContain("event:app.deleted");
  });

  test("a projection-row failure after the registry delete is a warning, not an error", async () => {
    fail("Delete", AGENTS, "agents table down");

    const result = (await invokeHandler(ownerEvent())) as {
      success: boolean;
      warnings: string[];
    };

    expect(result.success).toBe(true);
    expect(result.warnings.join(" ")).toMatch(/projection/i);
    expect(mockOrder).toContain(`delete:${APPS}:${APP_ID}`);
    expect(mockOrder).toContain("event:app.deleted");
  });

  test("a failed authority revoke stops the cascade before workflows are unbound", async () => {
    mockRevokeFabricatorAuthority.mockRejectedValue(new Error("revoke failed"));

    await expect(invokeHandler(ownerEvent())).rejects.toThrow(/revoke failed/);

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(getDeleteResourceCallCount()).toBe(0);
  });

  test("a second delete of the same app reports not found", async () => {
    await invokeHandler(ownerEvent());
    await expect(invokeHandler(ownerEvent())).rejects.toThrow(/App not found/i);
    expect(mockRecordDeleteAudit).toHaveBeenCalledTimes(1);
  });
});

describe("deleteApp — running executions warning", () => {
  beforeEach(() => {
    seedApp({ manifest: { workflowIds: ["wf-2"] } });
    world.meta = metaRow({ workflowIds: ["wf-1"] });
  });

  test("warns with the count when executions of the app's workflows are not terminal", async () => {
    world.executions = {
      "wf-1": [
        { executionId: "e1", status: "running" },
        { executionId: "e2", status: "completed" },
      ],
      "wf-2": [
        { executionId: "e3", status: "awaiting_approval" },
        { executionId: "e4", status: "pending" },
      ],
    };

    const result = (await invokeHandler(ownerEvent())) as {
      success: boolean;
      warnings: string[];
    };

    expect(result.success).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/3 .*running|3 .*in progress/i);
  });

  test("checks the union of the METADATA and manifest workflow ids", async () => {
    await invokeHandler(ownerEvent());

    const queried = ddbMock
      .commandCalls(QueryCommand)
      .filter((c) => c.args[0].input.TableName === EXECUTIONS)
      .map((c) => c.args[0].input.ExpressionAttributeValues?.[":workflowId"]);
    expect(queried.sort()).toEqual(["wf-1", "wf-2"]);
  });

  test("reads at most one bounded page per workflow, newest first", async () => {
    await invokeHandler(ownerEvent());

    const call = ddbMock
      .commandCalls(QueryCommand)
      .find((c) => c.args[0].input.TableName === EXECUTIONS);
    expect(call?.args[0].input.ScanIndexForward).toBe(false);
    expect(call?.args[0].input.Limit).toBeGreaterThan(0);
  });

  test("returns an empty warnings list when every execution is terminal", async () => {
    world.executions = {
      "wf-1": [{ executionId: "e1", status: "failed" }],
      "wf-2": [{ executionId: "e2", status: "cancelled" }],
    };

    const result = (await invokeHandler(ownerEvent())) as {
      warnings: string[];
    };

    expect(result.warnings).toEqual([]);
  });

  test("a failed execution lookup warns that it could not be checked and still deletes", async () => {
    fail("Query", EXECUTIONS, "executions table down");

    const result = (await invokeHandler(ownerEvent())) as {
      success: boolean;
      warnings: string[];
    };

    expect(result.success).toBe(true);
    expect(result.warnings.join(" ")).toMatch(/could not be checked/i);
    expect(getDeleteResourceCallCount()).toBe(1);
  });

  test("an unset EXECUTIONS_TABLE warns that it could not be checked", async () => {
    delete process.env.EXECUTIONS_TABLE;

    const result = (await invokeHandler(ownerEvent())) as {
      warnings: string[];
    };

    expect(result.warnings.join(" ")).toMatch(/could not be checked/i);
  });

  test("an app with no workflows skips the execution lookup", async () => {
    seedApp();
    world.meta = metaRow({ workflowIds: [] });

    const result = (await invokeHandler(ownerEvent())) as {
      warnings: string[];
    };

    expect(result.warnings).toEqual([]);
    expect(
      ddbMock
        .commandCalls(QueryCommand)
        .filter((c) => c.args[0].input.TableName === EXECUTIONS),
    ).toHaveLength(0);
  });
});
