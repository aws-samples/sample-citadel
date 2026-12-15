/**
 * CIT-477: importing an AGENTCORE_RUNTIME must not let the platform identity
 * invoke an arbitrary runtime ARN.
 *
 *   - non-admin: needs a cross-account invoke role in the runtime's account,
 *     and the runtime in the role's / deployment's region; nothing is written
 *     otherwise;
 *   - admin: may import a platform-account runtime without a role; the record
 *     then carries a server-stamped approval bound to that target;
 *   - the marker is never accepted from the client (nested invocation field),
 *     never stamped for a non-admin or a cross-account role, and is re-derived
 *     (not carried over) when a record is replaced;
 *   - admin test-invoke / probe of a platform runtime carries the marker on the
 *     transient descriptor so the adapter may use the platform identity.
 */
const mockCreateResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockListResources = jest.fn();
const mockListResourcesChecked = jest.fn();
const mockGetResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSerializeCustomMetadata = jest.fn((m: unknown) => JSON.stringify(m));
const mockDeserializeCustomMetadata = jest.fn(
  (json: string | null | undefined, defaults: Record<string, unknown>) =>
    json ? { ...defaults, ...JSON.parse(json) } : defaults,
);
const mockMapToAgentConfig = jest.fn((record: { recordId: string }) => ({
  agentId: record.recordId,
}));
// CIT-218: no IAM or STS call from a suite that is not about the invoke role.
jest.mock("../../utils/import-invoke-role", () =>
  jest
    .requireActual("./fixtures/import-invoke-role-mock")
    .importInvokeRoleMockFactory(),
);
jest.mock("../../services/registry-service", () => ({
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
  RegistryThrottledError: class extends Error {},
}));

const mockExtractOrgFromEvent = jest.fn();
const mockIsAdminFromEvent = jest.fn(() => false);
const mockHasRoleFromEvent = jest.fn(() => false);
jest.mock("../../utils/auth-event", () => ({
  // CIT-775: the conflict match builds a viewer from the event.
  deriveRoles: () => [] as string[],
  extractOrgFromEvent: (...a: unknown[]) => mockExtractOrgFromEvent(...a),
  isAdminFromEvent: (...a: unknown[]) => mockIsAdminFromEvent(...a),
  hasRoleFromEvent: (...a: unknown[]) => mockHasRoleFromEvent(...a),
}));

jest.mock("../../services/agent-discovery", () => {
  const actual = jest.requireActual("../../services/agent-discovery");
  return { __esModule: true, ...actual };
});
jest.mock("../../utils/events", () => {
  const actual = jest.requireActual("../../utils/events");
  return { __esModule: true, ...actual, publishEvent: jest.fn() };
});
jest.mock("../registry-agent-authority-lifecycle", () => ({
  __esModule: true,
  grantFabricatorAuthority: jest.fn(),
}));
jest.mock("../../utils/governance-flag", () => ({
  __esModule: true,
  getGovernanceEnforce: jest.fn().mockResolvedValue("permissive"),
  resolveEnforcementModeForOrgName: jest.fn().mockResolvedValue("permissive"),
}));
jest.mock("../adr-resolver", () => ({
  __esModule: true,
  createADR: jest.fn().mockResolvedValue({ adrId: "adr-1" }),
}));

const mockDescribe = jest.fn();
const mockInvoke = jest.fn();
const mockResolve = jest.fn(() => ({
  describe: mockDescribe,
  invoke: mockInvoke,
}));
jest.mock("../../adapters/agent-source/registry-factory", () => ({
  __esModule: true,
  buildDefaultAgentSourceRegistry: jest.fn(() => ({ resolve: mockResolve })),
}));

jest.mock("../../utils/credential-manager", () => ({
  __esModule: true,
  getAgentInvocationSecret: jest.fn(),
  storeAgentInvocationSecret: jest.fn(),
}));
jest.mock("../../utils/sanitize-agent-output", () => ({
  __esModule: true,
  sanitizeUntrustedAgentOutput: jest.fn((text: string) => ({
    sanitized: text,
    modified: false,
    matches: [],
  })),
}));
jest.mock("../../utils/external-id", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/external-id"),
  resolveOrgExternalId: jest.fn().mockResolvedValue("ORG-ID"),
  resolveHopExternalId: jest.fn().mockResolvedValue("ORG-ID"),
}));
jest.mock("../../adapters/agent-source/invoke-support", () => {
  const actual = jest.requireActual(
    "../../adapters/agent-source/invoke-support",
  );
  return {
    __esModule: true,
    ...actual,
    vendImportCredentials: jest.fn().mockResolvedValue({
      accessKeyId: "ASIA",
      secretAccessKey: "secret",
      sessionToken: "token",
    }),
  };
});

import {
  handler,
  testImportedAgent,
  probeAgentCandidate,
  _resetRegistryService,
} from "../agent-import-resolver";

