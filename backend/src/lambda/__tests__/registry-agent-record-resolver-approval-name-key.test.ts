/**
 * CIT-581 — approving an app must not approve a same-named agent.
 *
 * The agents cache table holds two kinds of row for an agent: one keyed by the
 * registry recordId and, for the dispatch gate, one keyed by the agent NAME.
 * An app is a registry record too, and its name is free text, so an app named
 * like an existing agent used to write APPROVED onto that agent's name-keyed
 * row, and the dispatch gate then let the unapproved agent run.
 *
 * The decision path now propagates an app's status to the recordId-keyed row
 * only. It never touches a row keyed by the app's name.
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.APPSYNC_ENDPOINT =
  "https://test-api.appsync-api.us-east-1.amazonaws.com/graphql";
process.env.AWS_REGION = "us-east-1";

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { installFakeAppsTable } from "./fixtures/fake-apps-table";

const ebMock = mockClient(EventBridgeClient);
const { table: appsTable, stub: ddbStub } = installFakeAppsTable();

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
    RegistryRecordStatusValues: actual.RegistryRecordStatusValues,
    decideRecord: actual.decideRecord,
    DECISION_STATUSES: actual.DECISION_STATUSES,
  };
});

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn(
    (identity: { sub?: string; claims?: { sub?: string } }) =>
      identity?.sub || identity?.claims?.sub || "anonymous",
  ),
}));

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue({}),
}));

jest.mock("uuid", () => ({
  v4: jest.fn().mockReturnValue("test-correlation-id"),
}));

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

import { handler } from "../registry-agent-record-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

const AGENT_TABLE = "citadel-agents-test";
const SHARED_NAME = "Invoice Triage";

type Row = Record<string, unknown>;

/** In-memory agents table behind the stubbed DocumentClient. */
const agentRows = new Map<string, Row>();
const agentUpdates: { key: string; status: unknown }[] = [];

function installAgentsTable(): void {
  ddbStub.on(GetCommand).callsFake(async (input) => {
    if (input.TableName !== AGENT_TABLE) return {};
    const row = agentRows.get(String(input.Key.agentId));
    return row ? { Item: { ...row } } : {};
  });
  ddbStub.on(UpdateCommand).callsFake(async (input) => {
    if (input.TableName !== AGENT_TABLE) return appsTable.update(input);
    const key = String(input.Key.agentId);
    const row = agentRows.get(key);
    if (!row) {
      const err = new Error("The conditional request failed");
      err.name = "ConditionalCheckFailedException";
      throw err;
    }
    const status = input.ExpressionAttributeValues[":registryStatus"];
    agentUpdates.push({ key, status });
    row.registryStatus = status;
    if (input.ExpressionAttributeValues[":registryRecordId"] !== undefined) {
      row.registryRecordId =
        input.ExpressionAttributeValues[":registryRecordId"];
    }
    return {};
  });
}

function adminEvent(input: Record<string, unknown>): HandlerEvent {
  return {
    info: { fieldName: "updateApp" },
    arguments: { input },
    identity: {
      sub: "admin-1",
      claims: { sub: "admin-1", "custom:role": "admin" },
      "custom:role": "admin",
      "cognito:groups": ["admin"],
    },
  } as unknown as HandlerEvent;
}

function seedRecord(
  recordId: string,
  kind: "app" | "agent",
  status = "PENDING_APPROVAL",
) {
  const manifest = {
    orgId: "org-1",
    version: 1,
    status,
    workflowIds: [],
    agentBindings: [],
    permissions: [],
    configSchema: null,
    configValues: null,
    authConfig: null,
    createdBy: "user-123",
    access: {},
    routingConfig: null,
  };
  seedMockRegistry("agent", recordId, {
    name: SHARED_NAME,
    description: "Test",
    status,
    customDescriptorContent: JSON.stringify({
      citadelKind: kind,
      // CIT-854: a decision on an agent record takes its organisation from
      // the server-stamped top-level orgId (createAgentConfig and importAgent
      // stamp it), so the fixture carries it like a real record does.
      orgId: "org-1",
      ...(kind === "app" ? { appId: recordId } : {}),
      manifest,
    }),
  });
}

