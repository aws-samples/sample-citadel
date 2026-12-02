/**
 * Ledger audit row for app approve/reject decisions made through
 * registry-agent-record-resolver's updateApp (scope 'registry-approval').
 *
 *   - APPROVED -> permit row, REJECTED -> deny row, tenant = the app
 *     manifest's orgId, decidedBy = the server-derived caller sub
 *   - the row is written AFTER the registry transition and the decision
 *     metadata persisted, before the response
 *   - FAIL-CLOSED: a LedgerWriteError fails the mutation
 *   - non-decision updates (submit) write nothing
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
import { mockClient } from "aws-sdk-client-mock";
import { installFakeAppsTable } from "./fixtures/fake-apps-table";

const ebMock = mockClient(EventBridgeClient);
// Manifest writes take a per-app lock row in the AppsTable (CIT-462 B).
installFakeAppsTable();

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

const mockPublishAppStatusEvent = jest.fn().mockResolvedValue({});
jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: mockPublishAppStatusEvent,
}));

jest.mock("uuid", () => ({
  v4: jest.fn().mockReturnValue("test-correlation-id"),
}));

import { handler } from "../registry-agent-record-resolver";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  admin = false,
) {
  return {
    info: { fieldName },
    arguments: args,
    // Non-admin identity carries custom:organization: 'org-1' — matching
    // seedApp's default orgId and createdBy — so it satisfies the
    // finding-8f8fd119 editor gate on updateApp.
    identity: admin
      ? {
          sub: "admin-1",
          claims: { sub: "admin-1", "custom:role": "admin" },
          "custom:role": "admin",
          "cognito:groups": ["admin"],
        }
      : {
          sub: "user-123",
          claims: { sub: "user-123", "custom:organization": "org-1" },
        },
  } as unknown as HandlerEvent;
}

function seedApp(
  status: string,
  version = 1,
  orgId = "org-1",
  manifestExtra: Record<string, unknown> = {},
) {
  seedMockRegistry("agent", "app-1", {
    name: "Test App",
    description: "Test",
    status,
    customDescriptorContent: JSON.stringify({
      appId: "app-1",
      manifest: {
        orgId,
        version,
        status,
        workflowIds: [],
        agentBindings: [],
        permissions: [],
        configSchema: null,
        configValues: null,
        authConfig: null,
        // createdBy stamps 'user-123' (non-admin makeEvent's default sub) as
        // the implicit creator-owner fallback, satisfying the
        // finding-8f8fd119 editor gate on updateApp. Placed before
        // manifestExtra so a test can still override it explicitly.
        createdBy: "user-123",
        access: {},
        routingConfig: null,
        ...manifestExtra,
      },
    }),
  });
}

const mockWriteAuditRow = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
}));
import { LedgerWriteError } from "../../utils/governance-ledger-writer";

describe("registry-agent-record-resolver — registry-approval ledger audit row", () => {
  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    mockPublishAppStatusEvent.mockClear();
    mockWriteAuditRow.mockReset();
    mockWriteAuditRow.mockResolvedValue("finding-1");
  });

  it("writes a permit row scoped to the app's org when an admin approves", async () => {
    seedApp("PENDING_APPROVAL", 1, "org-7");

    await invokeHandler(
      makeEvent(
        "updateApp",
        { input: { appId: "app-1", status: "APPROVED", version: 1 } },
        true,
      ),
    );

    expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
    expect(mockWriteAuditRow).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "registry-approval",
        decision: "permit",
        requestingAgent: "registry-approval",
        targetAgent: "app-1",
        orgId: "org-7",
        decidedBy: "admin-1",
      }),
    );
  });

  it("writes a deny row carrying the rejection reason when an admin rejects", async () => {
    seedApp("PENDING_APPROVAL", 1, "org-7");

    await invokeHandler(
      makeEvent(
        "updateApp",
        {
          input: {
            appId: "app-1",
            status: "REJECTED",
            version: 1,
            statusReason: "missing tests",
          },
        },
        true,
      ),
    );

    const row = mockWriteAuditRow.mock.calls[0][0];
    expect(row.decision).toBe("deny");
    expect(row.reason).toContain("missing tests");
    expect(row.orgId).toBe("org-7");
  });

  it("fails the mutation when the ledger write fails (fail-closed)", async () => {
    seedApp("PENDING_APPROVAL", 1, "org-7");
    mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

    await expect(
      invokeHandler(
        makeEvent(
          "updateApp",
          { input: { appId: "app-1", status: "APPROVED", version: 1 } },
          true,
        ),
      ),
    ).rejects.toThrow(/ledger down/);
  });

  it("writes nothing for a non-decision update (submit for approval)", async () => {
    seedApp("DRAFT", 1);

    await invokeHandler(
      makeEvent("updateApp", {
        input: { appId: "app-1", status: "PENDING_APPROVAL", version: 1 },
      }),
    );

    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  it("writes nothing when the caller is refused (non-admin approve)", async () => {
    seedApp("PENDING_APPROVAL", 1);

    await expect(
      invokeHandler(
        makeEvent(
          "updateApp",
          { input: { appId: "app-1", status: "APPROVED", version: 1 } },
          false,
        ),
      ),
    ).rejects.toThrow(/admin role required/);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });
});
