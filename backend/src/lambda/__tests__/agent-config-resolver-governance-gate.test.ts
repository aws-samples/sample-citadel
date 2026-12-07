/**
 * Governance activation gate tests for agent-config-resolver (US-IMP).
 *
 * The gate fires ONLY on the APPROVED (activation) transition for an
 * IMPORTED (governanceAttestation present), NOT-YET-ATTESTED Registry record.
 * Every other path — non-imported agents, deactivation, metadata-only
 * updates, already-attested records — must behave exactly as before.
 *
 * RegistryService, getGovernanceEnforce and publishEvent are all mocked so the
 * gate logic is exercised without touching the AgentCore Registry SDK, SSM, or
 * EventBridge.
 */
import {
  updateAgentConfigRegistry,
  activateProjectAgents,
  _resetRegistryService,
} from "../agent-config-resolver";

// ── DDB mock for the GSI query path used by findProjectAgentRecords ───────
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
const dynamoMock = mockClient(DynamoDBDocumentClient);

// ── Mock RegistryService ──────────────────────────────────────────────────
const mockGetResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSubmitForApproval = jest.fn();
const mockListResources = jest.fn();
const mockListResourcesChecked = jest.fn();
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
    // Decision 3d5843e9 (supersedes a3fb5542; finding 462c17ad): 'maintenance'
    // is the deprecate-intent value -> DEPRECATED. 'inactive' now throws in
    // the real toRegistryStatus, but the resolver's own early guard rejects
    // it before this mock would ever be reached.
    maintenance: "DEPRECATED",
  };
  return map[state] || "DEPRECATED";
});
const mockMapToAgentConfig = jest.fn(
  (record: { recordId: string; description?: string }) => ({
    agentId: record.recordId,
    config: record.description || "",
    state: "active",
    categories: [],
  }),
);

