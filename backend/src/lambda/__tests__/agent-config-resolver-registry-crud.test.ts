/**
 * Tests for Registry-backed CRUD functions in agent-config-resolver (task 6.4)
 *
 * Validates: Requirements 3.3, 3.4, 3.5, 3.7, 12.1, 12.2
 */
import {
  createAgentConfigRegistry,
  updateAgentConfigRegistry,
  deleteAgentConfigRegistry,
  publishAgentManifestRegistry,
  _resetRegistryService,
} from "../agent-config-resolver";

// ---------------------------------------------------------------------------
// Mock RegistryService
// ---------------------------------------------------------------------------

const mockCreateResource = jest.fn();
const mockGetResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockDeleteResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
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
  // Decision 3d5843e9 (supersedes a3fb5542; finding 462c17ad): the AWS
  // registry rejects DRAFT as an UpdateRegistryRecordStatus target.
  // 'inactive' now throws in the real toRegistryStatus (see
  // registry-service.ts) — the resolver intercepts it even earlier with a
  // structured error before this mock would ever be reached in practice.
  // 'maintenance' is repurposed as the deprecate-intent value -> DEPRECATED.
  const map: Record<string, string> = {
    active: "APPROVED",
    maintenance: "DEPRECATED",
  };
  return map[state] || "DEPRECATED";
});

/** Registry record fixture shape consumed by the mock mapper. */
interface RegistryRecordFixture {
  recordId: string;
  name?: string;
  description?: string;
  status?: string;
  customDescriptorContent?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

const mockMapToAgentConfig = jest.fn((record: RegistryRecordFixture) => {
  // Mirror the real mapper's orgId projection so the new tenancy gate
  // (finding 1fcfd11e) — which reads mapToAgentConfig(...).orgId — sees the
  // same orgId these fixtures carry in customDescriptorContent.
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
    orgId: typeof meta.orgId === "string" ? meta.orgId : undefined,
    config: record.description || "",
    state: "active",
    categories: [],
    createdAt: record.createdAt?.toISOString?.() ?? record.createdAt,
    updatedAt: record.updatedAt?.toISOString?.() ?? record.updatedAt,
  };
});

jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getRegistryId: () => "test-registry",
    createResource: mockCreateResource,
    getResource: mockGetResource,
    updateResource: mockUpdateResource,
    deleteResource: mockDeleteResource,
    updateResourceStatus: mockUpdateResourceStatus,
    submitForApproval: mockSubmitForApproval,
    serializeCustomMetadata: mockSerializeCustomMetadata,
    deserializeCustomMetadata: mockDeserializeCustomMetadata,
    toRegistryStatus: mockToRegistryStatus,
    mapToAgentConfig: mockMapToAgentConfig,
  })),
  // The activation gate (US-IMP) guards on RegistryRecordStatusValues.APPROVED;
  // the real registry-service exports these enum values, so the test double
  // must export them too (mirrors agent-config-resolver.test.ts).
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
}));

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

