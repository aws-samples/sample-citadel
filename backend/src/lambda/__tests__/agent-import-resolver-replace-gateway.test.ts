/**
 * Tests for agent-import-resolver importAgent onConflict="replace" vs a live
 * gateway publication (CIT-583).
 *
 * A REPLACE rewrites the record's customMetadata from scratch (fresh pending
 * governance attestation), which used to drop `gatewayPublication` while the
 * mcpServer target stayed live on the shared AgentCore Gateway: unmanageable
 * (unpublish saw "nothing published") and serving a now-unattested record.
 * REPLACE must tear the old target down (and its credential provider when auth
 * was offloaded) BEFORE rewriting the record, and carry the publication
 * forward as status "unpublished" so the audit fields survive.
 */
// ── Mock RegistryService ────────────────────────────────────────────────
const mockCreateResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockListResources = jest.fn();
const mockListResourcesChecked = jest.fn();
const mockGetResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSerializeCustomMetadata = jest.fn((meta: unknown) =>
  JSON.stringify(meta),
);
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
    orgId: "test-org-a",
    config: record.description ?? "",
    state: "inactive",
    categories: [],
  }),
);

// CIT-218: no IAM or STS call from a suite that is not about the invoke role.
jest.mock("../../utils/import-invoke-role", () =>
  jest
    .requireActual("./fixtures/import-invoke-role-mock")
    .importInvokeRoleMockFactory(),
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

// ── Mock auth-event ─────────────────────────────────────────────────────
const mockExtractOrgFromEvent = jest.fn();
const mockIsAdminFromEvent = jest.fn(() => false);
const mockHasRoleFromEvent = jest.fn(() => false);
jest.mock("../../utils/auth-event", () => ({
  // CIT-775: the conflict match builds a viewer from the event.
  deriveRoles: () => [] as string[],
  extractOrgFromEvent: (...args: unknown[]) => mockExtractOrgFromEvent(...args),
  isAdminFromEvent: (...args: unknown[]) => mockIsAdminFromEvent(...args),
  hasRoleFromEvent: (...args: unknown[]) => mockHasRoleFromEvent(...args),
}));

// ── Mock agent-discovery (functions only; KEEP the real typed errors so the
//    resolver's `instanceof` checks and our thrown fixtures share one class) ─
const mockResolveSourceRef = jest.fn();
const mockTagScanDiscover = jest.fn();
const mockCandidateFromManifest = jest.fn();
jest.mock("../../services/agent-discovery", () => {
  const actual = jest.requireActual("../../services/agent-discovery");
  return {
    __esModule: true,
    ...actual,
    resolveSourceRef: (...args: unknown[]) => mockResolveSourceRef(...args),
    tagScanDiscover: (...args: unknown[]) => mockTagScanDiscover(...args),
    candidateFromManifest: (...args: unknown[]) =>
      mockCandidateFromManifest(...args),
  };
});

// ── Mock the agent-source registry factory (adapter.describe() hits AWS) ──
const mockDescribe = jest.fn();
const mockResolveAdapter = jest.fn(() => ({ describe: mockDescribe }));
jest.mock("../../adapters/agent-source/registry-factory", () => ({
  __esModule: true,
  buildDefaultAgentSourceRegistry: jest.fn(() => ({
    resolve: mockResolveAdapter,
  })),
}));

// ── Mock the events publish helper (KEEP the real EventTypes constants so the
//    resolver emits the correct detail-type strings, and the EventBridge client
//    is never constructed/contacted) ──────────────────────────────────────
const mockPublishEvent = jest.fn();
jest.mock("../../utils/events", () => {
  const actual = jest.requireActual("../../utils/events");
  return {
    __esModule: true,
    ...actual,
    publishEvent: (...args: unknown[]) => mockPublishEvent(...args),
  };
});

// ── Mock the fabricator-authority lifecycle (writes to DynamoDB; never AWS).
//    Governance attestation grants one authority unit per imported record. ──
const mockGrantFabricatorAuthority = jest.fn();
jest.mock("../registry-agent-authority-lifecycle", () => ({
  __esModule: true,
  grantFabricatorAuthority: (...args: unknown[]) =>
    mockGrantFabricatorAuthority(...args),
}));

// ── Mock the governance rollout flag reader (reads SSM; never AWS). The
//    import stamps the resolved enforcement mode into the attestation. ──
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

// ── Mock the ADR resolver's createADR (the reusable "ADR write fn"; writes to
//    DynamoDB, never AWS). The import path records a system-generated ADR keyed
//    to the synthetic GLOBAL import project. ─────────────────────────────────
const mockCreateADR = jest.fn();
jest.mock("../adr-resolver", () => ({
  __esModule: true,
  createADR: (...args: unknown[]) => mockCreateADR(...args),
}));

// ── Mock credential-manager: the import path persists a caller-submitted RAW
//    invocation secret to Secrets Manager and stores ONLY the returned ref on
//    the record. Mocked so no AWS call is made and we can assert the raw value
//    is handed to the store exactly once (and never leaks into the record). ──
const mockStoreAgentInvocationSecret = jest.fn();
jest.mock("../../utils/credential-manager", () => ({
  __esModule: true,
  storeAgentInvocationSecret: (...args: unknown[]) =>
    mockStoreAgentInvocationSecret(...args),
}));

// ── Mock external-id: the register hop checks the organisation's id resolves
//    (fail closed) but never reads or stores a tenant-supplied one. ────────
const mockResolveOrgExternalId = jest.fn();
// The discovery hops (CIT-478) present the organisation's id through
// resolveHopExternalId.
const mockResolveHopExternalId = jest.fn();
jest.mock("../../utils/external-id", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/external-id"),
  resolveOrgExternalId: (...args: unknown[]) =>
    mockResolveOrgExternalId(...args),
  resolveHopExternalId: (...args: unknown[]) =>
    mockResolveHopExternalId(...args),
}));

