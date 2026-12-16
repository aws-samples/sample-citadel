/**
 * Unit tests for CIT-854 (Continuum 01a281077d42): app handlers trusting a
 * caller-written manifest on an agent registry record.
 *
 * Agents, apps and tools share the registry's `agent` record type and
 * recordId space; only getApp/deleteApp checked kind before this fix.
 * Everything else that mutates or reads the manifest (commitManifestMutation
 * and its callers: updateApp's non-decision path, grantAppAccess,
 * revokeAppAccess, setAppConfigSchema/Values, setAppAuthConfig; plus
 * runWorkflowBindingUnderLock's callers bindWorkflowToApp/
 * unbindWorkflowFromApp; plus the API-key and access-list handlers) gated
 * only on the record's manifest `access` map — which, on an agent record, is
 * caller-written via publishAgentManifest/importAgent. An architect of the
 * record's own organisation could therefore write `manifest.access =
 * {<developer>: {role: "owner"}}` on an agent they already control, handing
 * that developer the app-mutator surface (rename, grant, revoke, submit for
 * approval) on what the agent resolver itself would still refuse to let them
 * touch — bypassing the agent resolver's own architect-only gate.
 *
 * This file covers:
 *   1. The kind guard: every app handler refuses an agent-kind record with a
 *      forged `manifest.access` owner entry, the same way getApp/deleteApp
 *      already did.
 *   2. Decision-only updateApp calls on an agent/tool record are NOT broken
 *      by the guard (the approvals queue sends agent/tool decisions through
 *      updateApp — frontend/src/services/approvalsService.ts:102-127 — so a
 *      kind guard that also blocked decisions would break approvals).
 *   3. A decision on an agent or tool record takes its organisation from the
 *      server-stamped top-level descriptor `orgId`, never from the
 *      caller-written `manifest.orgId`: the ledger rows, the name-keyed
 *      agents-table row and the app.status event all carry the descriptor
 *      org, and a record without one is refused before any write.
 *   4. stripReservedManifestKeys removes orgId/access/createdBy/status/
 *      decidedBy from a manifest (exercised directly). The three manifest
 *      writers are pinned through their handlers in
 *      agent-config-resolver-registry-crud.test.ts (publishAgentManifest),
 *      agent-import-resolver-reserved-manifest-keys.test.ts (importAgent)
 *      and agent-import-resolver-tier3-propose-accept.test.ts
 *      (acceptProposedManifestTier3).
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.APPS_TABLE = "citadel-apps-test";
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.USER_POOL_ID = "us-east-1_test";
process.env.AUTHORITY_UNITS_TABLE = "test-authority-units";
process.env.AWS_REGION = "us-east-1";

import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";
import { installFakeAppsTable } from "./fixtures/fake-apps-table";

const ebMock = mockClient(EventBridgeClient);
installFakeAppsTable();

import {
  seedMockRegistry,
  resetMockRegistry,
  readMockDescriptor,
  getMockRegistryService,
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

const mockWriteAuditRow = jest.fn().mockResolvedValue("finding-1");
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
}));

const mockSyncNameKeyedRow = jest.fn().mockResolvedValue(undefined);
jest.mock("../registry-sync", () => ({
  ...jest.requireActual("../registry-sync"),
  syncNameKeyedRow: (...args: unknown[]) => mockSyncNameKeyedRow(...args),
}));

import { handler } from "../registry-agent-record-resolver";
import { stripReservedManifestKeys } from "../../utils/citadel-kind";

type HandlerEvent = Parameters<typeof handler>[0];
const invokeHandler = handler as (event: HandlerEvent) => Promise<unknown>;

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  opts: { userId?: string; orgId?: string; groups?: string[] } = {},
) {
  const userId = opts.userId ?? "developer-1";
  const orgId = "orgId" in opts ? opts.orgId : "org-1";
  const claims: Record<string, unknown> = { sub: userId };
  if (orgId !== undefined) claims["custom:organization"] = orgId;
  if (opts.groups !== undefined) claims["cognito:groups"] = opts.groups;
  return {
    info: { fieldName },
    arguments: args,
    identity: { sub: userId, claims },
  } as unknown as HandlerEvent;
}

/**
 * Seeds an AGENT-kind record (no `appId`, no `manifest.agentBindings` /
 * `workflowIds` app markers, so `resolveKind`/`resolveKindFromParsed` both
 * infer "agent") whose manifest carries a forged `access` grant — the shape
 * `publishAgentManifest`/`importAgent` would have stored before this fix,
 * when an architect of org-1 (a role the agent resolver itself would accept
 * for this record) sets `manifest.access` on it directly.
 */
