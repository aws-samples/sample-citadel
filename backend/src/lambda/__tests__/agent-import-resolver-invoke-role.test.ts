/**
 * CIT-218: the per-import invoke role in the import resolver.
 *
 * An administrator-approved platform-account import gets its own
 * `citadel-imp-<recordId>` role when the record is written (create, copy and
 * replace), and a test or probe of such a target runs under a short-lived role
 * of its own. A record that is not an approved platform target (a cross-account
 * invoke role) never touches IAM. The role calls are mocked here: the role
 * module itself is covered by utils/__tests__/import-invoke-role.test.ts.
 */
// ── Mock RegistryService ────────────────────────────────────────────────
const mockCreateResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockDeleteResource = jest.fn();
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
      deleteResource: mockDeleteResource,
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
const mockInvoke = jest.fn();
const mockResolveAdapter = jest.fn(() => ({
  describe: mockDescribe,
  invoke: mockInvoke,
}));
const mockBuildRegistry = jest.fn((_deps?: unknown) => ({
  resolve: mockResolveAdapter,
}));
jest.mock("../../adapters/agent-source/registry-factory", () => ({
  __esModule: true,
  buildDefaultAgentSourceRegistry: (deps?: unknown) => mockBuildRegistry(deps),
}));
jest.mock("../../utils/sanitize-agent-output", () => ({
  __esModule: true,
  sanitizeUntrustedAgentOutput: (text: string) => ({
    sanitized: text,
    modified: false,
    matches: [],
  }),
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

import {
  mintImportInvokeRole,
  syncImportInvokeRole,
  withEphemeralImportInvokeCredentials,
} from "../../utils/import-invoke-role";
import { FAKE_ROLE_CREDENTIALS } from "./fixtures/import-invoke-role-mock";
import {
  importAgent,
  testImportedAgent,
  probeAgentCandidate,
  _resetRegistryService,
} from "../agent-import-resolver";

const mockMint = jest.mocked(mintImportInvokeRole);
const mockSync = jest.mocked(syncImportInvokeRole);
const mockEphemeral = jest.mocked(withEphemeralImportInvokeCredentials);

const ORG = "test-org-a";
const ACCOUNT = "111122223333";
const FOREIGN = "999988887777";
const RUNTIME = `arn:aws:bedrock-agentcore:us-east-1:${ACCOUNT}:runtime/pay`;
const FOREIGN_RUNTIME = `arn:aws:bedrock-agentcore:us-east-1:${FOREIGN}:runtime/pay`;
const CROSS_ROLE = `arn:aws:iam::${FOREIGN}:role/CitadelInvoke`;
const adminEvent = {
  identity: { claims: { "custom:organization": ORG }, sub: "admin-1" },
};
const architectEvent = {
  identity: { claims: { "custom:organization": ORG }, sub: "arch-1" },
};

function asAdmin() {
  mockIsAdminFromEvent.mockReturnValue(true);
  mockHasRoleFromEvent.mockReturnValue(false);
}
function asArchitect() {
  mockIsAdminFromEvent.mockReturnValue(false);
  mockHasRoleFromEvent.mockImplementation(
    (_e: unknown, role: string) => role === "architect",
  );
}

function platformInput(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name: "PaymentsAgent",
    manifest: { name: "PaymentsAgent", description: "d", version: "1.0.0" },
    invocation: {
      protocol: "AGENTCORE_RUNTIME",
      target: RUNTIME,
      auth: { mode: "SIGV4" },
      mode: "sync",
    },
    origin: {
      sourceArn: RUNTIME,
      substrate: "agentcore_runtime",
      discoveredAt: "2026-06-26T00:00:00.000Z",
      ownership: "external",
    },
    categories: [],
    ...overrides,
  };
}

function crossAccountInput(): Record<string, unknown> {
  return platformInput({
    invocationRoleArn: CROSS_ROLE,
    invocation: {
      protocol: "AGENTCORE_RUNTIME",
      target: FOREIGN_RUNTIME,
      auth: { mode: "SIGV4" },
      mode: "sync",
    },
    origin: {
      sourceArn: FOREIGN_RUNTIME,
      substrate: "agentcore_runtime",
      discoveredAt: "2026-06-26T00:00:00.000Z",
      ownership: "external",
      account: FOREIGN,
    },
  });
}

function record(id: string, invocation?: Record<string, unknown>) {
  return {
    recordId: id,
    name: "PaymentsAgent",
    description: '{"name":"PaymentsAgent"}',
    status: "DRAFT",
    customDescriptorContent: JSON.stringify({
      orgId: ORG,
      manifest: {},
      origin: { sourceArn: RUNTIME, ownership: "external" },
      ...(invocation ? { invocation } : {}),
    }),
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  };
}

function seedListing(items: ReturnType<typeof record>[]) {
  mockListResourcesChecked.mockResolvedValue({
    items,
    partial: false,
    droppedCount: 0,
    throttled: false,
  });
}

beforeEach(() => {
  process.env.REGISTRY_ENABLED = "true";
  process.env.REGISTRY_ID = "test-registry";
  process.env.AWS_REGION = "us-east-1";
  process.env.ACCOUNT_ID = ACCOUNT;
  delete process.env.IMPORT_INVOKE_TRUSTED_ROLE_ARNS;
  _resetRegistryService();
  jest.clearAllMocks();
  mockResolveOrgExternalId.mockResolvedValue("ORG-MINTED-ID");
  mockResolveHopExternalId.mockResolvedValue("ORG-MINTED-ID");
  mockExtractOrgFromEvent.mockResolvedValue(ORG);
  asAdmin();
  mockGrantFabricatorAuthority.mockResolvedValue(undefined);
  mockGetGovernanceEnforce.mockResolvedValue("permissive");
  mockCreateADR.mockResolvedValue({ adrId: "adr-import-1" });
  mockDeleteResource.mockResolvedValue(undefined);
  seedListing([]);
  mockCreateResource.mockImplementation(async () => record("rec-new"));
  mockUpdateResource.mockResolvedValue(record("rec-existing"));
  mockInvoke.mockResolvedValue({ output: "pong" });
  mockDescribe.mockResolvedValue({
    name: "c",
    description: "d",
    version: "1",
    skills: [],
    categories: [],
    inputSchema: {},
    outputSchema: {},
    invocation: {
      protocol: "AGENTCORE_RUNTIME",
      target: RUNTIME,
      auth: { mode: "NONE" },
      mode: "sync",
    },
    origin: { substrate: "x", discoveredAt: "x", ownership: "external" },
  });
});

afterAll(() => {
  delete process.env.ACCOUNT_ID;
});

describe("importAgent: a new record (CIT-218)", () => {
  it("mints the role of an approved platform target under the new record id, after the record is written and before the authority grant", async () => {
    await importAgent(platformInput(), adminEvent);

    expect(mockMint).toHaveBeenCalledTimes(1);
    const [, roleInput, ctx] = mockMint.mock.calls[0];
    expect(roleInput.roleId).toBe("rec-new");
    expect(roleInput.orgId).toBe(ORG);
    expect(roleInput.invocation.target).toBe(RUNTIME);
    expect(roleInput.invocation.platformTargetApproval).toMatchObject({
      target: RUNTIME,
      approvedBy: "admin-1",
    });
    expect(ctx.accountId).toBe(ACCOUNT);
    expect(mockCreateResource.mock.invocationCallOrder[0]).toBeLessThan(
      mockMint.mock.invocationCallOrder[0],
    );
    expect(mockMint.mock.invocationCallOrder[0]).toBeLessThan(
      mockGrantFabricatorAuthority.mock.invocationCallOrder[0],
    );
  });

  it("passes the message handler role as a trusted principal when the stack names it", async () => {
    process.env.IMPORT_INVOKE_TRUSTED_ROLE_ARNS = `arn:aws:iam::${ACCOUNT}:role/handler`;
    await importAgent(platformInput(), adminEvent);
    expect(mockMint.mock.calls[0][2].trustedPrincipals).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/handler`,
    ]);
  });

  it("mints nothing for a cross-account invoke role: that record is invoked by assuming the customer's role", async () => {
    asArchitect();
    await importAgent(crossAccountInput(), architectEvent);
    expect(mockCreateResource).toHaveBeenCalledTimes(1);
    expect(mockMint).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
  });

  it("mints nothing for a protocol with no AWS invoke role", async () => {
    asArchitect();
    await importAgent(
      platformInput({
        invocation: {
          protocol: "HTTP_ENDPOINT",
          target: "https://agent.example.com/invoke",
          auth: { mode: "NONE" },
          mode: "sync",
        },
      }),
      architectEvent,
    );
    expect(mockCreateResource).toHaveBeenCalledTimes(1);
    expect(mockMint).not.toHaveBeenCalled();
  });

  it("removes the new record and fails the import when the role cannot be made, so no import exists that cannot be invoked", async () => {
    mockMint.mockRejectedValueOnce(new Error("iam refused"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(importAgent(platformInput(), adminEvent)).rejects.toThrow(
      /invoke role of the imported agent; the import was not saved/,
    );

    expect(mockDeleteResource).toHaveBeenCalledWith("agent", "rec-new");
    expect(mockGrantFabricatorAuthority).not.toHaveBeenCalled();
    expect(mockPublishEvent).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("still fails the import when removing the record also fails, and says nothing of the role's error to the caller", async () => {
    mockMint.mockRejectedValueOnce(new Error("secret-detail-from-iam"));
    mockDeleteResource.mockRejectedValueOnce(new Error("registry down"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const failure = await importAgent(platformInput(), adminEvent).catch(
      (e: Error) => e,
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).not.toContain("secret-detail-from-iam");
    errorSpy.mockRestore();
  });

  it("copy: the role is minted under the copy's record id", async () => {
    seedListing([record("rec-existing")]);
    mockCreateResource.mockResolvedValue(record("rec-copy"));

    await importAgent(platformInput({ onConflict: "copy" }), adminEvent);

    expect(mockMint).toHaveBeenCalledTimes(1);
    expect(mockMint.mock.calls[0][1].roleId).toBe("rec-copy");
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("link: an existing record is returned and no role is touched", async () => {
    seedListing([record("rec-existing")]);

    await importAgent(platformInput({ onConflict: "link" }), adminEvent);

    expect(mockMint).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
    expect(mockCreateResource).not.toHaveBeenCalled();
  });
});

describe("importAgent: replace (CIT-218)", () => {
  const priorInvocation = {
    protocol: "AGENTCORE_RUNTIME",
    target: RUNTIME,
    auth: { mode: "SIGV4" },
    mode: "sync",
    platformTargetApproval: {
      target: RUNTIME,
      approvedBy: "admin-0",
      approvedAt: "2026-01-01T00:00:00.000Z",
    },
  };

  it("brings the role to the new target before the record is rewritten", async () => {
    seedListing([record("rec-existing", priorInvocation)]);

    await importAgent(platformInput({ onConflict: "replace" }), adminEvent);

    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(mockSync.mock.calls[0][1].roleId).toBe("rec-existing");
    expect(
      mockSync.mock.calls[0][1].invocation.platformTargetApproval,
    ).toMatchObject({ approvedBy: "admin-1" });
    expect(mockSync.mock.invocationCallOrder[0]).toBeLessThan(
      mockUpdateResource.mock.invocationCallOrder[0],
    );
  });

  it("removes the role when the replacement is a cross-account record that replaces an approved one", async () => {
    asArchitect();
    seedListing([
      {
        ...record("rec-existing", priorInvocation),
        // an architect may match only a record that is not another user's draft
        status: "APPROVED",
        customDescriptorContent: JSON.stringify({
          orgId: ORG,
          manifest: {},
          origin: { sourceArn: FOREIGN_RUNTIME, ownership: "external" },
          invocation: priorInvocation,
        }),
      },
    ]);

    await importAgent(
      { ...crossAccountInput(), onConflict: "replace" },
      architectEvent,
    );

    expect(mockSync).toHaveBeenCalledTimes(1);
    // the replacement carries no approval, so sync removes the role
    expect(
      mockSync.mock.calls[0][1].invocation.platformTargetApproval,
    ).toBeUndefined();
  });

  it("makes no role call when neither the old nor the new record is a platform target", async () => {
    asArchitect();
    seedListing([record("rec-existing")]);
    await importAgent(
      { ...crossAccountInput(), onConflict: "replace" },
      architectEvent,
    );
    expect(mockSync).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
  });

  it("a refused role change leaves the record unwritten", async () => {
    seedListing([record("rec-existing", priorInvocation)]);
    mockSync.mockRejectedValueOnce(new Error("iam refused"));

    await expect(
      importAgent(platformInput({ onConflict: "replace" }), adminEvent),
    ).rejects.toThrow("iam refused");

    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("puts the role back to the old target when the record write fails", async () => {
    seedListing([record("rec-existing", priorInvocation)]);
    mockUpdateResource.mockRejectedValueOnce(new Error("registry conflict"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      importAgent(platformInput({ onConflict: "replace" }), adminEvent),
    ).rejects.toThrow("registry conflict");

    expect(mockSync).toHaveBeenCalledTimes(2);
    expect(mockSync.mock.calls[1][1].invocation).toEqual(priorInvocation);
    errorSpy.mockRestore();
  });
});

describe("testImportedAgent and probeAgentCandidate (CIT-218)", () => {
  function testInput(overrides: Record<string, unknown> = {}) {
    return {
      invocationProtocol: "AGENTCORE_RUNTIME",
      invocationTarget: RUNTIME,
      invocationAuthMode: "NONE",
      invocationMode: "sync",
      region: "us-east-1",
      prompt: "hello",
      ...overrides,
    };
  }

  it("test-invoke of a platform target runs under a short-lived role scoped to that target", async () => {
    const res = await testImportedAgent(testInput(), adminEvent);

    expect(res.ok).toBe(true);
    expect(mockEphemeral).toHaveBeenCalledTimes(1);
    const [, roleInput] = mockEphemeral.mock.calls[0];
    expect(roleInput.orgId).toBe(ORG);
    expect(roleInput.invocation.target).toBe(RUNTIME);
    expect(roleInput.invocation.platformTargetApproval).toBeDefined();
    const deps = mockBuildRegistry.mock.calls[0][0] as {
      credentialProvider?: unknown;
    };
    expect(deps.credentialProvider).toEqual(FAKE_ROLE_CREDENTIALS);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it("a refused role is a normal failed result, and the target is never invoked", async () => {
    mockEphemeral.mockRejectedValueOnce(new Error("role refused"));

    const res = await testImportedAgent(testInput(), adminEvent);

    expect(res.ok).toBe(false);
    expect(res.error).toContain("role refused");
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("a cross-account test-invoke does not use a platform role", async () => {
    asArchitect();
    mockVend.mockResolvedValue({
      accessKeyId: "ASIA-X",
      secretAccessKey: "s",
      sessionToken: "t",
    });
    const res = await testImportedAgent(
      testInput({
        invocationRoleArn: CROSS_ROLE,
        invocationTarget: FOREIGN_RUNTIME,
        account: FOREIGN,
      }),
      architectEvent,
    );
    expect(res.ok).toBe(true);
    expect(mockEphemeral).not.toHaveBeenCalled();
  });

  it("probe: the describe stays under the Lambda's identity and only the dry-run runs under the role", async () => {
    const out = JSON.parse(await probeAgentCandidate(testInput(), adminEvent));

    expect(mockEphemeral).toHaveBeenCalledTimes(1);
    expect(mockBuildRegistry).toHaveBeenCalledTimes(2);
    const describeDeps = mockBuildRegistry.mock.calls[0][0] as {
      credentialProvider?: unknown;
    };
    const invokeDeps = mockBuildRegistry.mock.calls[1][0] as {
      credentialProvider?: unknown;
    };
    expect(describeDeps.credentialProvider).toBeUndefined();
    expect(invokeDeps.credentialProvider).toEqual(FAKE_ROLE_CREDENTIALS);
    expect(out.outputSample).toBe("pong");
  });

  it("probe: a refused role leaves the describe-only descriptor with a note", async () => {
    mockEphemeral.mockRejectedValueOnce(new Error("role refused"));

    const out = JSON.parse(await probeAgentCandidate(testInput(), adminEvent));

    expect(out.probeNote).toContain("role refused");
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});

// vendImportCredentials is only used for cross-account roles.
const mockVend = jest.fn();
jest.mock("../../adapters/agent-source/invoke-support", () => {
  const actual = jest.requireActual(
    "../../adapters/agent-source/invoke-support",
  );
  return {
    __esModule: true,
    ...actual,
    vendImportCredentials: (...a: unknown[]) => mockVend(...a),
  };
});
