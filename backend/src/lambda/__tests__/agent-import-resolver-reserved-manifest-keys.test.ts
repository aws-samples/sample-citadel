/**
 * CIT-854 (Continuum 01a281077d42): importAgent stores the caller-submitted
 * manifest on the record. The server-reserved keys (orgId, access, createdBy,
 * status, decidedBy) must not reach storage: an app handler reads the same
 * record's manifest for its role and tenant checks.
 */

process.env.REGISTRY_ID = "test-registry-id";
process.env.ORGANIZATIONS_TABLE = "orgs-table";
process.env.ENVIRONMENT = "test";

const mockCreateResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockListResources = jest.fn();
const mockListResourcesChecked = jest.fn();
const mockGetResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSerializeCustomMetadata = jest.fn((m: unknown) => JSON.stringify(m));
const mockDeserializeCustomMetadata = jest.fn(
  (json: string | null | undefined, defaults: Record<string, unknown>) => {
    if (!json) return defaults;
    try {
      return { ...defaults, ...JSON.parse(json) };
    } catch {
      return defaults;
    }
  },
);
const mockMapToAgentConfig = jest.fn(
  (record: { recordId: string; name?: string; description?: string }) => ({
    agentId: record.recordId,
    name: record.name ?? "",
    orgId: "org-test",
    config: record.description ?? "",
    state: "inactive",
    categories: [],
  }),
);

jest.mock("../../services/registry-service", () => {
  class _RegistryThrottledError extends Error {
    retryAfterMs: number;
    constructor(message: string, retryAfterMs = 5000) {
      super(message);
      this.name = "RegistryThrottledError";
      this.retryAfterMs = retryAfterMs;
    }
  }
  return {
    RegistryService: jest.fn().mockImplementation(() => ({
      getRegistryId: () => "test-registry",
      createResource: mockCreateResource,
      updateResource: mockUpdateResource,
      listResources: mockListResources,
      listResourcesChecked: mockListResourcesChecked,
      getResource: mockGetResource,
      updateResourceStatus: mockUpdateResourceStatus,
      serializeCustomMetadata: mockSerializeCustomMetadata,
      deserializeCustomMetadata: mockDeserializeCustomMetadata,
      mapToAgentConfig: mockMapToAgentConfig,
    })),
    RegistryThrottledError: _RegistryThrottledError,
  };
});

