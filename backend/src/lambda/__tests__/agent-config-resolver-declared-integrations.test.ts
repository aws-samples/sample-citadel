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
/**
 * Saving an agent keeps the integrations it declares (CIT-847).
 *
 * A fabricated agent keeps its executable config in the descriptor
 * (`customDescriptorContent.config`, plus a top-level `requiredPermissions`
 * mirror) and a display description at the record level. registry-sync copies
 * the descriptor config into the agents-table row, and the capability brokers
 * read `config.requiredPermissions.integrations` from that row. The update
 * therefore has to write the declared integrations into the descriptor, after
 * checking each added id against the record's own organisation.
 */
const ID_A = "5dc3b769-4838-46e2-92e1-207bfadd10c4";
const ID_B = "0b9f1c2e-7f34-4d57-9d0e-2f6f1d3a8b11";
const REFUSAL =
  "ValidationError: integration binding references an invalid or inaccessible integration";

const event = {
  identity: {
    sub: "user-1",
    claims: { "custom:organization": "test-org-a" },
  },
};

function descriptor(overrides: Record<string, unknown> = {}) {
  return {
    categories: ["worker"],
    icon: "",
    state: "inactive",
    orgId: "test-org-a",
    createdBy: "user-1",
    citadelKind: "agent",
    manifest: {
      name: "settlement_reconciliation_agent",
      version: 1,
      tools: [],
    },
    config: {
      name: "settlement_reconciliation_agent",
      version: 1,
      requiredPermissions: { dataStores: [], integrations: [], models: ["m"] },
    },
    requiredPermissions: { dataStores: [], integrations: [], models: ["m"] },
    ...overrides,
  };
}

function record(overrides: Record<string, unknown> = {}) {
  return {
    recordId: "agent-1",
    name: "settlement_reconciliation_agent",
    description: "Reconciles settlement statements.",
    status: "DRAFT",
    customDescriptorContent: JSON.stringify(descriptor(overrides)),
    createdAt: new Date("2026-09-26"),
    updatedAt: new Date("2026-12-12"),
  };
}

function integrationRow(id: string, orgId: string) {
  return { integrationId: id, orgId, integrationType: "AWS_LAMBDA" };
}

function save(config: Record<string, unknown>, ev: unknown = event) {
  return updateAgentConfigRegistry(
    { agentId: "agent-1", config: JSON.stringify(config) },
    ev,
  );
}

interface Permissions {
  integrations: string[];
  models?: string[];
  dataStores?: string[];
}

interface WrittenDescriptor {
  config: { name: string; requiredPermissions: Permissions };
  requiredPermissions: Permissions;
}

function written(): WrittenDescriptor {
  const arg = mockUpdateResource.mock.calls[0][2] as { customMetadata: string };
  return JSON.parse(arg.customMetadata);
}

