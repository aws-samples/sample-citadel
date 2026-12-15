/**
 * CIT-487: importing a LAMBDA_INVOKE or BEDROCK_AGENT must not let the platform
 * identity invoke an arbitrary function or agent (the CIT-477 rule, applied to
 * the two remaining AWS-native protocols).
 *
 *   - non-admin: needs a cross-account invoke role in the target's account,
 *     and the target in the role's / deployment's region; nothing is written
 *     otherwise;
 *   - admin: may import a platform-account target without a role; the record
 *     then carries a server-stamped approval bound to that target;
 *   - the marker is never accepted from the client (nested invocation field),
 *     never stamped for a non-admin or a cross-account role, and is re-derived
 *     (not carried over) when a record is replaced;
 *   - admin test-invoke / probe of a platform target carries the marker on the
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
const roleArn = (account: string) =>
  `arn:aws:iam::${account}:role/CitadelInvoke`;

interface Case {
  protocol: "LAMBDA_INVOKE" | "BEDROCK_AGENT";
  substrate: string;
  /** The invocation target for an agent living in `account`. */
  target: (account: string, region?: string) => string;
  /** The origin.sourceArn naming the same agent. */
  sourceArn: (account: string, region?: string) => string;
  /** Flat fields that put the claimed account/region on the descriptor. */
  claims: (account: string, region?: string) => Record<string, unknown>;
  /** An account the descriptor's target claims, or none when it carries none. */
  targetCarriesAccount: boolean;
}

const lambdaCase: Case = {
  protocol: "LAMBDA_INVOKE",
  substrate: "lambda",
  target: (account, region = REGION) =>
    `arn:aws:lambda:${region}:${account}:function:agent-fn`,
  sourceArn: (account, region = REGION) =>
    `arn:aws:lambda:${region}:${account}:function:agent-fn`,
  claims: () => ({}),
  targetCarriesAccount: true,
};

const bedrockCase: Case = {
  protocol: "BEDROCK_AGENT",
  substrate: "bedrock_agent",
  target: () => "AGENT12345/ALIAS12345",
  sourceArn: (account, region = REGION) =>
    `arn:aws:bedrock:${region}:${account}:agent-alias/AGENT12345/ALIAS12345`,
  claims: (account, region = REGION) => ({ account, region }),
  targetCarriesAccount: false,
};

const baseEvent = {
  info: { fieldName: "importAgent" },
  identity: { sub: "user-1", username: "user-1" },
};

function importInput(c: Case, overrides: Record<string, unknown> = {}) {
  return {
    name: "imported-agent",
    invocationProtocol: c.protocol,
    invocationTarget: c.target(CUSTOMER),
    invocationAuthMode: "SIGV4",
    substrate: c.substrate,
    sourceArn: c.sourceArn(CUSTOMER),
    ...c.claims(CUSTOMER),
    ...overrides,
  };
}

/** Input for an agent that lives in the platform account. */
function platformInput(c: Case, overrides: Record<string, unknown> = {}) {
  return importInput(c, {
    invocationTarget: c.target(PLATFORM),
    sourceArn: c.sourceArn(PLATFORM),
    ...c.claims(PLATFORM),
    ...overrides,
  });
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
  mockInvoke.mockResolvedValue({ output: "pong", raw: {} });
});

describe.each([lambdaCase, bedrockCase])(
  "importAgent: $protocol as a non-admin",
  (c) => {
    beforeEach(asArchitect);

    it("refuses a platform-account agent with no role and writes nothing", async () => {
      await expect(
        handler({
          ...baseEvent,
          arguments: { input: platformInput(c) },
        }),
      ).rejects.toThrow(/invoke role/i);
      expect(mockCreateResource).not.toHaveBeenCalled();
      expect(mockUpdateResource).not.toHaveBeenCalled();
    });

    it("refuses a role whose account differs from the agent's", async () => {
      await expect(
        handler({
          ...baseEvent,
          arguments: {
            input: platformInput(c, { invocationRoleArn: roleArn(CUSTOMER) }),
          },
        }),
      ).rejects.toThrow(/does not match/i);
      expect(mockCreateResource).not.toHaveBeenCalled();
    });

    it("refuses an agent outside the deployment region", async () => {
      await expect(
        handler({
          ...baseEvent,
          arguments: {
            input: importInput(c, {
              invocationTarget: c.target(CUSTOMER, "us-east-1"),
              sourceArn: c.sourceArn(CUSTOMER, "us-east-1"),
              ...c.claims(CUSTOMER, "us-east-1"),
              invocationRoleArn: roleArn(CUSTOMER),
            }),
          },
        }),
      ).rejects.toThrow(/region/i);
      expect(mockCreateResource).not.toHaveBeenCalled();
    });

    it("imports a matching cross-account agent and persists NO approval marker", async () => {
      await handler({
        ...baseEvent,
        arguments: {
          input: importInput(c, { invocationRoleArn: roleArn(CUSTOMER) }),
        },
      });
      const inv = persistedInvocation();
      expect(inv.roleArn).toBe(roleArn(CUSTOMER));
      expect(inv.platformTargetApproval).toBeUndefined();
    });

    it("rejects a client-supplied approval marker smuggled in the nested invocation block", async () => {
      const { importAgent } = await import("../agent-import-resolver");
      await expect(
        importAgent(
          {
            name: "x",
            invocation: {
              protocol: c.protocol,
              target: c.target(PLATFORM),
              auth: { mode: "SIGV4" },
              mode: "sync",
              roleArn: roleArn(CUSTOMER),
              platformTargetApproval: {
                target: c.target(PLATFORM),
                approvedBy: "attacker",
                approvedAt: "2026-12-02T00:00:00Z",
              },
            },
            origin: {
              substrate: c.substrate,
              discoveredAt: "x",
              ownership: "external",
            },
          },
          { ...baseEvent, arguments: {} },
        ),
      ).rejects.toThrow(/platformTargetApproval/);
      expect(mockCreateResource).not.toHaveBeenCalled();
    });
  },
);

