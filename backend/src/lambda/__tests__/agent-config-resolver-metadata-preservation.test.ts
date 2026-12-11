import {
  updateAgentConfigRegistry,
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

/**
 * CIT-607 (Continuum 2026-12-04; related CIT-583): updateAgentConfig merges into
 * the stored registry metadata instead of rebuilding it from a fixed field
 * list, so the import/governance/gateway blocks survive an ordinary update.
 */
describe("updateAgentConfigRegistry metadata preservation (CIT-607)", () => {
  const originalEnv = process.env;
  const eventWithOrg = {
    // CIT-767: the caller created the stored DRAFT (serverOwned.createdBy).
    identity: {
      sub: "user-1",
      claims: { "custom:organization": "test-org-a" },
    },
  };

  const serverOwned = {
    invocation: {
      protocol: "HTTP_ENDPOINT",
      target: "https://agent.example.com/invoke",
      auth: { mode: "SIGV4" },
      roleArn: "arn:aws:iam::222222222222:role/citadel-access",
      platformTargetApproval: { approvedBy: "admin-1", target: "t" },
    },
    origin: { ownership: "external", source: "manual" },
    governanceAttestation: {
      status: "pending",
      enforcementMode: "shadow",
      authorityRequested: true,
      requestedAt: "2026-12-01T00:00:00.000Z",
    },
    gatewayPublication: { targetId: "tgt-1", status: "PUBLISHED" },
    citadelKind: "agent",
    createdBy: "user-1",
  };

  const importedRecord = {
    recordId: "agent-1",
    name: "Imported",
    description: '{"name":"Imported"}',
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      ...serverOwned,
      categories: ["old"],
      icon: "old.png",
      state: "active",
      orgId: "test-org-a",
    }),
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-01"),
  };

  function writtenMetadata(): Record<string, unknown> {
    const arg = mockUpdateResource.mock.calls[0][2] as {
      customMetadata: string;
    };
    return JSON.parse(arg.customMetadata);
  }

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
      AGENT_CONFIG_TABLE: "test-agents",
    };
    _resetRegistryService();
    jest.clearAllMocks();
    mockGetResource.mockResolvedValue(importedRecord);
    mockUpdateResource.mockResolvedValue(importedRecord);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it.each(Object.keys(serverOwned))(
    "keeps %s unchanged across an ordinary update",
    async (key) => {
      await updateAgentConfigRegistry(
        { agentId: "agent-1", icon: "new.png", categories: ["new"] },
        eventWithOrg,
      );
      const meta = writtenMetadata();
      expect(meta[key]).toEqual((serverOwned as Record<string, unknown>)[key]);
      expect(meta.icon).toBe("new.png");
      expect(meta.categories).toEqual(["new"]);
      expect(meta.orgId).toBe("test-org-a");
    },
  );

  it.each([...Object.keys(serverOwned), "platformTargetApproval"])(
    "refuses a client-supplied %s",
    async (key) => {
      await expect(
        updateAgentConfigRegistry(
          { agentId: "agent-1", [key]: { ownership: "internal" } } as never,
          eventWithOrg,
        ),
      ).rejects.toThrow(/ValidationError: .*is set by the platform/);
      expect(mockUpdateResource).not.toHaveBeenCalled();
    },
  );
});
