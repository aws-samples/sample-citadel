/**
 * Tenancy + role-gate tests for the five agent-config-resolver Registry-path
 * ops named in finding 1fcfd11e:
 *
 *   deleteAgentConfigRegistry(agentId, event)
 *   publishAgentManifestRegistry(agentId, manifestStr, event)
 *   activateProjectAgents(projectId) — gated at the DISPATCH call site via
 *     assertProjectOrgAccess(projectId, event) BEFORE the (deliberately
 *     ungated, internally-reused) core runs. intake-orchestration-resolver.ts
 *     calls activateProjectAgents(projectId) directly with no event — this
 *     preserves that call site untouched (see the pinning test below).
 *   searchAgentConfigsRegistry(query, event) — result-level org filter,
 *     mirroring listAgentConfigsRegistry.
 *   updateAgentConfigRegistry(input, event) — now reconciles the EXISTING
 *     record's orgId (when present) against the caller's org before mutating.
 *
 * Root defect: deleteAgentConfigRegistry, publishAgentManifestRegistry, and
 * activateProjectAgents took no event at all, so ANY authenticated caller of
 * ANY org could delete/publish/activate ANY org's agents. searchAgentConfigs
 * returned unfiltered results across every org. updateAgentConfigRegistry
 * never compared the caller's org against the record it was about to mutate.
 *
 * Fail-closed matrix asserted per gated op: cross-org rejected, same-org
 * allowed, admin bypass, no-org non-admin rejected. delete/publish
 * additionally require isAdminFromEvent || hasRoleFromEvent(event,'architect')
 * (decision 31ee5b5d) — asserted after the org gate so a cross-org caller
 * never learns whether they merely lack the role.
 */
import {
  deleteAgentConfigRegistry,
  publishAgentManifestRegistry,
  searchAgentConfigsRegistry,
  updateAgentConfigRegistry,
  activateProjectAgents,
  handler,
  _resetRegistryService,
} from "../agent-config-resolver";

// ── DDB mock for the GSI query path used by findProjectAgentRecords ───────
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import { mockClient } from "aws-sdk-client-mock";
const dynamoMock = mockClient(DynamoDBDocumentClient);
// requireCallerOrg emits an OrgUnresolved metric; keep it off the real account.
const cwMock = mockClient(CloudWatchClient);

// ── Mock RegistryService ────────────────────────────────────────────────
const mockGetResource = jest.fn();
const mockDeleteResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockListResources = jest.fn();
const mockListResourcesChecked = jest.fn();
const mockSearchResources = jest.fn();
const mockSubmitForApproval = jest.fn();
const mockSerializeCustomMetadata = jest.fn((meta: unknown) =>
  JSON.stringify(meta),
);
const mockDeserializeCustomMetadata = jest.fn(
  (json: string | null, defaults: Record<string, unknown>) => {
    if (!json) return defaults;
    try {
      return { ...defaults, ...JSON.parse(json) };
    } catch {
      return defaults;
    }
  },
);
const mockToRegistryStatus = jest.fn((state: string) => {
  const map: Record<string, string> = {
    active: "APPROVED",
    // Decision a3fb5542: Deactivate is reversible — 'inactive' now maps to
    // DRAFT, not the terminal DEPRECATED.
    inactive: "DRAFT",
    maintenance: "DRAFT",
  };
  return map[state] || "DRAFT";
});

interface RegistryRecordFixture {
  recordId: string;
  name?: string;
  description?: string;
  status?: string;
  customDescriptorContent?: string;
}

const mockMapToAgentConfig = jest.fn((record: RegistryRecordFixture) => {
  const meta = record.customDescriptorContent
    ? (() => {
        try {
          return JSON.parse(record.customDescriptorContent!);
        } catch {
          return {};
        }
      })()
    : {};
  return {
    agentId: record.recordId,
    orgId: typeof meta.orgId === "string" ? meta.orgId : "",
    config: record.description ?? "",
    state: "active",
    categories: [] as string[],
  };
});

