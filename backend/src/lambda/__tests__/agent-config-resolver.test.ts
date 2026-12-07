/**
 * Tests for agent-config-resolver Lambda
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  DeleteCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

// Mock the RegistryService so registry-backed paths (activateProjectAgents)
// can be driven without hitting the AgentCore Registry SDK. DynamoDB-only
// tests never construct a RegistryService, so this mock does not affect them.
const mockListResources = jest.fn();
const mockListResourcesChecked = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSubmitForApproval = jest.fn();
const mockGetResource = jest.fn();
const mockUpdateResource = jest.fn();
/** Registry record fixture shape consumed by the mock mapper. */
interface RegistryRecordFixture {
  recordId: string;
  name?: string;
  description?: string;
  status?: string;
  customDescriptorContent?: string;
}

const mockMapToAgentConfig = jest.fn(
  (record: RegistryRecordFixture | undefined) => ({
    agentId: record?.recordId,
    state: "active",
  }),
);
const mockSerializeCustomMetadata = jest.fn((meta: unknown) =>
  JSON.stringify(meta),
);
const mockToRegistryStatus = jest.fn((state: string) =>
  state === "active"
    ? "APPROVED"
    : // Decision a3fb5542: Deactivate is reversible — 'inactive' now maps to
      // DRAFT, not the terminal DEPRECATED.
      "DRAFT",
);
// Faithful to the real registry-service: the activation gate (US-IMP) added to
// activateProjectAgents reads customMetadata via deserializeCustomMetadata.
// These records carry no governanceAttestation, so the gate is a no-op here.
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