function seedForgedAgent(
  opts: { manifestOrgId?: string; status?: string } = {},
): void {
  seedMockRegistry("agent", "agent-1", {
    name: "Imported Agent",
    description: "An agent record, not an app",
    status: opts.status ?? "DRAFT",
    customDescriptorContent: JSON.stringify({
      // Server-stamped top-level fields (createAgentConfig / importAgent).
      orgId: "org-1",
      createdBy: "architect-1",
      manifest: {
        // The forged entries an architect of org-1 could write via
        // publishAgentManifest before stripReservedManifestKeys existed.
        // orgId defaults to the TRUE org (org-1): the access-grant attack
        // does not need to forge the org too, and assertManifestAccess's
        // own org-match gate would otherwise mask the kind-guard bypass
        // this test targets. The dedicated org-forgery test below passes
        // manifestOrgId explicitly to exercise that separate effect.
        orgId: opts.manifestOrgId ?? "org-1",
        createdBy: "developer-1",
        access: {
          "developer-1": {
            role: "owner",
            grantedAt: "2024-01-01T00:00:00Z",
            grantedBy: "architect-1",
          },
        },
        version: 1,
        status: opts.status ?? "DRAFT",
        // No agentBindings/workflowIds/access-as-app-marker: `access` above
        // IS an app marker in inferKindFromParsed, so this manifest alone
        // would infer "app" by shape. The explicit server-stamped
        // citadelKind below is what the fixed code must rely on instead of
        // shape inference, matching how a real agent record created by
        // createAgentConfig is stamped.
        tools: ["some-tool"],
      },
      citadelKind: "agent",
    }),
  });
}