describe("Registry-backed CRUD functions (task 6.4)", () => {
  const originalEnv = process.env;
  // Fixture identity that carries a tenant claim the same way AppSync
  // delivers it in production. Tests pass this to the registry-path
  // functions as the second arg so extractOrgFromEvent resolves without
  // falling back to Cognito. The caller is an architect: updating a record
  // that is not a DRAFT needs admin or architect (CIT-640).
  const eventWithOrg = {
    identity: {
      claims: {
        "custom:organization": "test-org-a",
        "cognito:groups": ["architect"],
      },
    },
  };

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
      AGENT_CONFIG_TABLE: "test-agents",
    };
    _resetRegistryService();
    jest.clearAllMocks();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  // ─── createAgentConfigRegistry ──────────────────────────────

  describe("createAgentConfigRegistry", () => {
    const baseRecord = {
      recordId: "agent-1",
      name: "TestAgent",
      description: '{"name":"TestAgent"}',
      status: "DRAFT",
      customDescriptorContent: "{}",
      createdAt: new Date("2025-01-01"),
      updatedAt: new Date("2025-01-01"),
    };

    test("creates a Registry resource with serialized custom metadata", async () => {
      mockCreateResource.mockResolvedValue(baseRecord);
      mockGetResource.mockResolvedValue(baseRecord);

      await createAgentConfigRegistry(
        {
          agentId: "agent-1",
          config: '{"name":"TestAgent"}',
          state: "active",
          categories: ["cat1"],
          icon: "icon.png",
        },
        eventWithOrg,
      );

      expect(mockSerializeCustomMetadata).toHaveBeenCalledWith({
        citadelKind: "agent",
        categories: ["cat1"],
        icon: "icon.png",
        state: "active",
        appId: undefined,
        orgId: "test-org-a",
        createdBy: "anonymous",
      });
      expect(mockCreateResource).toHaveBeenCalledWith("agent", "agent-1", {
        name: "TestAgent",
        description: '{"name":"TestAgent"}',
        customMetadata: expect.any(String),
      });
    });

    test("updates status when initial state is provided", async () => {
      mockCreateResource.mockResolvedValue(baseRecord);
      mockGetResource.mockResolvedValue(baseRecord);
      mockSubmitForApproval.mockResolvedValue({
        ...baseRecord,
        status: "APPROVED",
      });

      await createAgentConfigRegistry(
        {
          agentId: "agent-1",
          config: '{"name":"TestAgent"}',
          state: "active",
        },
        eventWithOrg,
      );

      expect(mockToRegistryStatus).toHaveBeenCalledWith("active");
      // Activation must go through SubmitRegistryRecordForApproval, never a
      // direct UpdateRegistryRecordStatus(APPROVED) — finding adde5b79.
      expect(mockSubmitForApproval).toHaveBeenCalledWith("agent-1");
      expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
        "agent",
        "agent-1",
        "APPROVED",
      );
    });

    test("returns mapped AgentConfig", async () => {
      mockCreateResource.mockResolvedValue(baseRecord);

      const result = await createAgentConfigRegistry(
        {
          agentId: "agent-1",
          config: '{"name":"TestAgent"}',
        },
        eventWithOrg,
      );

      expect(mockMapToAgentConfig).toHaveBeenCalledWith(baseRecord);
      expect(result.agentId).toBe("agent-1");
    });

    test("handles object config input by stringifying", async () => {
      mockCreateResource.mockResolvedValue(baseRecord);

      await createAgentConfigRegistry(
        {
          agentId: "agent-1",
          config: { name: "TestAgent" },
        },
        eventWithOrg,
      );

      expect(mockCreateResource).toHaveBeenCalledWith(
        "agent",
        "agent-1",
        expect.objectContaining({
          description: '{"name":"TestAgent"}',
        }),
      );
    });

    test("defaults categories to empty array and icon to empty string", async () => {
      mockCreateResource.mockResolvedValue(baseRecord);

      await createAgentConfigRegistry(
        {
          agentId: "agent-1",
          config: '{"name":"TestAgent"}',
        },
        eventWithOrg,
      );

      expect(mockSerializeCustomMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          categories: [],
          icon: "",
          state: "active",
        }),
      );
    });

    test("passes appId when provided", async () => {
      mockCreateResource.mockResolvedValue(baseRecord);

      await createAgentConfigRegistry(
        {
          agentId: "agent-1",
          config: '{"name":"TestAgent"}',
          appId: "app-123",
        },
        eventWithOrg,
      );

      expect(mockSerializeCustomMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          appId: "app-123",
        }),
      );
    });

    // ── D1(a): orgId captured from JWT, not from input ─────────────────
    test("captures orgId from the JWT claim and stores it in customMetadata", async () => {
      mockCreateResource.mockResolvedValue(baseRecord);

      await createAgentConfigRegistry(
        { agentId: "agent-1", config: '{"name":"TestAgent"}' },
        eventWithOrg,
      );

      expect(mockSerializeCustomMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: "test-org-a" }),
      );
    });

    test("throws when caller has no organization claim and no Cognito fallback", async () => {
      // No identity → extractOrgFromEvent returns null → we must refuse to
      // create a tenant-owned record without a tenant.
      await expect(
        createAgentConfigRegistry(
          { agentId: "agent-1", config: '{"name":"TestAgent"}' },
          {},
        ),
      ).rejects.toThrow("Cannot determine caller organization");
      expect(mockCreateResource).not.toHaveBeenCalled();
    });

    // Finding 679abf74: config.name becomes the Bedrock tool name, which the
    // arbiter supervisor uses as a node id in create_workflow_tracking_record
    // (arbiter/supervisor/index.py). "requestId" and "data" are reserved
    // top-level attributes of that record; reject the collision here, at the
    // earliest write boundary, instead of letting it raise an opaque
    // ValueError deep in orchestration.
    test.each(["requestId", "data"])(
      "rejects reserved agent name %p before calling createResource",
      async (reservedName) => {
        await expect(
          createAgentConfigRegistry(
            {
              agentId: "agent-1",
              config: JSON.stringify({ name: reservedName }),
            },
            eventWithOrg,
          ),
        ).rejects.toThrow(/reserved/i);
        expect(mockCreateResource).not.toHaveBeenCalled();
      },
    );
  });

  // ─── createAgentConfigRegistry: registry-assigned recordId binding ───
  //
  // The registry assigns the recordId (parsed from the ARN in
  // RegistryService.createResource); the client-supplied input.agentId is only
  // a hint. Every post-create call must therefore use record.recordId. Using
  // input.agentId lets a caller who supplies another tenant's recordId submit,
  // deprecate or read THAT record instead of the one just created.

  describe("createAgentConfigRegistry — post-create calls use the registry recordId", () => {
    const REGISTRY_RECORD_ID = "regrec012345";
    const createdRecord = {
      recordId: REGISTRY_RECORD_ID,
      name: "TestAgent",
      description: '{"name":"TestAgent"}',
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        orgId: "test-org-a",
        manifest: {},
      }),
      createdAt: new Date("2025-01-01"),
      updatedAt: new Date("2025-01-01"),
    };

    test("activation submits the registry recordId, not the client-supplied agentId", async () => {
      mockCreateResource.mockResolvedValue(createdRecord);
      mockGetResource.mockResolvedValue({
        ...createdRecord,
        status: "PENDING_APPROVAL",
      });

      const result = await createAgentConfigRegistry(
        {
          agentId: "client-chosen-id",
          config: '{"name":"TestAgent"}',
          state: "active",
        },
        eventWithOrg,
      );

      expect(mockSubmitForApproval).toHaveBeenCalledWith(REGISTRY_RECORD_ID);
      expect(mockSubmitForApproval).not.toHaveBeenCalledWith(
        "client-chosen-id",
      );
      expect(mockGetResource).toHaveBeenCalledWith("agent", REGISTRY_RECORD_ID);
      expect(mockGetResource).not.toHaveBeenCalledWith(
        "agent",
        "client-chosen-id",
      );
      expect(result.agentId).toBe(REGISTRY_RECORD_ID);
    });

    test("deprecate intent passes the registry recordId and the created record status as currentStatus", async () => {
      mockCreateResource.mockResolvedValue(createdRecord);
      mockGetResource.mockResolvedValue({
        ...createdRecord,
        status: "DEPRECATED",
      });

      await createAgentConfigRegistry(
        {
          agentId: "client-chosen-id",
          config: '{"name":"TestAgent"}',
          state: "maintenance",
        },
        eventWithOrg,
      );

      expect(mockUpdateResourceStatus).toHaveBeenCalledWith(
        "agent",
        REGISTRY_RECORD_ID,
        "DEPRECATED",
        undefined,
        "DRAFT",
      );
      expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
        "agent",
        "client-chosen-id",
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    test("a client agentId that collides with another tenant's recordId never reaches submit, status update or read", async () => {
      const victimRecordId = "victimrec012";
      mockCreateResource.mockResolvedValue(createdRecord);
      mockGetResource.mockResolvedValue({
        ...createdRecord,
        status: "PENDING_APPROVAL",
      });

      await createAgentConfigRegistry(
        {
          agentId: victimRecordId,
          config: '{"name":"TestAgent"}',
          state: "active",
        },
        eventWithOrg,
      );

      expect(mockSubmitForApproval).toHaveBeenCalledTimes(1);
      expect(mockSubmitForApproval).toHaveBeenCalledWith(REGISTRY_RECORD_ID);
      for (const call of mockGetResource.mock.calls) {
        expect(call[1]).not.toBe(victimRecordId);
      }
      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    });
  });

  // ─── updateAgentConfigRegistry ──────────────────────────────

  describe("updateAgentConfigRegistry", () => {
    const existingRecord = {
      recordId: "agent-1",
      name: "ExistingAgent",
      description: '{"name":"ExistingAgent"}',
      status: "APPROVED",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        categories: ["old-cat"],
        icon: "old-icon.png",
        state: "active",
        orgId: "test-org-a",
      }),
      createdAt: new Date("2025-01-01"),
      updatedAt: new Date("2025-01-01"),
    };

    const updatedRecord = {
      ...existingRecord,
      updatedAt: new Date("2025-01-02"),
    };

    // Legacy / unowned row: a valid agent record whose descriptor carries no
    // orgId.
    const orgLessRecord = {
      ...existingRecord,
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        categories: ["old-cat"],
        icon: "old-icon.png",
        state: "active",
      }),
    };

    test("throws when agent not found in Registry", async () => {
      mockGetResource.mockResolvedValue(null);

      await expect(
        updateAgentConfigRegistry({ agentId: "missing" }, eventWithOrg),
      ).rejects.toThrow("Agent config not found: missing");
    });

    test("updates resource with merged metadata", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(updatedRecord);

      await updateAgentConfigRegistry(
        {
          agentId: "agent-1",
          categories: ["new-cat"],
        },
        eventWithOrg,
      );

      expect(mockUpdateResource).toHaveBeenCalledWith(
        "agent",
        "agent-1",
        expect.objectContaining({
          customMetadata: expect.any(String),
        }),
      );
    });

    test("updates Registry status when state changes", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(updatedRecord);

      await updateAgentConfigRegistry(
        {
          agentId: "agent-1",
          state: "maintenance",
        },
        eventWithOrg,
      );

      expect(mockToRegistryStatus).toHaveBeenCalledWith("maintenance");
      // Decision 3d5843e9 (finding 462c17ad): deprecate intent
      // (state:"maintenance") issues DEPRECATED, routed through the
      // validated-transition gate — existing.status ("APPROVED") is passed
      // as currentStatus.
      expect(mockUpdateResourceStatus).toHaveBeenCalledWith(
        "agent",
        "agent-1",
        "DEPRECATED",
        undefined,
        "APPROVED",
      );
    });

    test("does not update status when state is unchanged", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(updatedRecord);

      await updateAgentConfigRegistry(
        {
          agentId: "agent-1",
          categories: ["new-cat"],
        },
        eventWithOrg,
      );

      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    });

    test("Deactivate ('inactive') on a registry-backed record is rejected with a structured error, no SDK call (decision 3d5843e9, finding 462c17ad)", async () => {
      const draftExistingRecord = { ...existingRecord, status: "DRAFT" };
      mockGetResource.mockResolvedValue(draftExistingRecord);

      await expect(
        updateAgentConfigRegistry(
          {
            agentId: "agent-1",
            state: "inactive",
          },
          eventWithOrg,
        ),
      ).rejects.toThrow(
        "ValidationError: Deactivation is not supported for registry records; use Deprecate (irreversible)",
      );

      // The registry rejects DRAFT as an UpdateRegistryRecordStatus target
      // (finding 462c17ad) — the resolver must fail BEFORE any SDK call,
      // not attempt the write and let it fail downstream.
      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("deprecate intent (state: 'maintenance') on an APPROVED record maps to DEPRECATED via the validated gate", async () => {
      mockGetResource.mockResolvedValue(existingRecord); // status: APPROVED
      mockUpdateResourceStatus.mockResolvedValue({
        recordId: "agent-1",
        status: "DEPRECATED",
      });
      mockUpdateResource.mockResolvedValue({
        ...updatedRecord,
        status: "DEPRECATED",
      });

      await updateAgentConfigRegistry(
        {
          agentId: "agent-1",
          state: "maintenance",
        },
        eventWithOrg,
      );

      expect(mockUpdateResourceStatus).toHaveBeenCalledWith(
        "agent",
        "agent-1",
        "DEPRECATED",
        undefined,
        "APPROVED",
      );
    });

    test("preserves existing config when no new config provided", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(updatedRecord);

      await updateAgentConfigRegistry(
        {
          agentId: "agent-1",
          state: "maintenance",
        },
        eventWithOrg,
      );

      expect(mockUpdateResource).toHaveBeenCalledWith(
        "agent",
        "agent-1",
        expect.objectContaining({
          description: '{"name":"ExistingAgent"}',
        }),
      );
    });

    test("returns mapped AgentConfig", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(updatedRecord);

      const result = await updateAgentConfigRegistry(
        {
          agentId: "agent-1",
          state: "maintenance",
        },
        eventWithOrg,
      );

      // After the state-change refetch, mapToAgentConfig is called with the
      // record returned by the second getResource call (here existingRecord).
      expect(mockMapToAgentConfig).toHaveBeenCalledWith(existingRecord);
      expect(result.agentId).toBe("agent-1");
    });

    // ── Phase-2a (superseded by finding 1fcfd11e): a caller from a DIFFERENT
    // org than the existing record's orgId is now REJECTED before any
    // mutation, rather than silently allowed through while the record's
    // original orgId was merely preserved. The preservation behaviour itself
    // (never deriving orgId from input) is still covered below for a
    // same-org caller.
    test("rejects a caller whose org differs from the EXISTING record orgId (finding 1fcfd11e)", async () => {
      const recordWithOrg = {
        ...existingRecord,
        customDescriptorContent: JSON.stringify({
          citadelKind: "agent",
          categories: ["c"],
          icon: "",
          state: "active",
          orgId: "original-owner-org",
        }),
      };
      mockGetResource.mockResolvedValue(recordWithOrg);
      mockUpdateResource.mockResolvedValue(updatedRecord);

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["new-cat"] },
          {
            identity: {
              claims: { "custom:organization": "different-caller-org" },
            },
          },
        ),
      ).rejects.toThrow();
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("preserves existingMeta.orgId on update for a SAME-org caller (never replaces it with caller org)", async () => {
      const recordWithOrg = {
        ...existingRecord,
        customDescriptorContent: JSON.stringify({
          citadelKind: "agent",
          categories: ["c"],
          icon: "",
          state: "active",
          orgId: "original-owner-org",
        }),
      };
      mockGetResource.mockResolvedValue(recordWithOrg);
      mockUpdateResource.mockResolvedValue(updatedRecord);

      await updateAgentConfigRegistry(
        { agentId: "agent-1", categories: ["new-cat"] },
        {
          identity: {
            claims: {
              "custom:organization": "original-owner-org",
              "cognito:groups": ["architect"],
            },
          },
        },
      );

      expect(mockSerializeCustomMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: "original-owner-org" }),
      );
    });

    // INVERTED: this test used to assert that a record with NO orgId was
    // updated and silently stamped with the caller's org (fail-open: any
    // org-bearing non-admin could take over an unowned row). A row without an
    // orgId must now be denied for a non-admin, exactly like assertRowOrg.
    test("denies a non-admin update of a record with no orgId and never stamps the caller's org", async () => {
      mockGetResource.mockResolvedValue(orgLessRecord);

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["new-cat"] },
          eventWithOrg,
        ),
      ).rejects.toThrow();

      expect(mockUpdateResource).not.toHaveBeenCalled();
      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
      expect(mockSerializeCustomMetadata).not.toHaveBeenCalled();
    });

    test("platform admin may update a record with no orgId, and the admin's org is NOT stamped onto it", async () => {
      mockGetResource.mockResolvedValue(orgLessRecord);
      mockUpdateResource.mockResolvedValue(orgLessRecord);

      await updateAgentConfigRegistry(
        { agentId: "agent-1", categories: ["new-cat"] },
        {
          identity: {
            claims: {
              "custom:organization": "admin-home-org",
              "cognito:groups": ["admin"],
            },
          },
        },
      );

      expect(mockUpdateResource).toHaveBeenCalled();
      const serialized = mockSerializeCustomMetadata.mock.calls[0][0] as {
        orgId?: string;
      };
      expect(serialized.orgId).toBeUndefined();
    });

    test("rejects an update that targets a non-agent (app) record by id, with no write", async () => {
      mockGetResource.mockResolvedValue({
        ...existingRecord,
        customDescriptorContent: JSON.stringify({
          citadelKind: "app",
          orgId: "test-org-a",
          appId: "app-1",
          manifest: { agentBindings: [] },
        }),
      });

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", categories: ["x"] },
          eventWithOrg,
        ),
      ).rejects.toThrow("Agent config not found: agent-1");

      expect(mockUpdateResource).not.toHaveBeenCalled();
      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
      expect(mockSubmitForApproval).not.toHaveBeenCalled();
    });

    test("when input.state changes, re-fetches the record after updateResourceStatus and returns the post-transition state", async () => {
      const draftRecord = {
        recordId: "agent-1",
        name: "ExistingAgent",
        description: '{"name":"ExistingAgent"}',
        status: "DRAFT",
        customDescriptorContent: JSON.stringify({
          citadelKind: "agent",
          orgId: "test-org-a",
          state: "inactive",
          manifest: {},
        }),
      };
      const pendingRecord = {
        recordId: "agent-1",
        name: "ExistingAgent",
        description: '{"name":"ExistingAgent"}',
        status: "PENDING_APPROVAL",
        customDescriptorContent: JSON.stringify({
          citadelKind: "agent",
          orgId: "test-org-a",
          state: "active",
          manifest: {},
        }),
      };

      // 1st getResource call → DRAFT (existing), 2nd call (refetch) → PENDING_APPROVAL
      mockGetResource
        .mockResolvedValueOnce(draftRecord)
        .mockResolvedValueOnce(pendingRecord);
      // updateResource returns the stale DRAFT record — simulating the bug
      mockUpdateResource.mockResolvedValue(draftRecord);
      mockUpdateResourceStatus.mockResolvedValue(undefined);
      mockSubmitForApproval.mockResolvedValue(pendingRecord);

      // Stub mapToAgentConfig to map status → state using the same logic as
      // the real implementation for the statuses this test exercises.
      // mockImplementationOnce (not mockImplementation): jest.clearAllMocks()
      // in this file's beforeEach clears call history but NOT a permanent
      // mockImplementation override, so a bare .mockImplementation() here
      // would silently leak into every later test in the file (it did —
      // this override drops `orgId`, which the tenancy gate added for
      // finding 1fcfd11e now depends on).
      mockMapToAgentConfig.mockImplementationOnce(
        (record: RegistryRecordFixture) => ({
          agentId: record.recordId,
          config: record.description || "",
          state:
            record.status === "PENDING_APPROVAL" || record.status === "APPROVED"
              ? "active"
              : record.status === "DRAFT"
                ? "maintenance"
                : "inactive",
          categories: [],
        }),
      );

      const result = await updateAgentConfigRegistry(
        {
          agentId: "agent-1",
          state: "active",
        },
        eventWithOrg,
      );

      // Activation must go through SubmitRegistryRecordForApproval, never a
      // direct UpdateRegistryRecordStatus(APPROVED) — finding adde5b79.
      expect(mockSubmitForApproval).toHaveBeenCalledWith("agent-1");
      expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
        "agent",
        "agent-1",
        "APPROVED",
      );
      expect(mockGetResource).toHaveBeenCalledTimes(2);
      expect(mockMapToAgentConfig).toHaveBeenLastCalledWith(pendingRecord);
      expect(result.state).toBe("active");
    });

    test("when input.state is unchanged, does not call updateResourceStatus and does not refetch", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(updatedRecord);

      const result = await updateAgentConfigRegistry(
        {
          agentId: "agent-1",
          // existingRecord.customDescriptorContent state is 'active'
          state: "active",
        },
        eventWithOrg,
      );

      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
      // Only the initial pre-mutation fetch; no refetch.
      expect(mockGetResource).toHaveBeenCalledTimes(1);
      // Returns the record from updateResource, not a refetched one.
      expect(mockMapToAgentConfig).toHaveBeenCalledWith(updatedRecord);
      expect(result.agentId).toBe("agent-1");
    });

    // ─── decision b9910580: settled-status visibility on content edits ───

    test("content edit on an APPROVED agent returns the settled DRAFT status (maintenance), logs approval invalidation", async () => {
      // updateResource (registry-service) now internally waits for the
      // transient UPDATING status to clear and re-fetches — from the
      // resolver's point of view this just means the record it gets back
      // already carries the settled DRAFT status, not UPDATING.
      const settledDraftRecord = { ...existingRecord, status: "DRAFT" };
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(settledDraftRecord);
      mockMapToAgentConfig.mockReturnValueOnce({
        agentId: "agent-1",
        state: "maintenance",
      });
      const infoSpy = jest.spyOn(console, "info").mockImplementation();

      const result = await updateAgentConfigRegistry(
        { agentId: "agent-1", description: "edited content" },
        eventWithOrg,
      );

      expect(result.state).toBe("maintenance");
      expect(mockMapToAgentConfig).toHaveBeenCalledWith(settledDraftRecord);
      expect(infoSpy).toHaveBeenCalledWith(
        "approval invalidated by content edit",
        expect.stringContaining("agent-1"),
      );
      infoSpy.mockRestore();
    });

    test("content edit on a DRAFT agent (no status transition) does not log approval invalidation", async () => {
      const draftExisting = { ...existingRecord, status: "DRAFT" };
      mockGetResource.mockResolvedValue(draftExisting);
      mockUpdateResource.mockResolvedValue(draftExisting);
      const infoSpy = jest.spyOn(console, "info").mockImplementation();

      await updateAgentConfigRegistry(
        { agentId: "agent-1", description: "edited content" },
        eventWithOrg,
      );

      expect(infoSpy).not.toHaveBeenCalledWith(
        "approval invalidated by content edit",
        expect.anything(),
      );
      infoSpy.mockRestore();
    });

    // ─── finding adde5b79: submit-not-approve activation ─────────────

    test("DRAFT + active → submits for approval, never issues a direct UpdateRegistryRecordStatus(APPROVED)", async () => {
      const draftRecord = { ...existingRecord, status: "DRAFT" };
      mockGetResource
        .mockResolvedValueOnce(draftRecord)
        .mockResolvedValueOnce({ ...draftRecord, status: "PENDING_APPROVAL" });
      mockUpdateResource.mockResolvedValue(draftRecord);
      mockSubmitForApproval.mockResolvedValue({
        ...draftRecord,
        status: "PENDING_APPROVAL",
      });

      await updateAgentConfigRegistry(
        { agentId: "agent-1", state: "active" },
        eventWithOrg,
      );

      expect(mockSubmitForApproval).toHaveBeenCalledWith("agent-1");
      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    });

    test("REJECTED + active → structured error, no DRAFT call, no submit (decision 3d5843e9, finding 462c17ad)", async () => {
      const rejectedRecord = { ...existingRecord, status: "REJECTED" };
      mockGetResource.mockResolvedValue(rejectedRecord);

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", state: "active" },
          eventWithOrg,
        ),
      ).rejects.toThrow(
        "ValidationError: Rejected records cannot be resubmitted; create a new record",
      );

      // The removed #182 resubmit step (REJECTED -> DRAFT) always failed at
      // the registry call (finding 462c17ad) — assert it's gone, not just
      // reordered.
      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
      expect(mockSubmitForApproval).not.toHaveBeenCalled();
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    test("metadata is left untouched when submitForApproval fails (no partial drift)", async () => {
      const draftRecord = { ...existingRecord, status: "DRAFT" };
      mockGetResource.mockResolvedValue(draftRecord);
      mockSubmitForApproval.mockRejectedValue(new Error("submit failed"));

      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", state: "active" },
          eventWithOrg,
        ),
      ).rejects.toThrow("submit failed");

      // The status transition ran and failed BEFORE any metadata write.
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    // Finding 679abf74: same reserved-key guard as createAgentConfigRegistry,
    // applied to the merged config on the update path.
    test.each(["requestId", "data"])(
      "rejects reserved agent name %p before calling updateResource",
      async (reservedName) => {
        mockGetResource.mockResolvedValue(existingRecord);

        await expect(
          updateAgentConfigRegistry(
            {
              agentId: "agent-1",
              config: JSON.stringify({ name: reservedName }),
            },
            eventWithOrg,
          ),
        ).rejects.toThrow(/reserved/i);
        expect(mockUpdateResource).not.toHaveBeenCalled();
      },
    );
  });

  // ─── deleteAgentConfigRegistry ──────────────────────────────

  describe("deleteAgentConfigRegistry", () => {
    // finding 1fcfd11e: delete now fetches the record, reconciles its org
    // against the caller, and additionally requires admin/architect (decision
    // 31ee5b5d) — before any deleteResource call.
    const architectEvent = {
      identity: {
        claims: {
          "custom:organization": "test-org-a",
          "cognito:groups": ["architect"],
        },
      },
    };
    const existingRecord = {
      recordId: "agent-1",
      name: "TestAgent",
      description: '{"name":"TestAgent"}',
      status: "APPROVED",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        categories: [],
        icon: "",
        state: "active",
        orgId: "test-org-a",
      }),
    };

    test("returns success on successful delete", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockDeleteResource.mockResolvedValue(undefined);

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(mockDeleteResource).toHaveBeenCalledWith("agent", "agent-1");
      expect(result.success).toBe(true);
      expect(result.message).toContain("agent-1");
    });

    test("returns failure when delete throws", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockDeleteResource.mockRejectedValue(new Error("Registry error"));

      const result = await deleteAgentConfigRegistry("agent-1", architectEvent);

      expect(result.success).toBe(false);
      expect(result.message).toContain("Failed");
    });

    test("returns failure when caller lacks admin/architect role, and never deletes", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      const nonArchitectEvent = {
        identity: { claims: { "custom:organization": "test-org-a" } },
      };

      const result = await deleteAgentConfigRegistry(
        "agent-1",
        nonArchitectEvent,
      );

      expect(mockDeleteResource).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
    });

    test("returns failure when caller org differs from the existing record org, and never deletes", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      const crossOrgEvent = {
        identity: {
          claims: {
            "custom:organization": "other-org",
            "cognito:groups": ["architect"],
          },
        },
      };

      const result = await deleteAgentConfigRegistry("agent-1", crossOrgEvent);

      expect(mockDeleteResource).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
    });
  });

  // ─── publishAgentManifestRegistry ───────────────────────────

  describe("publishAgentManifestRegistry", () => {
    // finding 1fcfd11e: publish now fetches the record, reconciles its org
    // against the caller, and additionally requires admin/architect (decision
    // 31ee5b5d) — before any updateResource call.
    const architectEvent = {
      identity: {
        claims: {
          "custom:organization": "test-org-a",
          "cognito:groups": ["architect"],
        },
      },
    };
    const existingRecord = {
      recordId: "agent-1",
      name: "TestAgent",
      description: '{"name":"TestAgent"}',
      status: "APPROVED",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        categories: ["cat1"],
        icon: "icon.png",
        state: "active",
        orgId: "test-org-a",
      }),
      createdAt: new Date("2025-01-01"),
      updatedAt: new Date("2025-01-01"),
    };

    const validManifest = {
      name: "Test Agent",
      description: "A test agent",
      version: "1.0.0",
    };

    test("throws on invalid JSON manifest", async () => {
      await expect(
        publishAgentManifestRegistry("agent-1", "not-json", architectEvent),
      ).rejects.toThrow("Invalid manifest JSON");
    });

    test("throws on manifest missing required fields", async () => {
      await expect(
        publishAgentManifestRegistry(
          "agent-1",
          JSON.stringify({ name: "Agent" }),
          architectEvent,
        ),
      ).rejects.toThrow("Manifest validation failed");
    });

    test("throws when agent not found in Registry", async () => {
      mockGetResource.mockResolvedValue(null);

      await expect(
        publishAgentManifestRegistry(
          "agent-1",
          JSON.stringify(validManifest),
          architectEvent,
        ),
      ).rejects.toThrow("Agent config not found");
    });

    test("updates custom metadata with new manifest", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(existingRecord);

      await publishAgentManifestRegistry(
        "agent-1",
        JSON.stringify(validManifest),
        architectEvent,
      );

      expect(mockSerializeCustomMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ manifest: validManifest }),
      );
      expect(mockUpdateResource).toHaveBeenCalledWith(
        "agent",
        "agent-1",
        expect.objectContaining({
          customMetadata: expect.any(String),
          description: existingRecord.description,
        }),
      );
    });

    test("CIT-854: stores the manifest without the server-reserved keys and keeps the rest", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(existingRecord);

      await publishAgentManifestRegistry(
        "agent-1",
        JSON.stringify({
          ...validManifest,
          tools: ["tool1"],
          orgId: "org-evil",
          access: { "developer-1": { role: "owner" } },
          createdBy: "developer-1",
          status: "APPROVED",
          decidedBy: "developer-1",
        }),
        architectEvent,
      );

      const update = mockUpdateResource.mock.calls[0][2] as {
        customMetadata: string;
      };
      const stored = JSON.parse(update.customMetadata);
      expect(stored.manifest).toEqual({ ...validManifest, tools: ["tool1"] });
      // The record's own tenant stamp is untouched.
      expect(stored.orgId).toBe("test-org-a");
    });

    test("returns mapped AgentConfig", async () => {
      mockGetResource.mockResolvedValue(existingRecord);
      mockUpdateResource.mockResolvedValue(existingRecord);

      const result = await publishAgentManifestRegistry(
        "agent-1",
        JSON.stringify(validManifest),
        architectEvent,
      );

      expect(mockMapToAgentConfig).toHaveBeenCalledWith(existingRecord);
      expect(result.agentId).toBe("agent-1");
    });
  });
});