// ── Mock gateway-target-manager (REUSED teardown) ───────────────────────
const mockDeleteTargetAndProvider = jest.fn(async () => undefined);
jest.mock("../../utils/gateway-target-manager", () => ({
  __esModule: true,
  buildMCPServerTargetPayload: jest.fn(),
  deleteTargetAndProvider: (...a: unknown[]) =>
    mockDeleteTargetAndProvider(...a),
}));

import { mockClient } from "aws-sdk-client-mock";
import {
  BedrockAgentCoreControlClient,
  DeleteGatewayTargetCommand,
} from "@aws-sdk/client-bedrock-agentcore-control";
import { importAgent, _resetRegistryService } from "../agent-import-resolver";

const bedrockMock = mockClient(BedrockAgentCoreControlClient);

const ORG = "test-org-a";
const SOURCE_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/pay";
const eventWithOrg = {
  identity: { claims: { "custom:organization": ORG }, sub: "user-1" },
};
const PROVIDER_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:111122223333:credential-provider/integration-rec-existing-api-key";

function publication(overrides: Record<string, unknown> = {}) {
  return {
    status: "published",
    targetType: "mcpServer",
    gatewayId: "gw-test-1",
    gatewayTargetId: "tgt-old",
    publishedAt: "2026-06-30T03:00:00.000Z",
    publishedBy: "arch-1",
    ...overrides,
  };
}

function existingWithPublication(gatewayPublication?: unknown) {
  return {
    recordId: "rec-existing",
    name: "PaymentsAgent",
    description: '{"name":"PaymentsAgent"}',
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      orgId: ORG,
      manifest: {},
      origin: { sourceArn: SOURCE_ARN, ownership: "external" },
      ...(gatewayPublication ? { gatewayPublication } : {}),
    }),
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  };
}

function validInput(): Record<string, unknown> {
  return {
    name: "PaymentsAgent",
    manifest: { name: "PaymentsAgent", description: "d", version: "1.0.0" },
    invocation: {
      protocol: "AGENTCORE_RUNTIME",
      target: SOURCE_ARN,
      auth: { mode: "SIGV4" },
      mode: "sync",
    },
    origin: {
      sourceArn: SOURCE_ARN,
      substrate: "agentcore_runtime",
      discoveredAt: "2026-06-26T00:00:00.000Z",
      ownership: "external",
    },
    categories: ["payments"],
    onConflict: "replace",
  };
}

function seedExisting(record: ReturnType<typeof existingWithPublication>) {
  mockListResourcesChecked.mockResolvedValue({
    items: [record],
    partial: false,
    droppedCount: 0,
    throttled: false,
  });
  mockUpdateResource.mockResolvedValue(record);
}