const PLATFORM = "111122223333";
const CUSTOMER = "999988887777";
const REGION = "ap-southeast-2";
const ORG = "org-test";
const runtimeArn = (account: string, region = REGION) =>
  `arn:aws:bedrock-agentcore:${region}:${account}:runtime/rt-1`;
const roleArn = (account: string) =>
  `arn:aws:iam::${account}:role/CitadelInvoke`;

const baseEvent = {
  info: { fieldName: "importAgent" },
  identity: { sub: "user-1", username: "user-1" },
};

function importInput(overrides: Record<string, unknown> = {}) {
  return {
    name: "runtime-agent",
    invocationProtocol: "AGENTCORE_RUNTIME",
    invocationTarget: runtimeArn(CUSTOMER),
    invocationAuthMode: "SIGV4",
    substrate: "agentcore_runtime",
    sourceArn: runtimeArn(CUSTOMER),
    ...overrides,
  };
}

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

/** The invocation block persisted by the last createResource/updateResource. */
function persistedInvocation(): Record<string, unknown> {
  const call =
    mockCreateResource.mock.calls[0] ?? mockUpdateResource.mock.calls[0];
  const payload = call[call.length - 1] as { customMetadata: string };
  return JSON.parse(payload.customMetadata).invocation;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.REGISTRY_ENABLED = "true";
  process.env.REGISTRY_ID = "test-registry";
  process.env.AWS_REGION = REGION;
  process.env.ACCOUNT_ID = PLATFORM;
  _resetRegistryService();
  mockExtractOrgFromEvent.mockResolvedValue(ORG);
  mockListResourcesChecked.mockResolvedValue({
    items: [],
    partial: false,
    droppedCount: 0,
    throttled: false,
  });
  mockCreateResource.mockResolvedValue({ recordId: "rec-1", name: "n" });
  mockUpdateResource.mockResolvedValue({ recordId: "rec-1", name: "n" });
  mockDescribe.mockResolvedValue({
    name: "c",
    description: "d",
    version: "1",
    skills: ["s"],
    categories: [],
    inputSchema: {},
    outputSchema: { type: "object" },
    fieldConfidence: { outputSchema: "high", skills: "high" },
    invocation: {
      protocol: "AGENTCORE_RUNTIME",
      target: "t",
      auth: { mode: "SIGV4" },
      mode: "sync",
    },
    origin: {
      substrate: "agentcore_runtime",
      discoveredAt: "x",
      ownership: "external",
    },
  });
  mockInvoke.mockResolvedValue({ output: "pong", raw: {} });
});

