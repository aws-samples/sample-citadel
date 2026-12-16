import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  updateAgentConfigRegistry,
  _resetRegistryService,
} from "../agent-config-resolver";

const ddbMock = mockClient(DynamoDBDocumentClient);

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

// eslint-disable-next-line @typescript-eslint/no-require-imports
const realMapper = (r: unknown) => {
  const actual = jest.requireActual("../../services/registry-service");
  const inst = Object.create(actual.RegistryService.prototype);
  return inst.mapToAgentConfig(r);
};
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
    mapToAgentConfig: (r: never) => realMapper(r),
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

const ID_A = "5dc3b769-4838-46e2-92e1-207bfadd10c4";
const HUMAN = "Reconciles settlement statements against accrual positions.";
const event = {
  identity: {
    sub: "user-1",
    claims: {
      "custom:organization": "test-org-a",
      "cognito:groups": ["architect"],
    },
  },
};

function descriptor() {
  return {
    categories: ["worker"],
    icon: "",
    state: "inactive",
    orgId: "test-org-a",
    createdBy: "user-1",
    citadelKind: "agent",
    manifest: {
      name: "settlement_reconciliation_agent",
      description: HUMAN,
      version: 1,
      tools: [],
    },
    config: {
      name: "settlement_reconciliation_agent",
      description: HUMAN,
      version: "1",
      requiredPermissions: { dataStores: [], integrations: [], models: ["m"] },
    },
    requiredPermissions: { dataStores: [], integrations: [], models: ["m"] },
  };
}
function record(description: string) {
  return {
    recordId: "agent-1",
    name: "settlement_reconciliation_agent",
    description,
    status: "APPROVED",
    customDescriptorContent: JSON.stringify(descriptor()),
    createdAt: new Date("2026-09-26"),
    updatedAt: new Date("2026-12-12"),
  };
}

describe("CIT-851: saving an agent's configuration keeps its record description", () => {
  const originalEnv = process.env;
  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REGISTRY_ENABLED: "true",
      REGISTRY_ID: "test-registry",
      AGENT_CONFIG_TABLE: "test-agents",
      INTEGRATIONS_TABLE: "citadel-integrations-test",
    };
    _resetRegistryService();
    jest.clearAllMocks();
    ddbMock.reset();
    ddbMock
      .on(QueryCommand)
      .resolves({
        Items: [
          {
            integrationId: ID_A,
            orgId: "test-org-a",
            integrationType: "AWS_LAMBDA",
          },
        ],
      });
  });
  afterAll(() => {
    process.env = originalEnv;
  });

  const ONLY_INTEGRATIONS = {
    requiredPermissions: { integrations: [ID_A] },
    version: "0.1",
  };
  const mapperConfig = (rec: ReturnType<typeof record>) => {
    const cfg = JSON.parse((realMapper(rec) as { config: string }).config);
    return {
      ...cfg,
      requiredPermissions: { ...cfg.requiredPermissions, integrations: [ID_A] },
      version: "0.1",
    };
  };

  async function save(rec: ReturnType<typeof record>, cfg: unknown) {
    mockGetResource.mockResolvedValue(rec);
    mockUpdateResource.mockResolvedValue(rec);
    await updateAgentConfigRegistry(
      { agentId: "agent-1", config: JSON.stringify(cfg) },
      event,
    );
    return mockUpdateResource.mock.calls[0][2] as {
      description: string;
      customMetadata: string;
    };
  }

  it("keeps the plain-text description when the form sends only integrations and a version", async () => {
    expect((await save(record(HUMAN), ONLY_INTEGRATIONS)).description).toBe(
      HUMAN,
    );
  });

  it("keeps the plain-text description when the form sends the config the mapper returned, edited", async () => {
    const rec = record(HUMAN);
    expect((await save(rec, mapperConfig(rec))).description).toBe(HUMAN);
  });

  it("restores the human text from the descriptor when the record already holds the config JSON", async () => {
    const rec = record(
      '{"requiredPermissions":{"integrations":[]},"version":"0.1"}',
    );
    expect((await save(rec, ONLY_INTEGRATIONS)).description).toBe(HUMAN);
  });

  it("still stores the integration in the descriptor config and mirror", async () => {
    const written = await save(record(HUMAN), ONLY_INTEGRATIONS);
    const meta = JSON.parse(written.customMetadata);
    expect(meta.config.requiredPermissions.integrations).toEqual([ID_A]);
    expect(meta.requiredPermissions.integrations).toEqual([ID_A]);
  });

  it("takes a new human description from the form's description field", async () => {
    const written = await save(record(HUMAN), {
      ...ONLY_INTEGRATIONS,
      description: "A new plain description.",
    });
    expect(written.description).toBe("A new plain description.");
  });

  it("ignores a form description that is itself a JSON object", async () => {
    const written = await save(record(HUMAN), {
      ...ONLY_INTEGRATIONS,
      description: '{"x":1}',
    });
    expect(written.description).toBe(HUMAN);
  });

  it("keeps a plain description unchanged on the activation path that also sends a config", async () => {
    const rec = { ...record(HUMAN), status: "DRAFT" };
    mockGetResource.mockResolvedValue(rec);
    mockUpdateResource.mockResolvedValue(rec);
    mockUpdateResourceStatus.mockResolvedValue({ ...rec, status: "APPROVED" });
    await updateAgentConfigRegistry(
      {
        agentId: "agent-1",
        config: JSON.stringify(ONLY_INTEGRATIONS),
        state: "active",
      },
      event,
    );
    const calls = mockUpdateResource.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls)
      expect((c[2] as { description: string }).description).toBe(HUMAN);
  });

  it("falls back to the descriptor's config description when the record has none and the form sends none", async () => {
    const rec = record("");
    expect((await save(rec, ONLY_INTEGRATIONS)).description).toBe(HUMAN);
  });

  it("a legacy record (no descriptor config) still stores the config in its description", async () => {
    const legacyDescriptor = {
      categories: [],
      icon: "",
      state: "inactive",
      orgId: "test-org-a",
      createdBy: "user-1",
      citadelKind: "agent",
    };
    const legacyConfig = {
      name: "legacy_agent",
      description: "legacy",
      version: "1",
    };
    const rec = {
      ...record(JSON.stringify(legacyConfig)),
      customDescriptorContent: JSON.stringify(legacyDescriptor),
    };
    const written = await save(rec, { ...legacyConfig, version: "2" });
    expect(JSON.parse(written.description)).toEqual({
      ...legacyConfig,
      version: "2",
    });
  });
});