jest.mock("../../services/registry-service", () => {
  const MockRegistryService = jest.fn().mockImplementation(() => ({
    listResources: mockListResources,
    listResourcesChecked: mockListResourcesChecked,
    updateResourceStatus: mockUpdateResourceStatus,
    submitForApproval: mockSubmitForApproval,
    deserializeCustomMetadata: mockDeserializeCustomMetadata,
    getResource: mockGetResource,
    updateResource: mockUpdateResource,
    serializeCustomMetadata: mockSerializeCustomMetadata,
    toRegistryStatus: mockToRegistryStatus,
    mapToAgentConfig: mockMapToAgentConfig,
  }));
  // Static method used by classifyActivationError
  MockRegistryService.isThrottlingError = (err: unknown): boolean => {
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
    RegistryService: MockRegistryService,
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

// Lazy IAM trust-path core — only computeTrustPath is mocked so activation
// tests drive clean / findings / throw deterministically without touching IAM.
// The pure helpers (isCrossAccountRoleArn, accountIdFromArn) keep their real
// implementations via requireActual so cross-account detection is exercised
// for real, driven by process.env.ACCOUNT_ID.
const mockComputeTrustPath = jest.fn();
const mockAssumeAnalysisRoleClient = jest.fn();
// The trust guard has its own suite (utils/__tests__/cross-account-trust-guard
// .test.ts); here it passes the assume straight through.
jest.mock("../../utils/cross-account-trust-guard", () => ({
  assumeInspectedAnalysisClient: (_ctx: unknown, role: string, id: unknown) =>
    mockAssumeAnalysisRoleClient(role, id),
}));

jest.mock("../../utils/trust-path", () => ({
  ...jest.requireActual("../../utils/trust-path"),
  computeTrustPath: mockComputeTrustPath,
  assumeAnalysisRoleClient: mockAssumeAnalysisRoleClient,
}));

// Stored external ids are read from Secrets Manager via credential-manager.
const mockGetAgentInvocationSecret = jest.fn();
jest.mock("../../utils/credential-manager", () => ({
  ...jest.requireActual("../../utils/credential-manager"),
  getAgentInvocationSecret: (...a: unknown[]) =>
    mockGetAgentInvocationSecret(...a),
}));

// Governance rollout flag + event emitter used by the activation gate.
const mockGetGovernanceEnforce = jest.fn();
jest.mock("../../utils/governance-flag", () => ({
  getGovernanceEnforce: mockGetGovernanceEnforce,
  getGovernanceEffectiveAt: jest.fn(),
  // The org-aware resolver delegates to the deployment-mode mock here (no org
  // override in these tests; the override itself is covered in
  // utils/__tests__/governance-flag-org-mode.test.ts).
  resolveEnforcementModeForOrgName: (_org: string, env: string) =>
    mockGetGovernanceEnforce(env),
}));
const mockPublishEvent = jest.fn();
jest.mock("../../utils/events", () => ({
  publishEvent: mockPublishEvent,
}));

// activateProjectAgents dispatch now gates on assertProjectOrgAccess (finding
// 1fcfd11e) BEFORE the (deliberately ungated, internally-reused)
// activateProjectAgents core runs. Defaults to allow so these dispatch tests
// exercise the activation logic itself; the dispatch-gate-enumeration test
// file covers rejection behaviour.
const mockAssertProjectOrgAccess = jest.fn().mockResolvedValue(undefined);
jest.mock("../../utils/project-org-access", () => ({
  assertProjectOrgAccess: (...args: unknown[]) =>
    mockAssertProjectOrgAccess(...args),
  ProjectOrgAccessError: class ProjectOrgAccessError extends Error {},
}));

import { handler, _resetRegistryService } from "../agent-config-resolver";

describe("agent-config-resolver", () => {
  beforeEach(() => {
    dynamoMock.reset();
    process.env.AGENT_CONFIG_TABLE = "test-agent-config";
  });

  afterEach(() => {
    delete process.env.AGENT_CONFIG_TABLE;
  });

  const makeEvent = (fieldName: string, args: Record<string, unknown>) => ({
    info: { fieldName },
    arguments: args,
  });

  describe("listAgentConfigs", () => {
    test("returns all configs with stringified config field", async () => {
      dynamoMock.on(ScanCommand).resolves({
        Items: [
          {
            agentId: "a1",
            config: { name: "Agent1" },
            state: "active",
            categories: ["cat1"],
          },
          { agentId: "a2", config: '{"name":"Agent2"}', state: "inactive" },
        ],
      });

      const result = await handler(makeEvent("listAgentConfigs", {}));

      expect(result).toHaveLength(2);
      expect(result[0].agentId).toBe("a1");
      expect(typeof result[0].config).toBe("string");
      expect(JSON.parse(result[0].config)).toEqual({ name: "Agent1" });
      expect(result[1].state).toBe("inactive");
    });

    test("item without config property returns '{}' instead of null", async () => {
      dynamoMock.on(ScanCommand).resolves({
        Items: [
          { agentId: "good", config: '{"ok":true}', state: "active" },
          { agentId: "bad", state: "active" },
        ],
      });

      const result = await handler(makeEvent("listAgentConfigs", {}));

      expect(result).toHaveLength(2);
      expect(result[0].config).toBe('{"ok":true}');
      expect(result[1].config).toBe("{}");
    });

    test("returns empty array when no configs exist", async () => {
      dynamoMock.on(ScanCommand).resolves({ Items: [] });
      const result = await handler(makeEvent("listAgentConfigs", {}));
      expect(result).toEqual([]);
    });
  });

  describe("getAgentConfig", () => {
    test("returns config when found", async () => {
      dynamoMock.on(GetCommand).resolves({
        Item: { agentId: "a1", config: { name: "Agent1" }, state: "active" },
      });

      const result = await handler(
        makeEvent("getAgentConfig", { agentId: "a1" }),
      );
      expect(result).toBeDefined();
      expect(result!.agentId).toBe("a1");
      // Legacy DynamoDB rows are not registry-backed (finding 414f8013):
      // registryStatus must stay absent, never inferred.
      expect(result!.registryStatus).toBeUndefined();
    });

    test("returns null when not found", async () => {
      dynamoMock.on(GetCommand).resolves({});
      const result = await handler(
        makeEvent("getAgentConfig", { agentId: "missing" }),
      );
      expect(result).toBeNull();
    });
  });

  describe("createAgentConfig", () => {
    test("creates config and returns stringified config", async () => {
      dynamoMock.on(PutCommand).resolves({});

      const result = await handler(
        makeEvent("createAgentConfig", {
          input: {
            agentId: "new-agent",
            config: '{"name":"New"}',
            state: "active",
          },
        }),
      );

      expect(result.agentId).toBe("new-agent");
      expect(typeof result.config).toBe("string");
      expect(result.createdAt).toBeDefined();
      // Legacy DynamoDB rows are not registry-backed (finding 414f8013):
      // registryStatus must stay absent, never inferred.
      expect(result.registryStatus).toBeUndefined();
    });

    test("accepts config passed as an object", async () => {
      dynamoMock.on(PutCommand).resolves({});

      const result = await handler(
        makeEvent("createAgentConfig", {
          input: {
            agentId: "new-agent-obj",
            config: { name: "New" },
            state: "active",
          },
        }),
      );

      expect(result.agentId).toBe("new-agent-obj");
      expect(JSON.parse(result.config)).toEqual({ name: "New" });
    });

    test("rejects prose (non-JSON) config", async () => {
      dynamoMock.on(PutCommand).resolves({});

      await expect(
        handler(
          makeEvent("createAgentConfig", {
            input: {
              agentId: "bad-agent",
              config: "this is not json",
              state: "active",
            },
          }),
        ),
      ).rejects.toThrow("config must be valid JSON");
    });

    // Finding 679abf74: config.name becomes the Bedrock tool name, which the
    // arbiter supervisor uses as a node id in create_workflow_tracking_record
    // (arbiter/supervisor/index.py). "requestId" and "data" are reserved
    // top-level attributes of that record; a node id equal to either one
    // raises an opaque ValueError deep in orchestration. Reject it here, at
    // the earliest write boundary, instead.
    test.each(["requestId", "data"])(
      "rejects reserved agent name %p",
      async (reservedName) => {
        dynamoMock.on(PutCommand).resolves({});

        await expect(
          handler(
            makeEvent("createAgentConfig", {
              input: {
                agentId: "reserved-name-agent",
                config: JSON.stringify({ name: reservedName }),
                state: "active",
              },
            }),
          ),
        ).rejects.toThrow(/reserved/i);
      },
    );

    test("allows a name that is merely a superstring of a reserved key", async () => {
      dynamoMock.on(PutCommand).resolves({});

      const result = await handler(
        makeEvent("createAgentConfig", {
          input: {
            agentId: "metadata-agent",
            config: JSON.stringify({ name: "metadata" }),
            state: "active",
          },
        }),
      );

      expect(JSON.parse(result.config)).toEqual({ name: "metadata" });
    });
  });

  describe("updateAgentConfig", () => {
    test("throws when config not found", async () => {
      dynamoMock.on(GetCommand).resolves({});

      await expect(
        handler(
          makeEvent("updateAgentConfig", { input: { agentId: "missing" } }),
        ),
      ).rejects.toThrow("Agent config not found");
    });

    test("updates existing config", async () => {
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: "a1",
          config: '{"old":true}',
          state: "active",
          createdAt: "2025-01-01",
        },
      });
      dynamoMock.on(PutCommand).resolves({});

      const result = await handler(
        makeEvent("updateAgentConfig", {
          input: { agentId: "a1", config: '{"new":true}' },
        }),
      );

      expect(result.agentId).toBe("a1");
      expect(JSON.parse(result.config)).toEqual({ new: true });
    });

    // Finding 679abf74: same reserved-key guard as createAgentConfig, applied
    // on the update path (whichever config the merge logic ends up with).
    test.each(["requestId", "data"])(
      "rejects reserved agent name %p on update",
      async (reservedName) => {
        dynamoMock.on(GetCommand).resolves({
          Item: {
            agentId: "a1",
            config: '{"old":true}',
            state: "active",
            createdAt: "2025-01-01",
          },
        });
        dynamoMock.on(PutCommand).resolves({});

        await expect(
          handler(
            makeEvent("updateAgentConfig", {
              input: {
                agentId: "a1",
                config: JSON.stringify({ name: reservedName }),
              },
            }),
          ),
        ).rejects.toThrow(/reserved/i);
      },
    );

    test("accepts config passed as an object", async () => {
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: "a1",
          config: '{"old":true}',
          state: "active",
          createdAt: "2025-01-01",
        },
      });
      dynamoMock.on(PutCommand).resolves({});

      const result = await handler(
        makeEvent("updateAgentConfig", {
          input: { agentId: "a1", config: { new: true } },
        }),
      );

      expect(result.agentId).toBe("a1");
      expect(JSON.parse(result.config)).toEqual({ new: true });
    });

    test("rejects prose (non-JSON) config", async () => {
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: "a1",
          config: '{"old":true}',
          state: "active",
          createdAt: "2025-01-01",
        },
      });
      dynamoMock.on(PutCommand).resolves({});

      await expect(
        handler(
          makeEvent("updateAgentConfig", {
            input: { agentId: "a1", config: "this is not json" },
          }),
        ),
      ).rejects.toThrow("config must be valid JSON");
    });
  });

  describe("deleteAgentConfig", () => {
    test("returns success on delete", async () => {
      // The legacy path is gated like the Registry path (organisation, role,
      // kind); agent-config-resolver-delete-hardening.test.ts covers refusals.
      dynamoMock.on(GetCommand).resolves({
        Item: { agentId: "a1", orgId: "org-a", config: { name: "A1" } },
      });
      dynamoMock.on(DeleteCommand).resolves({});

      const result = await handler({
        ...makeEvent("deleteAgentConfig", { agentId: "a1" }),
        identity: {
          sub: "u1",
          claims: {
            "custom:organization": "org-a",
            "cognito:groups": ["architect"],
          },
        },
      });
      expect(result.success).toBe(true);
    });
  });

  describe("activateProjectAgents", () => {
    beforeEach(() => {
      process.env.REGISTRY_ID = "reg-123";
      _resetRegistryService();
      mockListResourcesChecked.mockReset();
      mockUpdateResourceStatus.mockReset();
      mockSubmitForApproval.mockReset();
      mockGetResource.mockReset();
      // Default: GSI query returns empty
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
    });

    afterEach(() => {
      delete process.env.REGISTRY_ID;
    });

    const agentRecord = (
      recordId: string,
      name: string,
      sourceProjectId: string | undefined,
      status: string,
    ) => ({
      recordId,
      name,
      status,
      customDescriptorContent: JSON.stringify({
        sourceProjectId,
        manifest: {},
      }),
    });

    /** Build a GSI cache row for a given registry record. */
    const gsiRow = (
      recordId: string,
      name: string,
      sourceProjectId: string | undefined,
    ) => ({
      agentId: `cache-${recordId}`,
      registryRecordId: recordId,
      sourceProjectId,
      orgId: "org-a",
      name,
    });

    test("filters by sourceProjectId, activates non-active, skips already-active", async () => {
      // GSI returns only proj-1 rows (proj-2 is NOT in the GSI result for proj-1 query)
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          gsiRow("r1", "Agent One", "proj-1"),
          gsiRow("r2", "Agent Two", "proj-1"),
        ],
      });
      mockGetResource
        .mockResolvedValueOnce(
          agentRecord("r1", "Agent One", "proj-1", "DRAFT"),
        )
        .mockResolvedValueOnce(
          agentRecord("r2", "Agent Two", "proj-1", "APPROVED"),
        );
      mockSubmitForApproval.mockResolvedValue({});

      const result = await handler(
        makeEvent("activateProjectAgents", { projectId: "proj-1" }),
      );

      // MUST NOT call listResourcesChecked
      expect(mockListResourcesChecked).not.toHaveBeenCalled();
      // Activation must go through SubmitRegistryRecordForApproval, never a
      // direct UpdateRegistryRecordStatus(APPROVED) — finding adde5b79.
      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
      expect(mockSubmitForApproval).toHaveBeenCalledTimes(1);
      expect(mockSubmitForApproval).toHaveBeenCalledWith("r1");
      expect(result.activated).toEqual(["Agent One"]);
      expect(result.alreadyActive).toEqual(["Agent Two"]);
      expect(result.failed).toEqual([]);
    });

    test("continues and records failed when one agent errors", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          gsiRow("r1", "Agent One", "proj-1"),
          gsiRow("r2", "Agent Two", "proj-1"),
        ],
      });
      mockGetResource
        .mockResolvedValueOnce(
          agentRecord("r1", "Agent One", "proj-1", "DRAFT"),
        )
        .mockResolvedValueOnce(
          agentRecord("r2", "Agent Two", "proj-1", "DRAFT"),
        );
      mockSubmitForApproval
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValueOnce({});

      const result = await handler(
        makeEvent("activateProjectAgents", { projectId: "proj-1" }),
      );

      expect(result.activated).toEqual(["Agent Two"]);
      expect(result.failed).toEqual(["Agent One"]);
      expect(result.alreadyActive).toEqual([]);
    });

    test("throws ValidationError when no agents match the project", async () => {
      // GSI returns empty for proj-1
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      await expect(
        handler(makeEvent("activateProjectAgents", { projectId: "proj-1" })),
      ).rejects.toThrow("ValidationError: No agents found for project proj-1");

      expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    });

    test("throws ValidationError when GSI has no rows (replaces old throttled-partial test)", async () => {
      // The GSI path doesn't throw RegistryThrottledError; it simply
      // returns whatever the GSI has. This test verifies the zero-records error.
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      await expect(
        handler(makeEvent("activateProjectAgents", { projectId: "proj-1" })),
      ).rejects.toThrow("ValidationError: No agents found for project proj-1");

      expect(mockSubmitForApproval).not.toHaveBeenCalled();
    });

    test("classifies throttled per-agent errors as 'throttled'", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [gsiRow("r1", "Agent One", "proj-1")],
      });
      mockGetResource.mockResolvedValueOnce(
        agentRecord("r1", "Agent One", "proj-1", "DRAFT"),
      );
      const throttleErr = Object.assign(new Error("Request rate exceeded"), {
        name: "ThrottlingException",
        $metadata: { httpStatusCode: 429 },
      });
      mockSubmitForApproval.mockRejectedValueOnce(throttleErr);

      const result = await handler(
        makeEvent("activateProjectAgents", { projectId: "proj-1" }),
      );

      expect(result.failed).toEqual(["Agent One"]);
      expect(result.failureDetails).toEqual([
        expect.objectContaining({
          name: "Agent One",
          errorClass: "throttled",
        }),
      ]);
    });

    test("DRAFT record landing in PENDING_APPROVAL goes to submitted, not activated", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [gsiRow("r1", "Agent One", "proj-1")],
      });
      mockGetResource.mockResolvedValueOnce(
        agentRecord("r1", "Agent One", "proj-1", "DRAFT"),
      );
      mockSubmitForApproval.mockResolvedValue({
        recordId: "r1",
        name: "Agent One",
        status: "PENDING_APPROVAL",
      });

      const result = await handler(
        makeEvent("activateProjectAgents", { projectId: "proj-1" }),
      );

      expect(result.submitted).toBeDefined();
      expect(result.submitted).toContain("Agent One");
      expect(result.activated).not.toContain("Agent One");
    });

    test("DRAFT record auto-approved goes to activated, not submitted", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [gsiRow("r1", "Agent One", "proj-1")],
      });
      mockGetResource.mockResolvedValueOnce(
        agentRecord("r1", "Agent One", "proj-1", "DRAFT"),
      );
      mockSubmitForApproval.mockResolvedValue({
        recordId: "r1",
        name: "Agent One",
        status: "APPROVED",
      });

      const result = await handler(
        makeEvent("activateProjectAgents", { projectId: "proj-1" }),
      );

      expect(result.activated).toContain("Agent One");
      expect(result.submitted ?? []).not.toContain("Agent One");
    });

    test("mixed batch: auto-approved and manual-review", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          gsiRow("r1", "Auto Agent", "proj-1"),
          gsiRow("r2", "Manual Agent", "proj-1"),
        ],
      });
      mockGetResource
        .mockResolvedValueOnce(
          agentRecord("r1", "Auto Agent", "proj-1", "DRAFT"),
        )
        .mockResolvedValueOnce(
          agentRecord("r2", "Manual Agent", "proj-1", "DRAFT"),
        );
      mockSubmitForApproval
        .mockResolvedValueOnce({
          recordId: "r1",
          name: "Auto Agent",
          status: "APPROVED",
        })
        .mockResolvedValueOnce({
          recordId: "r2",
          name: "Manual Agent",
          status: "PENDING_APPROVAL",
        });

      const result = await handler(
        makeEvent("activateProjectAgents", { projectId: "proj-1" }),
      );

      expect(result.activated).toContain("Auto Agent");
      expect(result.submitted).toContain("Manual Agent");
      expect(result.activated).not.toContain("Manual Agent");
    });
  });

  test("throws on unknown field", async () => {
    await expect(handler(makeEvent("unknownField", {}))).rejects.toThrow(
      "Unknown field",
    );
  });
});

