/**
 * CIT-770: the registry-approval ledger row of an approve/reject decision on a
 * record that createAgentConfig wrote.
 *
 * Such a record has no `manifest` in its descriptor and carries its `orgId` at
 * the top level (agent-config-resolver createAgentConfigRegistry). The decision
 * path took the ledger organisation from `manifest.orgId` only, so the decision
 * was applied and the ledger write then failed for a blank organisation.
 *
 *   - the organisation is resolved from the stored record, never from client
 *     input: for an app the way the read path does it (manifest first, then
 *     the descriptor's own orgId); for an agent or tool record only the
 *     server-stamped descriptor orgId (CIT-854: that kind's manifest is
 *     caller-written)
 *   - a record with no resolvable organisation is refused BEFORE any write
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

jest.mock("../../utils/appsync-publish", () => ({
  publishAppStatusEvent: jest.fn().mockResolvedValue({}),
}));

jest.mock("uuid", () => ({
  v4: jest.fn().mockReturnValue("test-correlation-id"),
}));

const mockWriteAuditRow = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
}));

import { handler } from "../registry-agent-record-resolver";
import { getMockRegistryService } from "./fixtures/registry-service-mock";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

function adminEvent(input: Record<string, unknown>) {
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

/** The descriptor createAgentConfig writes: no manifest, orgId on top. */
function seedConfigRecord(
  descriptor: Record<string, unknown>,
  status = "PENDING_APPROVAL",
) {
  seedMockRegistry("agent", "cfg-1", {
    name: "smoke-agent",
    description: "{}",
    status,
    customDescriptorContent: JSON.stringify(descriptor),
  });
}

const CONFIG_DESCRIPTOR = {
  citadelKind: "agent",
  categories: [],
  icon: "",
  state: "active",
  orgId: "org-9",
  createdBy: "creator-1",
};

async function storedStatus(): Promise<string | undefined> {
  const record = await getMockRegistryService().getResource("agent", "cfg-1");
  return record?.status;
}