/** A real agent that owns the name-keyed row for SHARED_NAME. */
function seedSameNamedAgentRow(extra: Row = {}) {
  agentRows.set(SHARED_NAME, {
    agentId: SHARED_NAME,
    name: SHARED_NAME,
    orgId: "org-1",
    registryRecordId: "agent-rec-1",
    registryStatus: "DRAFT",
    ...extra,
  });
}

describe("registry-agent-record-resolver — approval propagation is keyed by record id (CIT-581)", () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    appsTable.rows.clear();
    agentRows.clear();
    agentUpdates.length = 0;
    installAgentsTable();
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("approving an app leaves a same-named agent's row untouched", async () => {
    seedRecord("app-1", "app");
    seedSameNamedAgentRow();

    const result = (await invokeHandler(
      adminEvent({ appId: "app-1", status: "APPROVED", version: 1 }),
    )) as Record<string, unknown>;

    expect(result.status).toBe("APPROVED");
    expect(agentUpdates.filter((u) => u.key === SHARED_NAME)).toEqual([]);
    expect(agentRows.get(SHARED_NAME)).toMatchObject({
      registryStatus: "DRAFT",
      registryRecordId: "agent-rec-1",
    });
  });

  it("does not claim a same-named legacy agent row that has no record id yet", async () => {
    seedRecord("app-1", "app");
    agentRows.set(SHARED_NAME, {
      agentId: SHARED_NAME,
      name: SHARED_NAME,
      orgId: "org-1",
    });

    await invokeHandler(
      adminEvent({ appId: "app-1", status: "APPROVED", version: 1 }),
    );

    expect(agentUpdates.filter((u) => u.key === SHARED_NAME)).toEqual([]);
    expect(agentRows.get(SHARED_NAME)).toEqual({
      agentId: SHARED_NAME,
      name: SHARED_NAME,
      orgId: "org-1",
    });
  });

  it("rejecting an app leaves a same-named agent's row untouched", async () => {
    seedRecord("app-1", "app");
    seedSameNamedAgentRow({ registryStatus: "APPROVED" });

    await invokeHandler(
      adminEvent({
        appId: "app-1",
        status: "REJECTED",
        statusReason: "does not meet policy",
        version: 1,
      }),
    );

    expect(agentUpdates.filter((u) => u.key === SHARED_NAME)).toEqual([]);
    expect(agentRows.get(SHARED_NAME)?.registryStatus).toBe("APPROVED");
  });

  it("still writes the decision to the app's own recordId-keyed row", async () => {
    seedRecord("app-1", "app");
    agentRows.set("app-1", { agentId: "app-1", registryStatus: "DRAFT" });

    await invokeHandler(
      adminEvent({ appId: "app-1", status: "APPROVED", version: 1 }),
    );

    expect(agentUpdates).toEqual([{ key: "app-1", status: "APPROVED" }]);
    expect(agentRows.get("app-1")?.registryStatus).toBe("APPROVED");
  });

  it("a same-named agent row is not reported as a cache write failure", async () => {
    seedRecord("app-1", "app");
    seedSameNamedAgentRow();

    const result = (await invokeHandler(
      adminEvent({ appId: "app-1", status: "APPROVED", version: 1 }),
    )) as Record<string, unknown>;

    expect(result.approvalCacheWriteWarning).toBeUndefined();
    expect(errorSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("name-keyed approval cache row"),
      expect.anything(),
    );
  });

  it("an agent-kind record's decision still reaches its own name-keyed row", async () => {
    seedRecord("agent-rec-1", "agent");
    seedSameNamedAgentRow();

    await invokeHandler(
      adminEvent({ appId: "agent-rec-1", status: "APPROVED", version: 1 }),
    );

    expect(agentUpdates.filter((u) => u.key === SHARED_NAME)).toEqual([
      { key: SHARED_NAME, status: "APPROVED" },
    ]);
  });
});
