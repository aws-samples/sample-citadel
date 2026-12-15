/**
 * Ledger audit rows for app approve/reject decisions made through
 * registry-agent-record-resolver's updateApp (scope 'registry-approval').
 *
 *   - APPROVED -> permit rows, REJECTED -> deny rows, tenant = the app
 *     manifest's orgId, decidedBy = the server-derived caller sub
 *   - CIT-698: a PENDING row is written BEFORE the registry transition (it
 *     is not a DynamoDB write, so it cannot share a transaction with the
 *     ledger) and a completed row after the transition and the decision
 *     metadata, before the response
 *   - FAIL-CLOSED: a pending row that cannot be written stops the decision:
 *     the record stays as it was. A completed row that cannot be written
 *     leaves the pending row, and the decision stands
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

    // The pending row, then the completed row: same decision, same tenant.
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    for (const call of mockWriteAuditRow.mock.calls) {
      expect(call[0]).toEqual(
        expect.objectContaining({
          scope: "registry-approval",
          decision: "permit",
          requestingAgent: "registry-approval",
          targetAgent: "app-1",
          orgId: "org-7",
          decidedBy: "admin-1",
        }),
      );
    }
    expect(mockWriteAuditRow.mock.calls[0][0].reason).toMatch(/^PENDING: /);
    expect(mockWriteAuditRow.mock.calls[1][0].reason).not.toMatch(/^PENDING/);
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

    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    for (const call of mockWriteAuditRow.mock.calls) {
      expect(call[0].decision).toBe("deny");
      expect(call[0].reason).toContain("missing tests");
      expect(call[0].orgId).toBe("org-7");
    }
  });

  it("writes the pending row BEFORE the registry transition and the completed row after it", async () => {
    seedApp("PENDING_APPROVAL", 1, "org-7");
    const statusCallsAtWrite: number[] = [];
    mockWriteAuditRow.mockImplementation(async () => {
      statusCallsAtWrite.push(getUpdateResourceStatusCallCount());
      return `finding-${statusCallsAtWrite.length}`;
    });
    const before = getUpdateResourceStatusCallCount();

    await invokeHandler(
      makeEvent(
        "updateApp",
        { input: { appId: "app-1", status: "APPROVED", version: 1 } },
        true,
      ),
    );

    expect(statusCallsAtWrite).toEqual([before, before + 1]);
  });

  it("the completed row names the pending row", async () => {
    seedApp("PENDING_APPROVAL", 1, "org-7");
    mockWriteAuditRow
      .mockResolvedValueOnce("finding-pending")
      .mockResolvedValueOnce("finding-done");

    await invokeHandler(
      makeEvent(
        "updateApp",
        { input: { appId: "app-1", status: "APPROVED", version: 1 } },
        true,
      ),
    );

    expect(mockWriteAuditRow.mock.calls[0][0].details).toMatchObject({
      phase: "pending",
    });
    expect(mockWriteAuditRow.mock.calls[1][0].details).toMatchObject({
      phase: "completed",
      pendingFindingId: "finding-pending",
    });
  });

  it("a failed ledger write commits no decision: the record stays as it was (fail-closed)", async () => {
    seedApp("PENDING_APPROVAL", 1, "org-7");
    mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));
    const before = getUpdateResourceStatusCallCount();

    await expect(
      invokeHandler(
        makeEvent(
          "updateApp",
          { input: { appId: "app-1", status: "APPROVED", version: 1 } },
          true,
        ),
      ),
    ).rejects.toThrow(/ledger down/);

    expect(getUpdateResourceStatusCallCount()).toBe(before);
    expect(mockPublishAppStatusEvent).not.toHaveBeenCalled();
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
    expect(mockWriteAuditRow.mock.calls[0][0].reason).toMatch(/^PENDING: /);
  });

  it("a failed completed row leaves the pending row and the decision stands", async () => {
    seedApp("PENDING_APPROVAL", 1, "org-7");
    mockWriteAuditRow
      .mockResolvedValueOnce("finding-pending")
      .mockRejectedValueOnce(new LedgerWriteError("ledger down"));
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const before = getUpdateResourceStatusCallCount();

    await expect(
      invokeHandler(
        makeEvent(
          "updateApp",
          { input: { appId: "app-1", status: "APPROVED", version: 1 } },
          true,
        ),
      ),
    ).resolves.toBeDefined();

    expect(getUpdateResourceStatusCallCount()).toBe(before + 1);
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
  });

  it("a rejection without a reason is refused before any ledger row (CIT-698)", async () => {
    seedApp("PENDING_APPROVAL", 1, "org-7");

    await expect(
      invokeHandler(
        makeEvent(
          "updateApp",
          { input: { appId: "app-1", status: "REJECTED", version: 1 } },
          true,
        ),
      ),
    ).rejects.toThrow(/statusReason is required/);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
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