jest.mock("../../services/registry-service", () => {
  const MockRS = jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    updateResource: mockUpdateResource,
    updateResourceStatus: mockUpdateResourceStatus,
    submitForApproval: mockSubmitForApproval,
    listResources: mockListResources,
    listResourcesChecked: mockListResourcesChecked,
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
    __esModule: true,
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

// ── Mock the governance rollout flag reader (reads SSM; never AWS) ──────────
const mockGetGovernanceEnforce = jest.fn();
jest.mock("../../utils/governance-flag", () => ({
  __esModule: true,
  getGovernanceEnforce: (...args: unknown[]) =>
    mockGetGovernanceEnforce(...args),
  // The org-aware resolver delegates to the deployment-mode mock here (no org
  // override in these tests; the override itself is covered in
  // utils/__tests__/governance-flag-org-mode.test.ts).
  resolveEnforcementModeForOrgName: (_org: string, env: string) =>
    mockGetGovernanceEnforce(env),
}));

// ── Mock the EventBridge publisher (best-effort gate telemetry) ────────────
const mockPublishEvent = jest.fn();
jest.mock("../../utils/events", () => ({
  __esModule: true,
  publishEvent: (...args: unknown[]) => mockPublishEvent(...args),
}));

// ── Fixtures ───────────────────────────────────────────────────────────────

/**
 * AppSync identity carrying a tenant claim (so extractOrgFromEvent resolves).
 * The caller is an architect: updating a record that is not a DRAFT needs
 * admin or architect (CIT-640).
 */
const eventWithOrg = {
  identity: {
    claims: {
      "custom:organization": "test-org-a",
      "cognito:groups": ["architect"],
    },
  },
};

const importedMeta = (status: "pending" | "attested") => ({
  citadelKind: "agent",
  categories: [],
  icon: "",
  state: "active",
  orgId: "test-org-a",
  governanceAttestation: {
    status,
    enforcementMode: "permissive",
    authorityRequested: true,
    requestedAt: "2026-01-01T00:00:00.000Z",
  },
});

const importedRecord = (
  status: "pending" | "attested",
  recordStatus = "PENDING_APPROVAL",
) => ({
  recordId: "agent-imp-1",
  name: "ImportedAgent",
  description: '{"name":"ImportedAgent"}',
  status: recordStatus,
  customDescriptorContent: JSON.stringify(importedMeta(status)),
  createdAt: new Date("2025-01-01"),
  updatedAt: new Date("2025-01-01"),
});

const nonImportedRecord = (recordStatus = "PENDING_APPROVAL") => ({
  recordId: "agent-plain-1",
  name: "PlainAgent",
  description: '{"name":"PlainAgent"}',
  status: recordStatus,
  customDescriptorContent: JSON.stringify({
    citadelKind: "agent",
    categories: [],
    icon: "",
    state: "active",
    orgId: "test-org-a",
  }),
  createdAt: new Date("2025-01-01"),
  updatedAt: new Date("2025-01-01"),
});

describe("agent-config-resolver governance activation gate (US-IMP)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
      AGENT_CONFIG_TABLE: "test-agents",
      ENVIRONMENT: "dev",
    };
    _resetRegistryService();
    jest.clearAllMocks();
    dynamoMock.reset();
    // Default: GSI query returns empty (tests that need records override this)
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  // ─── updateAgentConfigRegistry ─────────────────────────────────────────

  describe("updateAgentConfigRegistry", () => {
    test("imported + pending + strict → THROWS and does NOT write APPROVED status", async () => {
      mockGetResource.mockResolvedValue(importedRecord("pending"));
      mockUpdateResource.mockResolvedValue(importedRecord("pending"));
      mockGetGovernanceEnforce.mockResolvedValue("strict");

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-imp-1", state: "active" },
          eventWithOrg,
        ),
      ).rejects.toThrow(/Activation blocked.*agent-imp-1/);

      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    });

    test.each(["shadow", "permissive"])(
      "imported + pending + %s → activation PROCEEDS and emits a gate event with orgId",
      async (mode) => {
        mockGetResource.mockResolvedValue(importedRecord("pending"));
        mockUpdateResource.mockResolvedValue(importedRecord("pending"));
        mockGetGovernanceEnforce.mockResolvedValue(mode);

        await updateAgentConfigRegistry(
          { agentId: "agent-imp-1", state: "active" },
          eventWithOrg,
        );

        expect(mockSubmitForApproval).toHaveBeenCalledWith("agent-imp-1");
        expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
          "agent",
          "agent-imp-1",
          "APPROVED",
        );
        expect(mockPublishEvent).toHaveBeenCalledTimes(1);
        const evt = mockPublishEvent.mock.calls[0][0];
        expect(evt.payload).toMatchObject({
          agentId: "agent-imp-1",
          attestationStatus: "pending",
          mode,
        });
        // orgId stamped from the record's server-owned metadata, not client.
        expect(evt.orgId).toBe("test-org-a");
      },
    );

    test.each(["strict", "shadow", "permissive"])(
      "imported + attested + %s → activation PROCEEDS, no gate event, flag never read",
      async (mode) => {
        mockGetResource.mockResolvedValue(importedRecord("attested"));
        mockUpdateResource.mockResolvedValue(importedRecord("attested"));
        mockGetGovernanceEnforce.mockResolvedValue(mode);

        await updateAgentConfigRegistry(
          { agentId: "agent-imp-1", state: "active" },
          eventWithOrg,
        );

        expect(mockSubmitForApproval).toHaveBeenCalledWith("agent-imp-1");
        expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
          "agent",
          "agent-imp-1",
          "APPROVED",
        );
        expect(mockPublishEvent).not.toHaveBeenCalled();
        expect(mockGetGovernanceEnforce).not.toHaveBeenCalled();
      },
    );

    test("REGRESSION: non-imported + strict → activation unchanged, gate never fires", async () => {
      mockGetResource.mockResolvedValue(nonImportedRecord());
      mockUpdateResource.mockResolvedValue(nonImportedRecord());
      mockGetGovernanceEnforce.mockResolvedValue("strict");

      await updateAgentConfigRegistry(
        { agentId: "agent-plain-1", state: "active" },
        eventWithOrg,
      );

      expect(mockSubmitForApproval).toHaveBeenCalledWith("agent-plain-1");
      expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
        "agent",
        "agent-plain-1",
        "APPROVED",
      );
      expect(mockGetGovernanceEnforce).not.toHaveBeenCalled();
      expect(mockPublishEvent).not.toHaveBeenCalled();
    });

    test("imported + pending + strict + DEPRECATE (state→maintenance) → gate does NOT fire", async () => {
      // Record is currently APPROVED; transition target is DEPRECATED
      // (decision 3d5843e9/finding 462c17ad — deprecate intent expressed via
      // state:"maintenance", since the registry rejects DRAFT as an
      // UpdateRegistryRecordStatus target and 'inactive' is now a structured
      // error before any registry call), not APPROVED, so the activation
      // gate stays a no-op.
      mockGetResource.mockResolvedValue(importedRecord("pending", "APPROVED"));
      mockUpdateResource.mockResolvedValue(
        importedRecord("pending", "APPROVED"),
      );
      mockGetGovernanceEnforce.mockResolvedValue("strict");

      await updateAgentConfigRegistry(
        { agentId: "agent-imp-1", state: "maintenance" },
        eventWithOrg,
      );

      expect(mockUpdateResourceStatus).toHaveBeenCalledWith(
        "agent",
        "agent-imp-1",
        "DEPRECATED",
        undefined,
        "APPROVED",
      );
      expect(mockGetGovernanceEnforce).not.toHaveBeenCalled();
      expect(mockPublishEvent).not.toHaveBeenCalled();
    });

    test("imported + pending + strict + METADATA-ONLY (no state) → gate does NOT fire", async () => {
      mockGetResource.mockResolvedValue(
        importedRecord("pending", "PENDING_APPROVAL"),
      );
      mockUpdateResource.mockResolvedValue(
        importedRecord("pending", "PENDING_APPROVAL"),
      );
      mockGetGovernanceEnforce.mockResolvedValue("strict");

      await updateAgentConfigRegistry(
        { agentId: "agent-imp-1", categories: ["x"] },
        eventWithOrg,
      );

      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
      expect(mockGetGovernanceEnforce).not.toHaveBeenCalled();
      expect(mockPublishEvent).not.toHaveBeenCalled();
    });
  });

  // ─── activateProjectAgents (batch APPROVED path) ───────────────────────

  describe("activateProjectAgents", () => {
    const importedBatchRecord = {
      recordId: "imp-1",
      name: "Imported",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        sourceProjectId: "proj-1",
        ...importedMeta("pending"),
      }),
    };
    const plainBatchRecord = {
      recordId: "plain-1",
      name: "Plain",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        sourceProjectId: "proj-1",
        categories: [],
        icon: "",
        state: "active",
      }),
    };

    test("strict → imported-unattested agent lands in failed without aborting the batch", async () => {
      // GSI returns cache rows for the two agents
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            agentId: "imp-cache",
            registryRecordId: "imp-1",
            sourceProjectId: "proj-1",
            orgId: "org-a",
            name: "Imported",
          },
          {
            agentId: "plain-cache",
            registryRecordId: "plain-1",
            sourceProjectId: "proj-1",
            orgId: "org-a",
            name: "Plain",
          },
        ],
      });
      // getResource returns full records
      mockGetResource
        .mockResolvedValueOnce(importedBatchRecord)
        .mockResolvedValueOnce(plainBatchRecord);
      mockGetGovernanceEnforce.mockResolvedValue("strict");

      const res = await activateProjectAgents("proj-1");

      expect(res.failed).toContain("Imported");
      expect(res.activated).toContain("Plain");
      // Only the non-imported agent's submit-for-approval happened; the gate
      // blocked the imported one before its write.
      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
      expect(mockSubmitForApproval).toHaveBeenCalledTimes(1);
      expect(mockSubmitForApproval).toHaveBeenCalledWith("plain-1");
    });

    test("shadow → imported-unattested agent activates and emits a gate event with orgId", async () => {
      // GSI returns cache row for the imported agent
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            agentId: "imp-cache",
            registryRecordId: "imp-1",
            sourceProjectId: "proj-1",
            orgId: "org-a",
            name: "Imported",
          },
        ],
      });
      mockGetResource.mockResolvedValueOnce(importedBatchRecord);
      mockGetGovernanceEnforce.mockResolvedValue("shadow");

      const res = await activateProjectAgents("proj-1");

      expect(res.activated).toContain("Imported");
      expect(mockSubmitForApproval).toHaveBeenCalledWith("imp-1");
      expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
        "agent",
        "imp-1",
        "APPROVED",
      );
      expect(mockPublishEvent).toHaveBeenCalledTimes(1);
      const evt = mockPublishEvent.mock.calls[0][0];
      // orgId extracted from the record's server-owned metadata.
      expect(evt.orgId).toBe("test-org-a");
    });
  });
});