describe("updateAgentConfigRegistry — lazy IAM trust-path activation (US-IMP)", () => {
  const AGENT_ID = "agent-import-1";
  const ROLE_ARN = "arn:aws:iam::123456789012:role/imported-agent-role";

  beforeEach(() => {
    // Some records here carry a stored, tenant-chosen external id. That is
    // refused by default, so opt into the grace period.
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2999-01-01T00:00:00Z";
    process.env.REGISTRY_ENABLED = "true";
    process.env.REGISTRY_ID = "reg-123";
    process.env.ENVIRONMENT = "dev";
    _resetRegistryService();
    mockListResources.mockReset();
    mockUpdateResourceStatus.mockReset().mockResolvedValue({});
    mockSubmitForApproval.mockReset().mockResolvedValue({});
    mockGetResource.mockReset();
    mockUpdateResource.mockReset().mockImplementation(
      async (
        _type: string,
        id: string,
        input: {
          name?: string;
          description?: string;
          customMetadata?: string;
        },
      ) => ({
        recordId: id,
        name: input.name,
        description: input.description,
        status: "UPDATING",
        customDescriptorContent: input.customMetadata,
      }),
    );
    mockComputeTrustPath.mockReset();
    mockAssumeAnalysisRoleClient.mockReset();
    mockGetGovernanceEnforce.mockReset().mockResolvedValue("strict");
    mockPublishEvent.mockReset().mockResolvedValue(undefined);
    mockMapToAgentConfig.mockClear();
    mockToRegistryStatus.mockClear();
    mockSerializeCustomMetadata.mockClear();
    mockDeserializeCustomMetadata.mockClear();
  });

  afterEach(() => {
    delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
    delete process.env.REGISTRY_ENABLED;
    delete process.env.REGISTRY_ID;
    delete process.env.ENVIRONMENT;
    delete process.env.ACCOUNT_ID;
  });

  // An imported Registry record (governanceAttestation present). orgId is set
  // so updateAgentConfigRegistry never needs extractOrgFromEvent.
  function importedRecord(
    opts: {
      status?: "pending" | "attested";
      roleArn?: string;
      recordStatus?: string;
      analysisRoleArn?: string;
      externalId?: string;
      externalIdRef?: string;
    } = {},
  ) {
    const meta: Record<string, unknown> = {
      citadelKind: "agent",
      orgId: "org-1",
      categories: [],
      icon: "",
      state: "inactive",
      governanceAttestation: {
        status: opts.status ?? "pending",
        enforcementMode: "strict",
        authorityRequested: true,
        requestedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    if (opts.roleArn !== undefined) {
      meta.invocation = {
        protocol: "AGENTCORE_RUNTIME",
        target: opts.roleArn,
        auth: { mode: "SIGV4" },
        mode: "sync",
        roleArn: opts.roleArn,
        ...(opts.analysisRoleArn !== undefined
          ? { analysisRoleArn: opts.analysisRoleArn }
          : {}),
        ...(opts.externalId !== undefined
          ? { externalId: opts.externalId }
          : {}),
        ...(opts.externalIdRef !== undefined
          ? { externalIdRef: opts.externalIdRef }
          : {}),
      };
    }
    return {
      recordId: AGENT_ID,
      name: "Imported Agent",
      status: opts.recordStatus ?? "PENDING_APPROVAL",
      customDescriptorContent: JSON.stringify(meta),
    };
  }

  const approvedRecord = () => ({
    recordId: AGENT_ID,
    name: "Imported Agent",
    status: "APPROVED",
    customDescriptorContent: "{}",
  });

  const activateEvent = () => ({
    info: { fieldName: "updateAgentConfig" },
    arguments: { input: { agentId: AGENT_ID, state: "active" } },
    // The US-IMP fixture records all carry orgId: 'org-1' — the new tenancy
    // gate (finding 1fcfd11e) reconciles the caller's org against that
    // EXISTING record's orgId before any mutation, so this identity must
    // match for these activation-gate tests to reach the code they exercise.
    // An architect: updating a non-DRAFT record needs admin or architect
    // (CIT-640).
    identity: {
      claims: {
        "custom:organization": "org-1",
        "cognito:groups": ["architect"],
      },
    },
  });

  test("imported+pending+roleArn+clean → auto-attests (system:trust-path) and activation proceeds", async () => {
    mockGetResource
      .mockResolvedValueOnce(importedRecord({ roleArn: ROLE_ARN }))
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue({
      hops: [],
      notes: [],
      findings: [],
      clean: true,
      iam: { status: "ok", discrepancies: [] },
    });

    await handler(activateEvent());

    expect(mockComputeTrustPath).toHaveBeenCalledWith(
      ROLE_ARN,
      expect.objectContaining({ attestFromIam: expect.anything() }),
    );
    const persisted = JSON.parse(
      mockUpdateResource.mock.calls[0][2].customMetadata,
    );
    expect(persisted.governanceAttestation.status).toBe("attested");
    expect(persisted.governanceAttestation.attestedBy).toBe(
      "system:trust-path",
    );
    expect(persisted.governanceAttestation.attestedAt).toBeDefined();
    expect(persisted.governanceAttestation.trustPath.clean).toBe(true);
    // strict mode, yet activation proceeds because the gate now sees 'attested'.
    // Activation goes through SubmitRegistryRecordForApproval, never a direct
    // UpdateRegistryRecordStatus(APPROVED) — finding adde5b79.
    expect(mockSubmitForApproval).toHaveBeenCalledWith(AGENT_ID);
    expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
      "agent",
      AGENT_ID,
      "APPROVED",
    );
  });

  test("imported+pending+roleArn+findings → stays pending, findings not persisted, strict gate blocks before any write", async () => {
    mockGetResource.mockResolvedValue(importedRecord({ roleArn: ROLE_ARN }));
    mockComputeTrustPath.mockResolvedValue({
      hops: [],
      notes: [],
      findings: ["over-broad-action: arn:...:role/imported-agent-role"],
      clean: false,
      iam: { status: "ok", discrepancies: [] },
    });

    await expect(handler(activateEvent())).rejects.toThrow(
      "Activation blocked",
    );

    expect(mockComputeTrustPath).toHaveBeenCalledWith(
      ROLE_ARN,
      expect.objectContaining({ attestFromIam: expect.anything() }),
    );
    // Ordering (finding adde5b79): the governance gate and the registry
    // status transition both run BEFORE any metadata write, so a blocked
    // activation leaves no partial metadata drift — updateResource never runs.
    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    expect(mockSubmitForApproval).not.toHaveBeenCalled();
  });

  test("trust-path throws → activation not crashed, no auto-attest (permissive proceeds)", async () => {
    mockGetGovernanceEnforce.mockResolvedValue("permissive");
    mockGetResource
      .mockResolvedValueOnce(importedRecord({ roleArn: ROLE_ARN }))
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockRejectedValue(
      new Error("cross-account role unresolvable"),
    );

    await expect(handler(activateEvent())).resolves.toBeDefined();

    expect(mockComputeTrustPath).toHaveBeenCalledWith(
      ROLE_ARN,
      expect.objectContaining({ attestFromIam: expect.anything() }),
    );
    // best-effort skip — no attestation folded into the persisted metadata.
    // With no content fields and no attestation, the submit-only path skips
    // the UpdateRegistryRecord entirely to avoid demoting the record.
    expect(mockUpdateResource).not.toHaveBeenCalled();
    // permissive gate proceeds (telemetry only), so activation still happens
    // via SubmitRegistryRecordForApproval, never a direct
    // UpdateRegistryRecordStatus(APPROVED) — finding adde5b79.
    expect(mockSubmitForApproval).toHaveBeenCalledWith(AGENT_ID);
    expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
      "agent",
      AGENT_ID,
      "APPROVED",
    );
  });

  test("roleless imported+pending → no trust-path call, gate governs (strict blocks)", async () => {
    mockGetResource.mockResolvedValue(importedRecord({}));

    await expect(handler(activateEvent())).rejects.toThrow(
      "Activation blocked",
    );

    expect(mockComputeTrustPath).not.toHaveBeenCalled();
    expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
  });

  test("non-imported record → no trust-path call, activation unchanged", async () => {
    mockGetResource
      .mockResolvedValueOnce({
        recordId: AGENT_ID,
        name: "Plain",
        status: "DRAFT",
        customDescriptorContent: JSON.stringify({
          citadelKind: "agent",
          orgId: "org-1",
          categories: [],
          state: "inactive",
        }),
      })
      .mockResolvedValueOnce(approvedRecord());

    await handler(activateEvent());

    expect(mockComputeTrustPath).not.toHaveBeenCalled();
    // DRAFT -> active submits for approval, never a direct
    // UpdateRegistryRecordStatus(APPROVED) — finding adde5b79.
    expect(mockSubmitForApproval).toHaveBeenCalledWith(AGENT_ID);
    expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
      "agent",
      AGENT_ID,
      "APPROVED",
    );
  });

  // ─── Phase-2: cross-account roleArn awareness ──────────────────────────────
  // ROLE_ARN lives in account 123456789012. A deployment ACCOUNT_ID that differs
  // makes the invocation.roleArn cross-account: the in-process, same-account
  // computeTrustPath cannot introspect it (GetRole runs in the home account), so
  // the check is skipped and the attestation stays 'pending' for the gate.
  const CROSS_ACCOUNT_DEPLOYMENT = "999999999999";

  test("imported+pending+CROSS-ACCOUNT roleArn → skips computeTrustPath, strict gate blocks before any write (not crashed)", async () => {
    process.env.ACCOUNT_ID = CROSS_ACCOUNT_DEPLOYMENT;
    mockGetResource.mockResolvedValue(importedRecord({ roleArn: ROLE_ARN }));
    // strict is the beforeEach default — the gate must block on the still-pending record.

    await expect(handler(activateEvent())).rejects.toThrow(
      "Activation blocked",
    );

    // The same-account IAM check is never attempted for a cross-account role.
    expect(mockComputeTrustPath).not.toHaveBeenCalled();

    // Ordering (finding adde5b79): the governance gate runs BEFORE any
    // metadata write, so a blocked activation leaves no partial metadata
    // drift — updateResource never runs, and the crossAccount trust-path
    // summary computed in-memory this request is discarded, not persisted.
    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    expect(mockSubmitForApproval).not.toHaveBeenCalled();
  });

  test("REGRESSION: imported+pending+SAME-ACCOUNT roleArn (ACCOUNT_ID set) + clean → computeTrustPath runs and auto-attests", async () => {
    // Deployment account matches the role's account → NOT cross-account, so the
    // Phase-1 same-account path runs byte-identically.
    process.env.ACCOUNT_ID = "123456789012";
    mockGetResource
      .mockResolvedValueOnce(importedRecord({ roleArn: ROLE_ARN }))
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue({
      hops: [],
      notes: [],
      findings: [],
      clean: true,
      iam: { status: "ok", discrepancies: [] },
    });

    await handler(activateEvent());

    expect(mockComputeTrustPath).toHaveBeenCalledWith(
      ROLE_ARN,
      expect.objectContaining({ attestFromIam: expect.anything() }),
    );
    const persisted = JSON.parse(
      mockUpdateResource.mock.calls[0][2].customMetadata,
    );
    expect(persisted.governanceAttestation.status).toBe("attested");
    expect(persisted.governanceAttestation.attestedBy).toBe(
      "system:trust-path",
    );
    expect(
      persisted.governanceAttestation.trustPath.crossAccount,
    ).toBeUndefined();
    // Activation goes through SubmitRegistryRecordForApproval, never a direct
    // UpdateRegistryRecordStatus(APPROVED) — finding adde5b79.
    expect(mockSubmitForApproval).toHaveBeenCalledWith(AGENT_ID);
    expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
      "agent",
      AGENT_ID,
      "APPROVED",
    );
  });

  // ─── Phase-2: CROSS-ACCOUNT FULL introspection via operator analysis role ───
  // When the invoke role is cross-account AND the operator supplied a read-only
  // analysisRoleArn, the resolver assumes that role (externalId-gated), builds a
  // cross-account IAM client, and runs computeTrustPath against it — then behaves
  // like the same-account success path (auto-attest clean / pending+findings).
  const ANALYSIS_ROLE_ARN =
    "arn:aws:iam::123456789012:role/citadel-readonly-analysis";
  const EXTERNAL_ID = "citadel-ext-xyz789";

  test("CROSS-ACCOUNT + analysisRoleArn + clean → assumes analysis role w/ ExternalId, computeTrustPath uses x-acct client, auto-attests (crossAccount summary)", async () => {
    process.env.ACCOUNT_ID = CROSS_ACCOUNT_DEPLOYMENT;
    const fakeIamClient = { __brand: "x-acct-iam-client" };
    mockAssumeAnalysisRoleClient.mockResolvedValue(fakeIamClient);
    mockComputeTrustPath.mockResolvedValue({
      hops: [],
      notes: [],
      findings: [],
      clean: true,
      iam: { status: "ok", discrepancies: [] },
    });
    mockGetResource
      .mockResolvedValueOnce(
        importedRecord({
          roleArn: ROLE_ARN,
          analysisRoleArn: ANALYSIS_ROLE_ARN,
          externalId: EXTERNAL_ID,
        }),
      )
      .mockResolvedValueOnce(approvedRecord());

    await handler(activateEvent());

    expect(mockAssumeAnalysisRoleClient).toHaveBeenCalledWith(
      ANALYSIS_ROLE_ARN,
      EXTERNAL_ID,
    );
    expect(mockComputeTrustPath).toHaveBeenCalledWith(
      ROLE_ARN,
      expect.objectContaining({ iamClient: fakeIamClient }),
    );
    const persisted = JSON.parse(
      mockUpdateResource.mock.calls[0][2].customMetadata,
    );
    expect(persisted.governanceAttestation.status).toBe("attested");
    expect(persisted.governanceAttestation.attestedBy).toBe(
      "system:trust-path",
    );
    expect(persisted.governanceAttestation.attestedAt).toBeDefined();
    expect(persisted.governanceAttestation.trustPath.crossAccount).toBe(true);
    expect(persisted.governanceAttestation.trustPath.clean).toBe(true);
    // Activation goes through SubmitRegistryRecordForApproval, never a direct
    // UpdateRegistryRecordStatus(APPROVED) — finding adde5b79.
    expect(mockSubmitForApproval).toHaveBeenCalledWith(AGENT_ID);
    expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
      "agent",
      AGENT_ID,
      "APPROVED",
    );
  });

  test("CROSS-ACCOUNT + analysisRoleArn + stored external id → reads the secret first and assumes the analysis role with it", async () => {
    process.env.ACCOUNT_ID = CROSS_ACCOUNT_DEPLOYMENT;
    const REF =
      "arn:aws:secretsmanager:us-east-1:111122223333:secret:/citadel/agents/org-1/abc-AbCdEf";
    mockGetAgentInvocationSecret.mockResolvedValue("ext-from-secret");
    mockAssumeAnalysisRoleClient.mockResolvedValue({ __brand: "x-acct" });
    mockComputeTrustPath.mockResolvedValue({
      hops: [],
      notes: [],
      findings: [],
      clean: true,
      iam: { status: "ok", discrepancies: [] },
    });
    mockGetResource
      .mockResolvedValueOnce(
        importedRecord({
          roleArn: ROLE_ARN,
          analysisRoleArn: ANALYSIS_ROLE_ARN,
          // A legacy inline value must lose to the stored secret.
          externalId: "legacy-inline",
          externalIdRef: REF,
        }),
      )
      .mockResolvedValueOnce(approvedRecord());

    await handler(activateEvent());

    expect(mockGetAgentInvocationSecret).toHaveBeenCalledWith(REF, "org-1");
    expect(mockAssumeAnalysisRoleClient).toHaveBeenCalledWith(
      ANALYSIS_ROLE_ARN,
      "ext-from-secret",
    );
  });

  test("an update never persists an external id in the description, even when the client echoes one back", async () => {
    mockGetResource
      .mockResolvedValueOnce(importedRecord())
      .mockResolvedValueOnce(approvedRecord());

    await handler({
      info: { fieldName: "updateAgentConfig" },
      arguments: {
        input: {
          agentId: AGENT_ID,
          config: JSON.stringify({
            name: "Imported Agent",
            invocation: {
              protocol: "LAMBDA_INVOKE",
              target: "t",
              roleArn: ROLE_ARN,
              externalId: "client-echoed-ext",
            },
          }),
        },
      },
      identity: activateEvent().identity,
    });

    expect(mockUpdateResource).toHaveBeenCalled();
    const written = JSON.stringify(mockUpdateResource.mock.calls);
    expect(written).not.toContain("client-echoed-ext");
  });

  test("CROSS-ACCOUNT + analysisRoleArn + findings → stays pending, strict gate blocks before any write", async () => {
    process.env.ACCOUNT_ID = CROSS_ACCOUNT_DEPLOYMENT;
    mockAssumeAnalysisRoleClient.mockResolvedValue({
      __brand: "x-acct-iam-client",
    });
    mockComputeTrustPath.mockResolvedValue({
      hops: [],
      notes: [],
      findings: [
        "over-broad-action: arn:aws:iam::123456789012:role/imported-agent-role",
      ],
      clean: false,
      iam: { status: "ok", discrepancies: [] },
    });
    mockGetResource.mockResolvedValue(
      importedRecord({
        roleArn: ROLE_ARN,
        analysisRoleArn: ANALYSIS_ROLE_ARN,
        externalId: EXTERNAL_ID,
      }),
    );

    await expect(handler(activateEvent())).rejects.toThrow(
      "Activation blocked",
    );

    expect(mockAssumeAnalysisRoleClient).toHaveBeenCalledWith(
      ANALYSIS_ROLE_ARN,
      EXTERNAL_ID,
    );
    expect(mockComputeTrustPath).toHaveBeenCalledWith(
      ROLE_ARN,
      expect.objectContaining({ iamClient: expect.anything() }),
    );
    // Ordering (finding adde5b79): the governance gate runs BEFORE any
    // metadata write, so a blocked activation leaves no partial metadata
    // drift — updateResource never runs.
    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    expect(mockSubmitForApproval).not.toHaveBeenCalled();
  });

  test("CROSS-ACCOUNT + analysisRoleArn but assume THROWS → finding recorded, pending, NOT crashed (permissive proceeds), no computeTrustPath, creds not logged", async () => {
    process.env.ACCOUNT_ID = CROSS_ACCOUNT_DEPLOYMENT;
    mockGetGovernanceEnforce.mockResolvedValue("permissive");
    mockAssumeAnalysisRoleClient.mockRejectedValue(
      new Error("AccessDenied: not authorized to sts:AssumeRole"),
    );
    mockGetResource
      .mockResolvedValueOnce(
        importedRecord({
          roleArn: ROLE_ARN,
          analysisRoleArn: ANALYSIS_ROLE_ARN,
          externalId: EXTERNAL_ID,
        }),
      )
      .mockResolvedValueOnce(approvedRecord());
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(handler(activateEvent())).resolves.toBeDefined();

      expect(mockAssumeAnalysisRoleClient).toHaveBeenCalledWith(
        ANALYSIS_ROLE_ARN,
        EXTERNAL_ID,
      );
      // Assume failed → introspection never attempted.
      expect(mockComputeTrustPath).not.toHaveBeenCalled();
      const persisted = JSON.parse(
        mockUpdateResource.mock.calls[0][2].customMetadata,
      );
      expect(persisted.governanceAttestation.status).toBe("pending");
      expect(persisted.governanceAttestation.trustPath.crossAccount).toBe(true);
      expect(persisted.governanceAttestation.trustPath.clean).toBe(false);
      expect(persisted.governanceAttestation.trustPath.findings).toEqual([
        "cross-account analysis-role assume failed; manual attestation required",
      ]);
      // permissive gate proceeds (telemetry only), so activation still
      // happens via SubmitRegistryRecordForApproval, never a direct
      // UpdateRegistryRecordStatus(APPROVED) — finding adde5b79.
      expect(mockSubmitForApproval).toHaveBeenCalledWith(AGENT_ID);
      expect(mockUpdateResourceStatus).not.toHaveBeenCalledWith(
        "agent",
        AGENT_ID,
        "APPROVED",
      );
      // The externalId (and any creds, which never reach this scope) must never
      // appear in a log line.
      const logged = errorSpy.mock.calls
        .map((args) =>
          args
            .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
            .join(" "),
        )
        .join("\n");
      expect(logged).not.toContain(EXTERNAL_ID);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