describe("importAgent: LAMBDA_INVOKE target shape", () => {
  beforeEach(asArchitect);

  it("refuses a bare function name: only an ARN binds an account", async () => {
    await expect(
      handler({
        ...baseEvent,
        arguments: {
          input: importInput(lambdaCase, {
            invocationTarget: "my-function",
            invocationRoleArn: roleArn(CUSTOMER),
          }),
        },
      }),
    ).rejects.toThrow(/Lambda function ARN/);
    expect(mockCreateResource).not.toHaveBeenCalled();
  });
});

describe.each([lambdaCase, bedrockCase])(
  "importAgent: $protocol as an admin",
  (c) => {
    beforeEach(asAdmin);

    it("imports a platform-account agent without a role and stamps the approval for exactly that target", async () => {
      await handler({
        ...baseEvent,
        arguments: { input: platformInput(c) },
      });
      expect(persistedInvocation().platformTargetApproval).toEqual({
        target: c.target(PLATFORM),
        approvedBy: "user-1",
        approvedAt: expect.any(String),
      });
    });

    it("refuses a customer-account agent without a role", async () => {
      await expect(
        handler({
          ...baseEvent,
          arguments: { input: importInput(c) },
        }),
      ).rejects.toThrow(/invoke role/i);
      expect(mockCreateResource).not.toHaveBeenCalled();
    });

    it("does not stamp the marker for a cross-account role", async () => {
      await handler({
        ...baseEvent,
        arguments: {
          input: importInput(c, { invocationRoleArn: roleArn(CUSTOMER) }),
        },
      });
      expect(persistedInvocation().platformTargetApproval).toBeUndefined();
    });

    it("re-stamps on replace from the new target, never carrying an old marker over", async () => {
      const old = {
        recordId: "rec-old",
        name: "imported-agent",
        customDescriptorContent: JSON.stringify({
          citadelKind: "agent",
          orgId: ORG,
          origin: { sourceArn: c.sourceArn(CUSTOMER) },
          invocation: {
            platformTargetApproval: {
              target: c.target(PLATFORM),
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
          input: importInput(c, {
            invocationRoleArn: roleArn(CUSTOMER),
            onConflict: "REPLACE",
          }),
        },
      });
      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
      expect(persistedInvocation().platformTargetApproval).toBeUndefined();
    });
  },
);

describe("importAgent: BEDROCK_AGENT admin claims", () => {
  beforeEach(asAdmin);

  it("refuses a role-less import whose alias ARN names another account", async () => {
    await expect(
      handler({
        ...baseEvent,
        arguments: {
          input: importInput(bedrockCase, {
            sourceArn: bedrockCase.sourceArn(CUSTOMER),
            account: undefined,
            region: undefined,
          }),
        },
      }),
    ).rejects.toThrow(/limited to the platform account/);
    expect(mockCreateResource).not.toHaveBeenCalled();
  });
});

describe.each([lambdaCase, bedrockCase])(
  "testImportedAgent / probeAgentCandidate: $protocol on the platform",
  (c) => {
    const testInput = (overrides: Record<string, unknown> = {}) => ({
      invocationProtocol: c.protocol,
      invocationTarget: c.target(PLATFORM),
      invocationAuthMode: "SIGV4",
      invocationMode: "sync",
      prompt: "ping",
      ...c.claims(PLATFORM),
      ...overrides,
    });
    const invokedInvocation = (): Record<string, unknown> =>
      (mockInvoke.mock.calls[0][1] as { invocation: Record<string, unknown> })
        .invocation;

    it("admin test-invoke of a platform agent carries the approval for that target", async () => {
      asAdmin();
      const r = await testImportedAgent(testInput(), baseEvent);
      expect(r.ok).toBe(true);
      expect(invokedInvocation().platformTargetApproval).toEqual(
        expect.objectContaining({
          target: c.target(PLATFORM),
          approvedBy: "user-1",
        }),
      );
    });

    it("admin test-invoke of a customer agent with no role carries NO approval", async () => {
      asAdmin();
      await testImportedAgent(
        testInput({
          invocationTarget: c.target(CUSTOMER),
          ...c.claims(CUSTOMER),
        }),
        baseEvent,
      );
      expect(invokedInvocation().platformTargetApproval).toBeUndefined();
    });

    it("architect test-invoke with a cross-account role carries NO approval", async () => {
      asArchitect();
      await testImportedAgent(
        testInput({
          invocationTarget: c.target(CUSTOMER),
          ...c.claims(CUSTOMER),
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

    it("admin probe dry-run of a platform agent carries the approval", async () => {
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
          protocol: c.protocol,
          target: "t",
          auth: { mode: "SIGV4" },
          mode: "sync",
        },
        origin: {
          substrate: c.substrate,
          discoveredAt: "x",
          ownership: "external",
        },
      });
      await probeAgentCandidate(testInput(), baseEvent);
      expect(invokedInvocation().platformTargetApproval).toEqual(
        expect.objectContaining({ target: c.target(PLATFORM) }),
      );
    });
  },
);