describe("updateAgentConfigRegistry keeps declared integrations (CIT-847)", () => {
  const originalEnv = process.env;

  function useRecord(rec = record()) {
    mockGetResource.mockResolvedValue(rec);
    mockUpdateResource.mockResolvedValue(rec);
  }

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
      .on(QueryCommand, { ExpressionAttributeValues: { ":id": ID_A } })
      .resolves({ Items: [integrationRow(ID_A, "test-org-a")] });
    useRecord();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("writes the ticked integration into the descriptor config that the projection copies", async () => {
    await save({
      requiredPermissions: { integrations: [ID_A] },
      version: "0.1",
    });

    expect(written().config.requiredPermissions.integrations).toEqual([ID_A]);
  });

  it("writes it into the top-level requiredPermissions mirror too", async () => {
    await save({ requiredPermissions: { integrations: [ID_A] } });

    expect(written().requiredPermissions.integrations).toEqual([ID_A]);
  });

  it("keeps the descriptor's other config keys and permission lists", async () => {
    await save({
      requiredPermissions: { integrations: [ID_A] },
      version: "0.1",
    });

    const meta = written();
    expect(meta.config.name).toBe("settlement_reconciliation_agent");
    expect(meta.config.requiredPermissions.models).toEqual(["m"]);
    expect(meta.requiredPermissions.models).toEqual(["m"]);
  });

  it("does not take dataStores or models from the client", async () => {
    await save({
      requiredPermissions: {
        integrations: [ID_A],
        dataStores: ["ds-evil"],
        models: ["m-evil"],
      },
    });

    const meta = written();
    expect(meta.config.requiredPermissions.dataStores).toEqual([]);
    expect(meta.config.requiredPermissions.models).toEqual(["m"]);
    expect(meta.requiredPermissions.dataStores).toEqual([]);
  });

  it("keeps a descriptor config that is stored as a JSON string a string", async () => {
    useRecord(
      record({
        config: JSON.stringify({
          name: "settlement_reconciliation_agent",
          requiredPermissions: { integrations: [], models: ["m"] },
        }),
      }),
    );

    await save({ requiredPermissions: { integrations: [ID_A] } });

    const cfg = written().config as unknown as string;
    expect(typeof cfg).toBe("string");
    expect(JSON.parse(cfg).requiredPermissions.integrations).toEqual([ID_A]);
    expect(JSON.parse(cfg).requiredPermissions.models).toEqual(["m"]);
  });

  it("clears the declaration when the list is empty, without a table read", async () => {
    useRecord(
      record({
        config: {
          name: "a",
          requiredPermissions: { integrations: [ID_A], models: ["m"] },
        },
        requiredPermissions: { integrations: [ID_A], models: ["m"] },
      }),
    );

    await save({ requiredPermissions: { integrations: [] } });

    expect(written().config.requiredPermissions.integrations).toEqual([]);
    expect(written().requiredPermissions.integrations).toEqual([]);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  it("keeps an id the agent already declares without looking it up again", async () => {
    ddbMock.reset();
    useRecord(
      record({
        config: {
          name: "a",
          requiredPermissions: { integrations: [ID_A], models: ["m"] },
        },
      }),
    );

    await save({ requiredPermissions: { integrations: [ID_A] } });

    expect(written().config.requiredPermissions.integrations).toEqual([ID_A]);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  it("accepts an integration shared with every organisation", async () => {
    ddbMock
      .on(QueryCommand, { ExpressionAttributeValues: { ":id": ID_B } })
      .resolves({ Items: [integrationRow(ID_B, "All Organizations")] });

    await save({ requiredPermissions: { integrations: [ID_B] } });

    expect(written().config.requiredPermissions.integrations).toEqual([ID_B]);
  });

  it("refuses an integration of another organisation and writes nothing", async () => {
    ddbMock
      .on(QueryCommand, { ExpressionAttributeValues: { ":id": ID_B } })
      .resolves({ Items: [integrationRow(ID_B, "test-org-b")] });

    await expect(
      save({ requiredPermissions: { integrations: [ID_B] } }),
    ).rejects.toThrow(REFUSAL);
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("refuses an unknown id with the same message as a foreign one", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await expect(
      save({ requiredPermissions: { integrations: [ID_B] } }),
    ).rejects.toThrow(REFUSAL);
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("refuses a row that carries no organisation", async () => {
    ddbMock
      .on(QueryCommand, { ExpressionAttributeValues: { ":id": ID_B } })
      .resolves({ Items: [{ integrationId: ID_B }] });

    await expect(
      save({ requiredPermissions: { integrations: [ID_B] } }),
    ).rejects.toThrow(REFUSAL);
  });

  it("refuses when the integrations table is not configured", async () => {
    delete process.env.INTEGRATIONS_TABLE;

    await expect(
      save({ requiredPermissions: { integrations: [ID_A] } }),
    ).rejects.toThrow(REFUSAL);
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("refuses when the lookup itself fails", async () => {
    ddbMock.on(QueryCommand).rejects(new Error("AccessDenied"));

    await expect(
      save({ requiredPermissions: { integrations: [ID_A] } }),
    ).rejects.toThrow(REFUSAL);
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("refuses an id that is not a string", async () => {
    await expect(
      save({ requiredPermissions: { integrations: [{ $ne: "" }] } }),
    ).rejects.toThrow(REFUSAL);
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("refuses more than 25 integrations", async () => {
    const many = Array.from({ length: 26 }, (_, i) => `id-${i}`);

    await expect(
      save({ requiredPermissions: { integrations: many } }),
    ).rejects.toThrow(/at most 25/);
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("checks against the record's organisation, not a value from the config", async () => {
    ddbMock
      .on(QueryCommand, { ExpressionAttributeValues: { ":id": ID_B } })
      .resolves({ Items: [integrationRow(ID_B, "test-org-b")] });

    await expect(
      save({
        orgId: "test-org-b",
        requiredPermissions: { integrations: [ID_B] },
      }),
    ).rejects.toThrow(REFUSAL);
  });

  it("refuses to declare an integration on a record that has no organisation, even for an admin", async () => {
    useRecord(record({ orgId: undefined }));
    const admin = {
      identity: {
        sub: "admin-1",
        claims: {
          "custom:organization": "test-org-a",
          "cognito:groups": ["admin"],
        },
      },
    };

    await expect(
      save({ requiredPermissions: { integrations: [ID_A] } }, admin),
    ).rejects.toThrow(REFUSAL);
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("leaves the descriptor alone when the config declares no integrations", async () => {
    useRecord(
      record({
        config: {
          name: "a",
          requiredPermissions: { integrations: [ID_A], models: ["m"] },
        },
      }),
    );

    await save({ version: "0.2" });

    expect(written().config.requiredPermissions.integrations).toEqual([ID_A]);
  });

  it("does not apply declarations from the stored description on a state-only update", async () => {
    useRecord({
      ...record(),
      description: JSON.stringify({
        requiredPermissions: { integrations: [ID_B] },
      }),
    });

    await updateAgentConfigRegistry(
      { agentId: "agent-1", categories: ["worker", "ops"] },
      event,
    );

    expect(written().config.requiredPermissions.integrations).toEqual([]);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });
});