jest.mock("../../services/registry-service", () => {
  const MockRS = jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    deleteResource: mockDeleteResource,
    updateResource: mockUpdateResource,
    updateResourceStatus: mockUpdateResourceStatus,
    listResources: mockListResources,
    listResourcesChecked: mockListResourcesChecked,
    searchResources: mockSearchResources,
    submitForApproval: mockSubmitForApproval,
    serializeCustomMetadata: mockSerializeCustomMetadata,
    deserializeCustomMetadata: mockDeserializeCustomMetadata,
    toRegistryStatus: mockToRegistryStatus,
    mapToAgentConfig: mockMapToAgentConfig,
  }));
  MockRS.isThrottlingError = (err: unknown): boolean => {
    const name = (err as { name?: string })?.name ?? "";
    const statusCode = (err as { $metadata?: { httpStatusCode?: number } })
      ?.$metadata?.httpStatusCode;
    return (
      name === "ThrottlingException" ||
      name === "TooManyRequestsException" ||
      statusCode === 429
    );
  };
  return {
    RegistryService: MockRS,
    RegistryRecordStatusValues: {
      DRAFT: "DRAFT",
      PENDING_APPROVAL: "PENDING_APPROVAL",
      APPROVED: "APPROVED",
      REJECTED: "REJECTED",
      DEPRECATED: "DEPRECATED",
      CREATING: "CREATING",
      UPDATING: "UPDATING",
      CREATE_FAILED: "CREATE_FAILED",
      UPDATE_FAILED: "UPDATE_FAILED",
    },
    RegistryThrottledError: class RegistryThrottledError extends Error {
      retryable = true;
      retryAfterMs: number;
      constructor(message: string, retryAfterMs = 5000) {
        super(message);
        this.name = "RegistryThrottledError";
        this.retryAfterMs = retryAfterMs;
      }
    },
  };
});

// The hardened delete writes an audit row and checks references before it
// deletes; these suites test other behaviour, so both are stubbed to the
// permissive case. agent-config-resolver-delete-hardening.test.ts covers them.
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  recordDeleteAudit: jest.fn().mockResolvedValue("finding-1"),
}));
jest.mock("../../utils/agent-referrers", () => ({
  ...jest.requireActual("../../utils/agent-referrers"),
  findAgentReferrers: jest.fn().mockResolvedValue([]),
}));

// assertRowOrg stages the platform-admin write confinement by the role-gate
// mode (CIT-657 PR 4); the mode is stubbed so each test names it.
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

// ── Mock the project-org-access gate for activateProjectAgents dispatch ──
const mockAssertProjectOrgAccess = jest.fn();
jest.mock("../../utils/project-org-access", () => ({
  assertProjectOrgAccess: (...args: unknown[]) =>
    mockAssertProjectOrgAccess(...args),
  ProjectOrgAccessError: class ProjectOrgAccessError extends Error {},
}));

// ── Fixtures ─────────────────────────────────────────────────────────────
const sameOrgEvent = {
  identity: { claims: { "custom:organization": "test-org-a" } },
};
const crossOrgEvent = {
  identity: { claims: { "custom:organization": "other-org" } },
};
const noOrgEvent = { identity: {} };
const adminEvent = {
  identity: {
    claims: {
      "custom:organization": "admin-home-org",
      "cognito:groups": ["admin"],
    },
  },
};
const architectSameOrgEvent = {
  identity: {
    claims: {
      "custom:organization": "test-org-a",
      "cognito:groups": ["architect"],
    },
  },
};

const recordWithOrg = (agentId: string, orgId: string) => ({
  recordId: agentId,
  name: "TestAgent",
  description: '{"name":"TestAgent"}',
  status: "APPROVED",
  customDescriptorContent: JSON.stringify({
    citadelKind: "agent",
    categories: [],
    icon: "",
    state: "active",
    orgId,
  }),
});

// Same org, but an app record (apps share the registry and the recordId
// namespace with agents). The agent mutators must treat it as not-an-agent.
const appRecordWithOrg = (recordId: string, orgId: string) => ({
  recordId,
  name: "TestApp",
  description: '{"name":"TestApp"}',
  status: "APPROVED",
  customDescriptorContent: JSON.stringify({
    citadelKind: "app",
    appId: "app-1",
    manifest: { agentBindings: [] },
    orgId,
  }),
});