beforeEach(() => {
  process.env.REGISTRY_ENABLED = "true";
  process.env.REGISTRY_ID = "test-registry";
  process.env.AWS_REGION = "us-east-1";
  process.env.ACCOUNT_ID = "111122223333";
  process.env.AGENTCORE_GATEWAY_ID = "gw-test-1";
  delete process.env.GATEWAY_ID_PARAM;
  _resetRegistryService();
  jest.clearAllMocks();
  bedrockMock.reset();
  bedrockMock.on(DeleteGatewayTargetCommand).resolves({});
  mockResolveOrgExternalId.mockResolvedValue("ORG-MINTED-ID");
  mockResolveHopExternalId.mockResolvedValue("ORG-MINTED-ID");
  mockExtractOrgFromEvent.mockResolvedValue(ORG);
  mockIsAdminFromEvent.mockReturnValue(true);
  mockHasRoleFromEvent.mockReturnValue(false);
  mockGrantFabricatorAuthority.mockResolvedValue(undefined);
  mockGetGovernanceEnforce.mockResolvedValue("permissive");
  mockCreateADR.mockResolvedValue({ adrId: "adr-import-1" });
});

describe("importAgent replace — live gateway publication (CIT-583)", () => {
  it("deletes the live gateway target and carries the publication over as unpublished", async () => {
    seedExisting(existingWithPublication(publication()));

    await importAgent(validInput(), eventWithOrg);

    expect(bedrockMock.commandCalls(DeleteGatewayTargetCommand)).toHaveLength(
      1,
    );
    expect(
      bedrockMock.commandCalls(DeleteGatewayTargetCommand)[0].args[0].input,
    ).toEqual({ gatewayIdentifier: "gw-test-1", targetId: "tgt-old" });
    expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    const written = JSON.parse(
      mockUpdateResource.mock.calls[0][2].customMetadata,
    );
    expect(written.gatewayPublication).toEqual(
      publication({ status: "unpublished" }),
    );
  });

  it("tears down target THEN credential provider when auth was offloaded", async () => {
    seedExisting(
      existingWithPublication(
        publication({ credentialProviderArn: PROVIDER_ARN }),
      ),
    );

    await importAgent(validInput(), eventWithOrg);

    expect(mockDeleteTargetAndProvider).toHaveBeenCalledWith({
      targetId: "tgt-old",
      integrationId: "rec-existing",
      credentialProviderType: "API_KEY",
    });
    expect(bedrockMock.commandCalls(DeleteGatewayTargetCommand)).toHaveLength(
      0,
    );
  });

  it("tears the target down before it rewrites the record", async () => {
    seedExisting(existingWithPublication(publication()));
    const order: string[] = [];
    bedrockMock.on(DeleteGatewayTargetCommand).callsFake(async () => {
      order.push("delete");
      return {};
    });
    mockUpdateResource.mockImplementation(async () => {
      order.push("update");
      return existingWithPublication();
    });

    await importAgent(validInput(), eventWithOrg);

    expect(order).toEqual(["delete", "update"]);
  });

  it("aborts the replace and leaves the record untouched when the target delete fails", async () => {
    seedExisting(existingWithPublication(publication()));
    bedrockMock.on(DeleteGatewayTargetCommand).rejects(new Error("throttled"));

    await expect(importAgent(validInput(), eventWithOrg)).rejects.toThrow(
      /throttled/,
    );

    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it.each([
    ["no publication", undefined],
    [
      "an already-unpublished publication",
      publication({ status: "unpublished" }),
    ],
  ])("makes no gateway call for %s", async (_label, pub) => {
    seedExisting(existingWithPublication(pub));

    await importAgent(validInput(), eventWithOrg);

    expect(bedrockMock.commandCalls(DeleteGatewayTargetCommand)).toHaveLength(
      0,
    );
    expect(mockDeleteTargetAndProvider).not.toHaveBeenCalled();
    const written = JSON.parse(
      mockUpdateResource.mock.calls[0][2].customMetadata,
    );
    if (pub) {
      expect(written.gatewayPublication).toEqual(pub);
    } else {
      expect(written.gatewayPublication).toBeUndefined();
    }
  });

  it("does not touch a publication on the copy path", async () => {
    const rec = existingWithPublication(publication());
    mockListResourcesChecked.mockResolvedValue({
      items: [rec],
      partial: false,
      droppedCount: 0,
      throttled: false,
    });
    mockCreateResource.mockResolvedValue(existingWithPublication());

    await importAgent({ ...validInput(), onConflict: "copy" }, eventWithOrg);

    expect(bedrockMock.commandCalls(DeleteGatewayTargetCommand)).toHaveLength(
      0,
    );
    expect(mockDeleteTargetAndProvider).not.toHaveBeenCalled();
  });
});