describe("registry-approval ledger row for a createAgentConfig-shaped record (CIT-770)", () => {
  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    mockWriteAuditRow.mockReset();
    mockWriteAuditRow.mockResolvedValue("finding-1");
  });

  it("approves a record with no manifest and writes a pending and a completed permit row for its top-level orgId", async () => {
    seedConfigRecord(CONFIG_DESCRIPTOR);

    await invokeHandler(adminEvent({ appId: "cfg-1", status: "APPROVED" }));

    expect(await storedStatus()).toBe("APPROVED");
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    expect(mockWriteAuditRow).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "registry-approval",
        decision: "permit",
        targetAgent: "cfg-1",
        orgId: "org-9",
        decidedBy: "admin-1",
      }),
    );
  });

  it("rejects a record with no manifest and writes a pending and a completed deny row for its top-level orgId", async () => {
    seedConfigRecord(CONFIG_DESCRIPTOR);

    await invokeHandler(
      adminEvent({
        appId: "cfg-1",
        status: "REJECTED",
        statusReason: "not needed",
      }),
    );

    expect(await storedStatus()).toBe("REJECTED");
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    expect(mockWriteAuditRow).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "deny",
        orgId: "org-9",
        decidedBy: "admin-1",
      }),
    );
  });

  // CIT-854 (changed deliberately): this test asserted manifest-first for a
  // record with citadelKind "agent". The manifest of an agent record is
  // caller-written, so the descriptor's own orgId now wins for that kind.
  it("takes the organisation from the descriptor top level, not from the manifest, for an agent record", async () => {
    seedConfigRecord({
      ...CONFIG_DESCRIPTOR,
      orgId: "org-top",
      manifest: {
        orgId: "org-manifest",
        version: 1,
        status: "PENDING_APPROVAL",
      },
    });

    await invokeHandler(adminEvent({ appId: "cfg-1", status: "APPROVED" }));

    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    expect(mockWriteAuditRow.mock.calls[0][0].orgId).toBe("org-top");
    expect(mockWriteAuditRow.mock.calls[1][0].orgId).toBe("org-top");
  });

  // CIT-854 (new): the app case keeps the CIT-770 order, manifest first.
  it("takes the organisation from the manifest when the record is an app and has one, not from the descriptor top level", async () => {
    seedConfigRecord({
      ...CONFIG_DESCRIPTOR,
      citadelKind: "app",
      orgId: "org-top",
      manifest: {
        orgId: "org-manifest",
        version: 1,
        status: "PENDING_APPROVAL",
      },
    });

    await invokeHandler(adminEvent({ appId: "cfg-1", status: "APPROVED" }));

    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    expect(mockWriteAuditRow.mock.calls[0][0].orgId).toBe("org-manifest");
    expect(mockWriteAuditRow.mock.calls[1][0].orgId).toBe("org-manifest");
  });

  it("does not take the organisation from the caller's input", async () => {
    seedConfigRecord(CONFIG_DESCRIPTOR);

    // CIT-856 (changed deliberately): a status change that also carries an
    // orgId is not a platform decision, so on an agent or tool record
    // updateApp now refuses it as a non-app before the preflight's
    // "orgId cannot be changed" check. It is still refused with no write.
    await expect(
      invokeHandler(
        adminEvent({
          appId: "cfg-1",
          status: "APPROVED",
          orgId: "org-attacker",
        }),
      ),
    ).rejects.toThrow(/App not found/);

    expect(await storedStatus()).toBe("PENDING_APPROVAL");
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  it.each([
    ["a descriptor with no orgId and no manifest", { citadelKind: "agent" }],
    ["a blank top-level orgId", { citadelKind: "agent", orgId: "" }],
    ["a non-string top-level orgId", { citadelKind: "agent", orgId: 7 }],
    // CIT-854 (changed deliberately): this entry had no citadelKind, which
    // infers "agent" and now resolves to the descriptor's org-9. It is an app
    // here so it still covers the manifest-first refusal for a blank orgId.
    [
      "a blank manifest orgId on an app",
      {
        citadelKind: "app",
        orgId: "org-9",
        manifest: { orgId: "", version: 1 },
      },
    ],
  ])(
    "refuses to approve a record with %s, before any registry or ledger write",
    async (_label, descriptor) => {
      seedConfigRecord(descriptor);

      await expect(
        invokeHandler(adminEvent({ appId: "cfg-1", status: "APPROVED" })),
      ).rejects.toThrow(/no organisation/i);

      expect(await storedStatus()).toBe("PENDING_APPROVAL");
      expect(getUpdateResourceStatusCallCount()).toBe(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    },
  );

  // CIT-854 (new): a blank manifest orgId on an agent record no longer
  // matters, the descriptor's orgId decides.
  it("approves an agent record with a blank manifest orgId under its descriptor organisation", async () => {
    seedConfigRecord({
      citadelKind: "agent",
      orgId: "org-9",
      manifest: { orgId: "", version: 1 },
    });

    await invokeHandler(adminEvent({ appId: "cfg-1", status: "APPROVED" }));

    expect(await storedStatus()).toBe("APPROVED");
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    expect(mockWriteAuditRow.mock.calls[0][0].orgId).toBe("org-9");
  });

  it("refuses to reject a record with no resolvable organisation, before any registry or ledger write", async () => {
    seedConfigRecord({ citadelKind: "agent" });

    await expect(
      invokeHandler(
        adminEvent({
          appId: "cfg-1",
          status: "REJECTED",
          statusReason: "no",
        }),
      ),
    ).rejects.toThrow(/no organisation/i);

    expect(await storedStatus()).toBe("PENDING_APPROVAL");
    expect(getUpdateResourceStatusCallCount()).toBe(0);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  it("refuses a decision with no resolvable organisation without any event being emitted", async () => {
    seedConfigRecord({ citadelKind: "agent" });

    await expect(
      invokeHandler(adminEvent({ appId: "cfg-1", status: "APPROVED" })),
    ).rejects.toThrow();

    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });
});