const validManifest = JSON.stringify({
  name: "Test Agent",
  description: "A test agent",
  version: "1.0.0",
});

describe("agent-config-resolver — tenancy + role gate (finding 1fcfd11e)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
      AGENT_CONFIG_TABLE: "test-agents",
    };
    _resetRegistryService();
    jest.clearAllMocks();
    mockRoleGateMode.mockResolvedValue("shadow");
    dynamoMock.reset();
    cwMock.reset();
    // Default: GSI query returns empty (tests that need records override this)
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  // ─── deleteAgentConfigRegistry ────────────────────────────────────────

  describe("deleteAgentConfigRegistry", () => {
    test("cross-org caller (architect role) is rejected before deleteResource is called", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "test-org-a"));

      const result = await deleteAgentConfigRegistry("agent-1", {
        identity: {
          claims: {
            "custom:organization": "other-org",
            "cognito:groups": ["architect"],
          },
        },
      });

      expect(mockDeleteResource).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
    });

    test("same-org architect caller is allowed", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "test-org-a"));
      mockDeleteResource.mockResolvedValue(undefined);

      const result = await deleteAgentConfigRegistry(
        "agent-1",
        architectSameOrgEvent,
      );

      expect(mockDeleteResource).toHaveBeenCalledWith("agent", "agent-1");
      expect(result.success).toBe(true);
    });

    test("same-org architect cannot delete an app record through the agent mutator", async () => {
      mockGetResource.mockResolvedValue(
        appRecordWithOrg("agent-1", "test-org-a"),
      );

      const result = await deleteAgentConfigRegistry(
        "agent-1",
        architectSameOrgEvent,
      );

      expect(mockDeleteResource).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
    });

    test("admin of another org passes the org and role gate while the role gate is shadow", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "other-org"));
      mockDeleteResource.mockResolvedValue(undefined);

      const result = await deleteAgentConfigRegistry("agent-1", adminEvent);

      expect(mockDeleteResource).toHaveBeenCalledWith("agent", "agent-1");
      expect(result.success).toBe(true);
    });

    test("no-org non-admin caller is rejected", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "test-org-a"));

      const result = await deleteAgentConfigRegistry("agent-1", noOrgEvent);

      expect(mockDeleteResource).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
    });

    test("role gate: same-org caller WITHOUT architect/admin role is rejected", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "test-org-a"));

      const result = await deleteAgentConfigRegistry("agent-1", sameOrgEvent);

      expect(mockDeleteResource).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
    });
  });

  // ─── publishAgentManifestRegistry ─────────────────────────────────────

  describe("publishAgentManifestRegistry", () => {
    test("cross-org caller (architect role) is rejected before updateResource is called", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "test-org-a"));

      await expect(
        publishAgentManifestRegistry("agent-1", validManifest, {
          identity: {
            claims: {
              "custom:organization": "other-org",
              "cognito:groups": ["architect"],
            },
          },
        }),
      ).rejects.toThrow();
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("same-org architect caller is allowed", async () => {
      const record = recordWithOrg("agent-1", "test-org-a");
      mockGetResource.mockResolvedValue(record);
      mockUpdateResource.mockResolvedValue(record);

      const result = await publishAgentManifestRegistry(
        "agent-1",
        validManifest,
        architectSameOrgEvent,
      );

      expect(mockUpdateResource).toHaveBeenCalled();
      expect(result.agentId).toBe("agent-1");
    });

    test("admin of another org passes the org and role gate while the role gate is shadow", async () => {
      const record = recordWithOrg("agent-1", "other-org");
      mockGetResource.mockResolvedValue(record);
      mockUpdateResource.mockResolvedValue(record);

      const result = await publishAgentManifestRegistry(
        "agent-1",
        validManifest,
        adminEvent,
      );

      expect(mockUpdateResource).toHaveBeenCalled();
      expect(result.agentId).toBe("agent-1");
    });

    test("same-org architect cannot publish a manifest onto an app record through the agent mutator", async () => {
      mockGetResource.mockResolvedValue(
        appRecordWithOrg("agent-1", "test-org-a"),
      );

      await expect(
        publishAgentManifestRegistry(
          "agent-1",
          validManifest,
          architectSameOrgEvent,
        ),
      ).rejects.toThrow("Agent config not found: agent-1");
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("no-org non-admin caller is rejected", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "test-org-a"));

      await expect(
        publishAgentManifestRegistry("agent-1", validManifest, noOrgEvent),
      ).rejects.toThrow();
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("role gate: same-org caller WITHOUT architect/admin role is rejected", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "test-org-a"));

      await expect(
        publishAgentManifestRegistry("agent-1", validManifest, sameOrgEvent),
      ).rejects.toThrow();
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });
  });

  // ─── searchAgentConfigsRegistry ────────────────────────────────────────

  describe("searchAgentConfigsRegistry", () => {
    const records = [
      recordWithOrg("agent-a", "test-org-a"),
      recordWithOrg("agent-b", "other-org"),
    ];

    test("results are filtered to the caller's org", async () => {
      mockSearchResources.mockResolvedValue(records);

      const result = await searchAgentConfigsRegistry("test", sameOrgEvent);

      expect(result.map((r) => r.agentId)).toEqual(["agent-a"]);
    });

    test("admin sees results across all orgs (no filter)", async () => {
      mockSearchResources.mockResolvedValue(records);

      const result = await searchAgentConfigsRegistry("test", adminEvent);

      expect(result.map((r) => r.agentId).sort()).toEqual([
        "agent-a",
        "agent-b",
      ]);
    });

    test("no-org non-admin caller gets an empty list and no search call", async () => {
      mockSearchResources.mockResolvedValue(records);

      const result = await searchAgentConfigsRegistry("test", noOrgEvent);

      expect(result).toEqual([]);
      expect(mockSearchResources).not.toHaveBeenCalled();
    });
  });

  // ─── updateAgentConfigRegistry — cross-org reconciliation against EXISTING record ──

  describe("updateAgentConfigRegistry — existing-record org reconciliation", () => {
    test("cross-org caller is rejected when the EXISTING record has an orgId that differs", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "test-org-a"));

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          crossOrgEvent,
        ),
      ).rejects.toThrow();
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    // CIT-640: editing a record whose registry status is not DRAFT needs admin
    // or architect. The role gate itself is covered in
    // agent-config-resolver-update-role-gate.test.ts; these two pin the org
    // gate's same-org pass for a DRAFT (any member) and an APPROVED record
    // (architect).
    test("same-org caller who created the DRAFT is allowed to edit it", async () => {
      // CIT-767: a DRAFT is changed only by its creator or an admin.
      const base = recordWithOrg("agent-1", "test-org-a");
      const record = {
        ...base,
        status: "DRAFT",
        customDescriptorContent: JSON.stringify({
          ...JSON.parse(base.customDescriptorContent as string),
          createdBy: "user-creator",
        }),
      };
      mockGetResource.mockResolvedValue(record);
      mockUpdateResource.mockResolvedValue(record);

      const result = await updateAgentConfigRegistry(
        { agentId: "agent-1", categories: ["x"] },
        {
          identity: {
            sub: "user-creator",
            claims: { "custom:organization": "test-org-a" },
          },
        },
      );

      expect(mockUpdateResource).toHaveBeenCalled();
      expect(result.agentId).toBe("agent-1");
    });

    test("same-org architect is allowed to edit an APPROVED record", async () => {
      const record = recordWithOrg("agent-1", "test-org-a");
      mockGetResource.mockResolvedValue(record);
      mockUpdateResource.mockResolvedValue(record);

      const result = await updateAgentConfigRegistry(
        { agentId: "agent-1", categories: ["x"] },
        architectSameOrgEvent,
      );

      expect(mockUpdateResource).toHaveBeenCalled();
      expect(result.agentId).toBe("agent-1");
    });

    test("admin of another org passes the org gate while the role gate is shadow", async () => {
      const record = recordWithOrg("agent-1", "other-org");
      mockGetResource.mockResolvedValue(record);
      mockUpdateResource.mockResolvedValue(record);

      const result = await updateAgentConfigRegistry(
        { agentId: "agent-1", categories: ["x"] },
        adminEvent,
      );

      expect(mockUpdateResource).toHaveBeenCalled();
      expect(result.agentId).toBe("agent-1");
    });

    // INVERTED: this test used to assert that a legacy record with NO orgId
    // was NOT blocked (the "fallback path preserved"), which let any caller
    // with some org mutate an unowned row and stamp their own org onto it.
    // assertRowOrg's contract is fail-closed on a row without orgId, so a
    // non-admin is now denied.
    test("legacy record with NO orgId is denied to a non-admin caller and never written", async () => {
      const legacyRecord = {
        recordId: "agent-1",
        name: "ExistingAgent",
        description: '{"name":"ExistingAgent"}',
        status: "APPROVED",
        customDescriptorContent: JSON.stringify({
          citadelKind: "agent",
          categories: [],
          icon: "",
          state: "active",
        }),
      };
      mockGetResource.mockResolvedValue(legacyRecord);
      mockUpdateResource.mockResolvedValue(legacyRecord);

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          sameOrgEvent,
        ),
      ).rejects.toThrow();

      expect(mockUpdateResource).not.toHaveBeenCalled();
      expect(mockSerializeCustomMetadata).not.toHaveBeenCalled();
    });

    test("same-org caller cannot update an app record through the agent mutator", async () => {
      mockGetResource.mockResolvedValue(
        appRecordWithOrg("agent-1", "test-org-a"),
      );

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          sameOrgEvent,
        ),
      ).rejects.toThrow("Agent config not found: agent-1");
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("no-org non-admin caller is rejected when the EXISTING record has an orgId", async () => {
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "test-org-a"));

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          noOrgEvent,
        ),
      ).rejects.toThrow();
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });
  });

  // ─── activateProjectAgents dispatch — org gate via assertProjectOrgAccess ──

  describe("activateProjectAgents dispatch gate (assertProjectOrgAccess)", () => {
    const makeEvent = (
      fieldName: string,
      args: Record<string, unknown>,
      identity: Record<string, unknown> = {},
    ) => ({ info: { fieldName }, arguments: args, identity });

    test('dispatch calls assertProjectOrgAccess(projectId, event, "write") BEFORE activation runs', async () => {
      mockAssertProjectOrgAccess.mockResolvedValue(undefined);
      // Provide one GSI row so the zero-records ValidationError does not fire.
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            agentId: "cache-r1",
            registryRecordId: "r1",
            sourceProjectId: "proj-1",
            orgId: "test-org-a",
            name: "Agent One",
          },
        ],
      });
      mockGetResource.mockResolvedValue({
        recordId: "r1",
        name: "Agent One",
        status: "APPROVED",
        customDescriptorContent: JSON.stringify({
          orgId: "test-org-a",
          categories: [],
          state: "active",
          manifest: {},
        }),
      });

      await handler(
        makeEvent(
          "activateProjectAgents",
          { projectId: "proj-1" },
          {
            claims: { "custom:organization": "test-org-a" },
          },
        ),
      );

      expect(mockAssertProjectOrgAccess).toHaveBeenCalledWith(
        "proj-1",
        expect.anything(),
        "write",
      );
    });

    test("dispatch propagates a rejection from assertProjectOrgAccess and never lists/activates", async () => {
      mockAssertProjectOrgAccess.mockRejectedValue(new Error("Access denied"));

      await expect(
        handler(
          makeEvent(
            "activateProjectAgents",
            { projectId: "proj-1" },
            {
              claims: { "custom:organization": "other-org" },
            },
          ),
        ),
      ).rejects.toThrow();
      expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
      expect(mockGetResource).not.toHaveBeenCalled();
      expect(mockSubmitForApproval).not.toHaveBeenCalled();
    });

    const draftRecord = (id: string, name: string, orgId?: string) => ({
      recordId: id,
      name,
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        categories: [],
        state: "inactive",
        manifest: {},
        ...(orgId === undefined ? {} : { orgId }),
      }),
    });

    test("non-admin: only the caller's organisation's and shared records are submitted or named (mixed-organisation rows)", async () => {
      mockAssertProjectOrgAccess.mockResolvedValue(undefined);
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            agentId: "c-a",
            registryRecordId: "r-a",
            sourceProjectId: "proj-1",
            orgId: "test-org-a",
          },
          {
            agentId: "c-b",
            registryRecordId: "r-b",
            sourceProjectId: "proj-1",
            orgId: "test-org-b",
          },
          {
            agentId: "c-none",
            registryRecordId: "r-none",
            sourceProjectId: "proj-1",
          },
          {
            agentId: "c-all",
            registryRecordId: "r-all",
            sourceProjectId: "proj-1",
            orgId: "All Organizations",
          },
        ],
      });
      const byId: Record<string, unknown> = {
        "r-a": draftRecord("r-a", "Org A Agent", "test-org-a"),
        "r-b": draftRecord("r-b", "Org B Agent", "test-org-b"),
        "r-none": draftRecord("r-none", "Unowned Agent"),
        "r-all": {
          ...draftRecord("r-all", "Shared Agent", "All Organizations"),
          status: "APPROVED",
        },
      };
      mockGetResource.mockImplementation(
        async (_k: string, id: string) => byId[id],
      );
      mockSubmitForApproval.mockResolvedValue(undefined);

      const result = await handler(
        makeEvent(
          "activateProjectAgents",
          { projectId: "proj-1" },
          { claims: { "custom:organization": "test-org-a" } },
        ),
      );

      expect(mockGetResource.mock.calls.map((c) => c[1]).sort()).toEqual([
        "r-a",
        "r-all",
      ]);
      expect(mockSubmitForApproval.mock.calls).toEqual([["r-a"]]);
      expect(JSON.stringify(result)).not.toContain("Org B Agent");
      expect(JSON.stringify(result)).not.toContain("Unowned Agent");
      expect(result.alreadyActive).toEqual(["Shared Agent"]);
    });

    test("non-admin with no organisation claim is refused before any lookup or submission", async () => {
      mockAssertProjectOrgAccess.mockResolvedValue(undefined);
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            agentId: "c-1",
            registryRecordId: "r-1",
            sourceProjectId: "proj-1",
          },
        ],
      });
      mockGetResource.mockResolvedValue(draftRecord("r-1", "Legacy Agent"));

      await expect(
        handler(
          makeEvent(
            "activateProjectAgents",
            { projectId: "proj-1" },
            { claims: {} },
          ),
        ),
      ).rejects.toThrow(
        "Organisation could not be determined for this account",
      );
      expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
      expect(mockGetResource).not.toHaveBeenCalled();
      expect(mockSubmitForApproval).not.toHaveBeenCalled();
      const metrics = cwMock.commandCalls(PutMetricDataCommand);
      expect(metrics).toHaveLength(1);
      expect(metrics[0].args[0].input.MetricData?.[0]?.Dimensions).toEqual([
        { Name: "resolver", Value: "AgentConfigResolver" },
      ]);
    });

    test("non-admin whose project rows are all filtered out gets 'No agents found' and nothing is fetched or submitted", async () => {
      mockAssertProjectOrgAccess.mockResolvedValue(undefined);
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            agentId: "c-none",
            registryRecordId: "r-none",
            sourceProjectId: "proj-1",
          },
          {
            agentId: "c-b",
            registryRecordId: "r-b",
            sourceProjectId: "proj-1",
            orgId: "test-org-b",
          },
        ],
      });

      await expect(
        handler(
          makeEvent(
            "activateProjectAgents",
            { projectId: "proj-1" },
            { claims: { "custom:organization": "test-org-a" } },
          ),
        ),
      ).rejects.toThrow("ValidationError: No agents found for project proj-1");
      expect(mockGetResource).not.toHaveBeenCalled();
      expect(mockSubmitForApproval).not.toHaveBeenCalled();
    });

    test("PINNING: a platform admin is not organisation-filtered (sees every record under the project, even with no claim org match)", async () => {
      mockAssertProjectOrgAccess.mockResolvedValue(undefined);
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            agentId: "c-a",
            registryRecordId: "r-a",
            sourceProjectId: "proj-1",
            orgId: "test-org-a",
          },
          {
            agentId: "c-b",
            registryRecordId: "r-b",
            sourceProjectId: "proj-1",
            orgId: "test-org-b",
          },
          {
            agentId: "c-none",
            registryRecordId: "r-none",
            sourceProjectId: "proj-1",
          },
        ],
      });
      const byId: Record<string, unknown> = {
        "r-a": draftRecord("r-a", "Org A Agent", "test-org-a"),
        "r-b": draftRecord("r-b", "Org B Agent", "test-org-b"),
        "r-none": draftRecord("r-none", "Unowned Agent"),
      };
      mockGetResource.mockImplementation(
        async (_k: string, id: string) => byId[id],
      );
      mockSubmitForApproval.mockResolvedValue(undefined);

      await handler(
        makeEvent(
          "activateProjectAgents",
          { projectId: "proj-1" },
          {
            claims: {
              "custom:organization": "admin-home-org",
              "cognito:groups": ["admin"],
            },
          },
        ),
      );

      expect(mockSubmitForApproval.mock.calls.map((c) => c[0]).sort()).toEqual([
        "r-a",
        "r-b",
        "r-none",
      ]);
    });

    test("PINNING: activateProjectAgents(projectId) itself remains callable with NO event (intake-orchestration-resolver.ts's internal call site)", async () => {
      // Provide one GSI row so the zero-records ValidationError does not fire.
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            agentId: "cache-r1",
            registryRecordId: "r1",
            sourceProjectId: "proj-1",
            orgId: "org-a",
            name: "Agent One",
          },
        ],
      });
      // The record is already APPROVED, so it lands in alreadyActive.
      // manifest:{} is required for resolveKind to infer kind=agent (not tool).
      mockGetResource.mockResolvedValue({
        recordId: "r1",
        name: "Agent One",
        status: "APPROVED",
        customDescriptorContent: JSON.stringify({
          orgId: "org-a",
          categories: [],
          state: "active",
          manifest: {},
        }),
      });

      const result = await activateProjectAgents("proj-1");

      // One already-active agent; the internal core returns without error.
      expect(result.alreadyActive).toEqual(["Agent One"]);
      expect(result.failed).toEqual([]);
      // The core takes no event and never calls assertProjectOrgAccess; only
      // the dispatch wrapper does, and it passes the caller's organisation.
      // Omitting the organisation here skips the row filter (see the
      // dispatch tests above); intake passes its own organisation.
      expect(mockAssertProjectOrgAccess).not.toHaveBeenCalled();
    });
  });
  // ─── CIT-657 PR 4: platform-admin writes are confined (strict) ────────

  describe("platform-admin write confinement (strict)", () => {
    const adminNoOrgEvent = {
      identity: { claims: { "cognito:groups": ["admin"] } },
    };

    test("deleteAgentConfigRegistry: refuses an admin of another org before any delete", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "other-org"));

      const result = await deleteAgentConfigRegistry("agent-1", adminEvent);

      expect(result.success).toBe(false);
      expect(mockDeleteResource).not.toHaveBeenCalled();
    });

    test("publishAgentManifestRegistry: refuses an admin of another org before any update", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "other-org"));

      await expect(
        publishAgentManifestRegistry("agent-1", validManifest, adminEvent),
      ).rejects.toThrow("Access denied");
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("updateAgentConfigRegistry: refuses an admin of another org before any update", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "other-org"));

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          adminEvent,
        ),
      ).rejects.toThrow("Access denied");
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("updateAgentConfigRegistry: refuses an admin with no organisation claim", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      mockGetResource.mockResolvedValue(recordWithOrg("agent-1", "other-org"));

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          adminNoOrgEvent,
        ),
      ).rejects.toThrow("Access denied");
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("updateAgentConfigRegistry: passes an admin on a record of its own org", async () => {
      mockRoleGateMode.mockResolvedValue("strict");
      const record = recordWithOrg("agent-1", "admin-home-org");
      mockGetResource.mockResolvedValue(record);
      mockUpdateResource.mockResolvedValue(record);

      await updateAgentConfigRegistry(
        { agentId: "agent-1", categories: ["x"] },
        adminEvent,
      );

      expect(mockUpdateResource).toHaveBeenCalled();
    });
  });
});