describe("registry-agent-record-resolver — CIT-854 kind guard", () => {
  beforeEach(() => {
    resetMockRegistry();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    mockWriteAuditRow.mockClear();
    mockWriteAuditRow.mockResolvedValue("finding-1");
    mockSyncNameKeyedRow.mockClear();
  });

  test("updateApp (content edit) refuses an agent record with a forged manifest.access owner grant", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "updateApp",
          { appId: "agent-1", input: { appId: "agent-1", name: "Renamed" } },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  test("grantAppAccess refuses an agent record even for the forged owner", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "grantAppAccess",
          { appId: "agent-1", userId: "second-developer", role: "editor" },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  test("revokeAppAccess refuses an agent record", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "revokeAppAccess",
          { appId: "agent-1", userId: "developer-1" },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  test("setAppConfigSchema refuses an agent record", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "setAppConfigSchema",
          {
            appId: "agent-1",
            schema: JSON.stringify({ type: "object" }),
            version: 1,
          },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  test("setAppAuthConfig refuses an agent record", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "setAppAuthConfig",
          {
            appId: "agent-1",
            authConfig: JSON.stringify({ provider: "cognito" }),
          },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  test("bindWorkflowToApp refuses an agent record", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "bindWorkflowToApp",
          { appId: "agent-1", workflowId: "wf-1" },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  test("listAppAccessEntries refuses an agent record (read surface, same gate)", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "listAppAccessEntries",
          { appId: "agent-1" },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  test("createAppApiKey refuses an agent record", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "createAppApiKey",
          { appId: "agent-1", name: "key-1" },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  test("listAppApiKeys refuses an agent record", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "listAppApiKeys",
          { appId: "agent-1" },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  test("getAppMetrics refuses an agent record", async () => {
    seedForgedAgent();

    await expect(
      invokeHandler(
        makeEvent(
          "getAppMetrics",
          {
            appId: "agent-1",
            startTime: "2024-01-01T00:00:00Z",
            endTime: "2024-01-02T00:00:00Z",
          },
          { userId: "developer-1", orgId: "org-1" },
        ),
      ),
    ).rejects.toThrow("App not found");
  });

  const adminOpts = { userId: "admin-1", orgId: "org-1", groups: ["admin"] };

  function appStatusEventOrgIds(): unknown[] {
    return ebMock
      .commandCalls(PutEventsCommand)
      .map((c) => c.args[0].input.Entries?.[0])
      .filter((e) => e?.DetailType?.startsWith("app.status."))
      .map((e) => JSON.parse(e?.Detail ?? "{}").orgId);
  }

  async function storedStatus(): Promise<string | undefined> {
    return (await getMockRegistryService().getResource("agent", "agent-1"))
      ?.status;
  }

  test("the kind guard never blocks an APPROVED decision on an agent record (approvals queue)", async () => {
    // The approvals queue (frontend approvalsService.decideApproval) sends
    // agent and tool decisions through updateApp with status-only input. The
    // guard added to commitManifestMutation must not reach this path, since
    // decideRecord short-circuits BEFORE commitManifestMutation is called.
    seedForgedAgent({ status: "PENDING_APPROVAL" });

    await invokeHandler(
      makeEvent(
        "updateApp",
        { appId: "agent-1", input: { appId: "agent-1", status: "APPROVED" } },
        adminOpts,
      ),
    );

    expect(await storedStatus()).toBe("APPROVED");
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    for (const call of mockWriteAuditRow.mock.calls) {
      expect(call[0]).toEqual(
        expect.objectContaining({
          scope: "registry-approval",
          decision: "permit",
          targetAgent: "agent-1",
          orgId: "org-1",
          decidedBy: "admin-1",
        }),
      );
    }
    // The manifest write path was never touched.
    const descriptor = readMockDescriptor("agent", "agent-1");
    expect(descriptor.manifest.access["developer-1"].role).toBe("owner");
  });

  test("the kind guard never blocks a REJECTED decision with a reason on an agent record", async () => {
    seedForgedAgent({ status: "PENDING_APPROVAL" });

    await invokeHandler(
      makeEvent(
        "updateApp",
        {
          appId: "agent-1",
          input: {
            appId: "agent-1",
            status: "REJECTED",
            statusReason: "not needed",
          },
        },
        adminOpts,
      ),
    );

    expect(await storedStatus()).toBe("REJECTED");
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    for (const call of mockWriteAuditRow.mock.calls) {
      expect(call[0]).toEqual(
        expect.objectContaining({
          scope: "registry-approval",
          decision: "deny",
          targetAgent: "agent-1",
          orgId: "org-1",
          decidedBy: "admin-1",
        }),
      );
    }
    expect(mockWriteAuditRow.mock.calls[1][0].reason).toContain("not needed");
  });

  test("a decision on an agent whose manifest.orgId is forged records the descriptor organisation everywhere", async () => {
    // Effect (2) of the finding: the manifest is caller-written, so its orgId
    // must not choose the organisation of the ledger rows, the name-keyed
    // agents-table row or the app.status event.
    seedForgedAgent({
      status: "PENDING_APPROVAL",
      manifestOrgId: "org-evil",
    });

    await invokeHandler(
      makeEvent(
        "updateApp",
        { appId: "agent-1", input: { appId: "agent-1", status: "APPROVED" } },
        adminOpts,
      ),
    );

    expect(await storedStatus()).toBe("APPROVED");
    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    expect(mockWriteAuditRow.mock.calls[0][0].orgId).toBe("org-1");
    expect(mockWriteAuditRow.mock.calls[1][0].orgId).toBe("org-1");
    expect(mockSyncNameKeyedRow).toHaveBeenCalledTimes(1);
    expect(mockSyncNameKeyedRow.mock.calls[0][2]).toEqual(
      expect.objectContaining({ recordId: "agent-1", orgId: "org-1" }),
    );
    expect(appStatusEventOrgIds()).toEqual(["org-1"]);
  });

  test("a decision on a tool record whose manifest.orgId is forged records the descriptor organisation", async () => {
    seedMockRegistry("agent", "agent-1", {
      name: "Some Tool",
      description: "A tool record",
      status: "PENDING_APPROVAL",
      customDescriptorContent: JSON.stringify({
        citadelKind: "tool",
        orgId: "org-1",
        createdBy: "architect-1",
        manifest: { orgId: "org-evil", name: "Some Tool" },
      }),
    });

    await invokeHandler(
      makeEvent(
        "updateApp",
        { appId: "agent-1", input: { appId: "agent-1", status: "APPROVED" } },
        adminOpts,
      ),
    );

    expect(mockWriteAuditRow).toHaveBeenCalledTimes(2);
    expect(mockWriteAuditRow.mock.calls[0][0].orgId).toBe("org-1");
    expect(mockWriteAuditRow.mock.calls[1][0].orgId).toBe("org-1");
    expect(appStatusEventOrgIds()).toEqual(["org-1"]);
  });

  test("a decision on an agent with a forged manifest.orgId and no descriptor organisation is refused before any write", async () => {
    seedMockRegistry("agent", "agent-1", {
      name: "Imported Agent",
      description: "An agent record, not an app",
      status: "PENDING_APPROVAL",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        manifest: { orgId: "org-evil", tools: ["some-tool"] },
      }),
    });

    await expect(
      invokeHandler(
        makeEvent(
          "updateApp",
          { appId: "agent-1", input: { appId: "agent-1", status: "APPROVED" } },
          adminOpts,
        ),
      ),
    ).rejects.toThrow(/no organisation/i);

    expect(await storedStatus()).toBe("PENDING_APPROVAL");
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
    expect(mockSyncNameKeyedRow).not.toHaveBeenCalled();
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("stripReservedManifestKeys removes orgId/access/createdBy/status/decidedBy from a submitted manifest", () => {
    // Exercises the writer-side closure directly: the forged values a
    // caller-submitted manifest might carry for CIT-854's two effects
    // (a forged owner grant; a forged tenant for the decision ledger) are
    // all on this list, so a NEW manifest written through either writer
    // (publishAgentManifestRegistry, importAgent) can never carry them from
    // here on, regardless of which kind the record is later read as.
    const submitted = {
      name: "agent",
      description: "d",
      version: "1",
      tools: [],
      orgId: "org-evil",
      access: { "developer-1": { role: "owner" } },
      createdBy: "developer-1",
      status: "APPROVED",
      decidedBy: "developer-1",
      // Non-reserved fields survive the strip.
      systemPrompt: "be helpful",
    };

    const stripped = stripReservedManifestKeys(submitted);

    expect(stripped).not.toHaveProperty("orgId");
    expect(stripped).not.toHaveProperty("access");
    expect(stripped).not.toHaveProperty("createdBy");
    expect(stripped).not.toHaveProperty("status");
    expect(stripped).not.toHaveProperty("decidedBy");
    expect(stripped.name).toBe("agent");
    expect(stripped.systemPrompt).toBe("be helpful");
  });

  test("stripReservedManifestKeys returns {} for non-object input", () => {
    expect(stripReservedManifestKeys(null)).toEqual({});
    expect(stripReservedManifestKeys(undefined)).toEqual({});
    expect(stripReservedManifestKeys([1, 2])).toEqual({});
    expect(stripReservedManifestKeys("not an object")).toEqual({});
  });
});