describe("importAgent: AGENTCORE_RUNTIME as a non-admin", () => {
  beforeEach(asArchitect);

  it("refuses a platform-account runtime with no role and writes nothing", async () => {
    await expect(
      handler({
        ...baseEvent,
        arguments: {
          input: importInput({ invocationTarget: runtimeArn(PLATFORM) }),
        },
      }),
    ).rejects.toThrow(/invoke role/i);
    expect(mockCreateResource).not.toHaveBeenCalled();
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("refuses a role whose account differs from the runtime ARN's", async () => {
    await expect(
      handler({
        ...baseEvent,
        arguments: {
          input: importInput({
            invocationTarget: runtimeArn(PLATFORM),
            invocationRoleArn: roleArn(CUSTOMER),
          }),
        },
      }),
    ).rejects.toThrow(/does not match/i);
    expect(mockCreateResource).not.toHaveBeenCalled();
  });

  it("refuses a runtime outside the deployment region", async () => {
    await expect(
      handler({
        ...baseEvent,
        arguments: {
          input: importInput({
            invocationTarget: runtimeArn(CUSTOMER, "us-east-1"),
            invocationRoleArn: roleArn(CUSTOMER),
          }),
        },
      }),
    ).rejects.toThrow(/region/i);
    expect(mockCreateResource).not.toHaveBeenCalled();
  });

  it("imports a matching cross-account runtime and persists NO approval marker", async () => {
    await handler({
      ...baseEvent,
      arguments: {
        input: importInput({ invocationRoleArn: roleArn(CUSTOMER) }),
      },
    });
    const inv = persistedInvocation();
    expect(inv.roleArn).toBe(roleArn(CUSTOMER));
    expect(inv.platformTargetApproval).toBeUndefined();
  });

  it("rejects a client-supplied approval marker smuggled in the nested invocation block", async () => {
    // importAgent is also reachable with a nested descriptor (buildImportDescriptor
    // only builds the flat shape, so call the exported builder's output shape).
    const { importAgent } = await import("../agent-import-resolver");
    await expect(
      importAgent(
        {
          name: "x",
          invocation: {
            protocol: "AGENTCORE_RUNTIME",
            target: runtimeArn(PLATFORM),
            auth: { mode: "SIGV4" },
            mode: "sync",
            roleArn: roleArn(CUSTOMER),
            platformTargetApproval: {
              target: runtimeArn(PLATFORM),
              approvedBy: "attacker",
              approvedAt: "2026-12-02T00:00:00Z",
            },
          },
          origin: {
            substrate: "agentcore_runtime",
            discoveredAt: "x",
            ownership: "external",
          },
        },
        { ...baseEvent, arguments: {} },
      ),
    ).rejects.toThrow(/platformTargetApproval/);
    expect(mockCreateResource).not.toHaveBeenCalled();
  });
});

describe("importAgent: AGENTCORE_RUNTIME as an admin", () => {
  beforeEach(asAdmin);

  it("imports a platform-account runtime without a role and stamps the approval for exactly that target", async () => {
    await handler({
      ...baseEvent,
      arguments: {
        input: importInput({
          invocationTarget: runtimeArn(PLATFORM),
          sourceArn: runtimeArn(PLATFORM),
        }),
      },
    });
    const inv = persistedInvocation();
    expect(inv.platformTargetApproval).toEqual({
      target: runtimeArn(PLATFORM),
      approvedBy: "user-1",
      approvedAt: expect.any(String),
    });
  });

  it("refuses a customer-account runtime without a role", async () => {
    await expect(
      handler({
        ...baseEvent,
        arguments: { input: importInput() },
      }),
    ).rejects.toThrow(/invoke role/i);
    expect(mockCreateResource).not.toHaveBeenCalled();
  });

  it("does not stamp the marker for a cross-account role", async () => {
    await handler({
      ...baseEvent,
      arguments: {
        input: importInput({ invocationRoleArn: roleArn(CUSTOMER) }),
      },
    });
    expect(persistedInvocation().platformTargetApproval).toBeUndefined();
  });

  it("re-stamps on replace from the new target, never carrying an old marker over", async () => {
    const old = {
      recordId: "rec-old",
      name: "runtime-agent",
      customDescriptorContent: JSON.stringify({
        citadelKind: "agent",
        orgId: ORG,
        origin: { sourceArn: runtimeArn(PLATFORM) },
        invocation: {
          platformTargetApproval: {
            target: runtimeArn(PLATFORM),
            approvedBy: "someone",
            approvedAt: "2026-01-01T00:00:00Z",
          },
        },
      }),
    };
    mockListResourcesChecked.mockResolvedValue({
      items: [old],
      partial: false,
      droppedCount: 0,
      throttled: false,
    });
    await handler({
      ...baseEvent,
      arguments: {
        input: importInput({
          invocationRoleArn: roleArn(CUSTOMER),
          sourceArn: runtimeArn(PLATFORM),
          onConflict: "REPLACE",
        }),
      },
    });
    expect(mockUpdateResource).toHaveBeenCalledTimes(1);
    expect(persistedInvocation().platformTargetApproval).toBeUndefined();
  });
});

describe("testImportedAgent / probeAgentCandidate: platform runtime", () => {
  const testInput = (overrides: Record<string, unknown> = {}) => ({
    invocationProtocol: "AGENTCORE_RUNTIME",
    invocationTarget: runtimeArn(PLATFORM),
    invocationAuthMode: "SIGV4",
    invocationMode: "sync",
    prompt: "ping",
    ...overrides,
  });
  const invokedInvocation = (): Record<string, unknown> =>
    (mockInvoke.mock.calls[0][1] as { invocation: Record<string, unknown> })
      .invocation;

  it("admin test-invoke of a platform runtime carries the approval for that target", async () => {
    asAdmin();
    const r = await testImportedAgent(testInput(), baseEvent);
    expect(r.ok).toBe(true);
    expect(invokedInvocation().platformTargetApproval).toEqual(
      expect.objectContaining({
        target: runtimeArn(PLATFORM),
        approvedBy: "user-1",
      }),
    );
  });

  it("admin test-invoke of a customer runtime with no role carries NO approval", async () => {
    asAdmin();
    await testImportedAgent(
      testInput({ invocationTarget: runtimeArn(CUSTOMER) }),
      baseEvent,
    );
    expect(invokedInvocation().platformTargetApproval).toBeUndefined();
  });

  it("architect test-invoke with a cross-account role carries NO approval", async () => {
    asArchitect();
    await testImportedAgent(
      testInput({
        invocationTarget: runtimeArn(CUSTOMER),
        invocationRoleArn: roleArn(CUSTOMER),
      }),
      baseEvent,
    );
    expect(invokedInvocation().platformTargetApproval).toBeUndefined();
  });

  it("architect test-invoke without a role is still refused by the platform-identity gate", async () => {
    asArchitect();
    await expect(testImportedAgent(testInput(), baseEvent)).rejects.toThrow(
      /requires the admin role/,
    );
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("admin probe dry-run of a platform runtime carries the approval", async () => {
    asAdmin();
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
        target: "t",
        auth: { mode: "SIGV4" },
        mode: "sync",
      },
      origin: {
        substrate: "agentcore_runtime",
        discoveredAt: "x",
        ownership: "external",
      },
    });
    await probeAgentCandidate(testInput(), baseEvent);
    expect(invokedInvocation().platformTargetApproval).toEqual(
      expect.objectContaining({ target: runtimeArn(PLATFORM) }),
    );
  });
});