jest.mock("../tag-policy-check", () => ({
  __esModule: true,
  enforceTagPolicy: jest.fn().mockResolvedValue({ ok: true, violations: [] }),
  TagPolicyViolationError: class extends Error {},
}));
jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: jest.fn().mockResolvedValue("org-test"),
  isAdminFromEvent: jest.fn().mockReturnValue(true),
  hasRoleFromEvent: jest.fn().mockReturnValue(true),
}));
jest.mock("../../utils/events", () => ({
  __esModule: true,
  publishEvent: jest.fn(),
  EventTypes: { AGENT_IMPORT_REGISTERED: "agent.import.registered" },
}));
jest.mock("../../utils/governance-flag", () => ({
  __esModule: true,
  getGovernanceEnforce: jest.fn().mockResolvedValue("shadow"),
  resolveEnforcementModeForOrgName: jest.fn().mockResolvedValue("shadow"),
}));
jest.mock("../registry-agent-authority-lifecycle", () => ({
  __esModule: true,
  grantFabricatorAuthority: jest.fn(),
}));
jest.mock("../../services/agent-discovery", () => ({
  __esModule: true,
  resolveSourceRef: jest.fn(),
  tagScanDiscover: jest.fn(),
  candidateFromManifest: jest.fn(),
  getDiscoveryAdapterForSubstrate: jest.fn(),
  UnsupportedSourceError: class extends Error {},
  InvalidSourceRefError: class extends Error {},
}));
jest.mock("../../adapters/agent-source/registry-factory", () => ({
  __esModule: true,
  buildDefaultAgentSourceRegistry: jest.fn(() => ({ resolve: jest.fn() })),
}));
jest.mock("../../utils/reachability-probe", () => ({
  __esModule: true,
  probeReachability: jest.fn(),
}));
jest.mock("../../utils/credential-manager", () => ({
  __esModule: true,
  storeAgentInvocationSecret: jest.fn(),
  getAgentInvocationSecret: jest.fn(),
}));
jest.mock("../../utils/sanitize-agent-output", () => ({
  __esModule: true,
  sanitizeUntrustedAgentOutput: jest.fn((x: string) => x),
}));
jest.mock("../../utils/trust-path", () => ({
  __esModule: true,
  assumeRoleCredentials: jest.fn(),
  isCrossAccountRoleArn: jest.fn().mockReturnValue(false),
}));
jest.mock("../../adapters/agent-source/invoke-support", () => ({
  __esModule: true,
  vendImportCredentials: jest.fn(),
  toInvokeCredentials: jest.fn(),
}));
jest.mock("../adr-resolver", () => ({
  __esModule: true,
  createADR: jest.fn().mockResolvedValue({ adrId: "adr-1" }),
}));
jest.mock("@aws-sdk/client-sqs", () => ({
  SQSClient: jest.fn().mockImplementation(() => ({ send: jest.fn() })),
  SendMessageCommand: jest.fn(),
}));
jest.mock("@aws-sdk/client-bedrock-agentcore-control", () => ({
  BedrockAgentCoreControlClient: jest
    .fn()
    .mockImplementation(() => ({ send: jest.fn() })),
  CreateGatewayTargetCommand: jest.fn(),
  DeleteGatewayTargetCommand: jest.fn(),
}));
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: jest.fn() })),
  GetParameterCommand: jest.fn(),
}));
jest.mock("../../utils/gateway-target-manager", () => ({
  __esModule: true,
  buildMCPServerTargetPayload: jest.fn(),
  deleteTargetAndProvider: jest.fn(),
}));
jest.mock("../../utils/credential-provider-manager", () => ({
  __esModule: true,
  createOrUpsertApiKeyProvider: jest.fn(),
}));

import { handler, _resetRegistryService } from "../agent-import-resolver";

const TEST_ORG = "org-test";

const event = (input: Record<string, unknown>) => ({
  info: { fieldName: "importAgent" },
  identity: {
    sub: "user-1",
    username: "user-1",
    claims: { sub: "user-1", "custom:organization": TEST_ORG },
  },
  arguments: { input },
});

const baseInput = {
  name: "my-agent",
  invocationProtocol: "HTTP_ENDPOINT",
  invocationTarget: "https://example.com/agent",
  invocationAuthMode: "NONE",
  substrate: "lambda",
  sourceArn: "arn:aws:lambda:us-east-1:123456789012:function:agent",
};

function storedMeta(): Record<string, unknown> {
  const arg = mockCreateResource.mock.calls[0][2] as {
    customMetadata: string;
  };
  return JSON.parse(arg.customMetadata);
}

describe("importAgent: reserved manifest keys (CIT-854)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _resetRegistryService();
    mockListResourcesChecked.mockResolvedValue({
      items: [],
      partial: false,
      droppedCount: 0,
      throttled: false,
    });
    mockCreateResource.mockResolvedValue({
      recordId: "rec-1",
      name: "my-agent",
      description: "{}",
      status: "DRAFT",
      customDescriptorContent: JSON.stringify({
        categories: [],
        orgId: TEST_ORG,
        origin: { ownership: "external" },
      }),
    });
  });

  it("stores the manifest without orgId, access, createdBy, status and decidedBy, and keeps the other keys", async () => {
    await handler(
      event({
        ...baseInput,
        manifest: {
          name: "my-agent",
          version: "1.0.0",
          tools: ["t1"],
          orgId: "org-evil",
          access: { "developer-1": { role: "owner" } },
          createdBy: "developer-1",
          status: "APPROVED",
          decidedBy: "developer-1",
        },
      }),
    );

    expect(mockCreateResource).toHaveBeenCalledTimes(1);
    const meta = storedMeta();
    expect(meta.manifest).toEqual({
      name: "my-agent",
      version: "1.0.0",
      tools: ["t1"],
    });
    // The record's own tenant stamp is the caller's organisation.
    expect(meta.orgId).toBe(TEST_ORG);
  });
});
