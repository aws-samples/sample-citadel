/**
 * Same-account import test/probe runs under the PLATFORM identity (this
 * Lambda's role), which can invoke Citadel's own functions and runtimes. So
 * when an AWS-identity protocol (or SigV4 auth) is used without a
 * cross-account role, only the admin may run testImportedAgent /
 * probeAgentCandidate. An architect must supply a cross-account invoke role
 * (assumed with an externalId), which is scoped to the customer's account.
 * Public HTTP/MCP targets without SigV4 use no platform identity and stay
 * available to architects.
 */

// ── Mock RegistryService (assert NOTHING is persisted by an invoke/probe) ──
const mockCreateResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockListResources = jest.fn();
const mockGetResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSerializeCustomMetadata = jest.fn((meta: unknown) =>
  JSON.stringify(meta),
);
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
    getResource: mockGetResource,
    updateResourceStatus: mockUpdateResourceStatus,
    serializeCustomMetadata: mockSerializeCustomMetadata,
    deserializeCustomMetadata: mockDeserializeCustomMetadata,
    mapToAgentConfig: mockMapToAgentConfig,
  })),
}));

// ── Mock auth-event ─────────────────────────────────────────────────────
const mockExtractOrgFromEvent = jest.fn();
const mockIsAdminFromEvent = jest.fn(() => false);
const mockHasRoleFromEvent = jest.fn(() => false);
jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: (...args: unknown[]) => mockExtractOrgFromEvent(...args),
  isAdminFromEvent: (...args: unknown[]) => mockIsAdminFromEvent(...args),
  hasRoleFromEvent: (...args: unknown[]) => mockHasRoleFromEvent(...args),
}));

// ── Mock agent-discovery (keep the real typed errors) ───────────────────
jest.mock("../../services/agent-discovery", () => {
  const actual = jest.requireActual("../../services/agent-discovery");
  return { __esModule: true, ...actual };
});

// ── Mock events publish helper (keep real EventTypes; never hit EventBridge)
const mockPublishEvent = jest.fn();
jest.mock("../../utils/events", () => {
  const actual = jest.requireActual("../../utils/events");
  return {
    __esModule: true,
    ...actual,
    publishEvent: (...a: unknown[]) => mockPublishEvent(...a),
  };
});

// ── Mock fabricator-authority lifecycle, governance flag, ADR resolver ──
jest.mock("../registry-agent-authority-lifecycle", () => ({
  __esModule: true,
  grantFabricatorAuthority: jest.fn(),
}));
jest.mock("../../utils/governance-flag", () => ({
  __esModule: true,
  getGovernanceEnforce: jest.fn().mockResolvedValue("permissive"),
}));
jest.mock("../adr-resolver", () => ({
  __esModule: true,
  createADR: jest.fn(),
}));

// ── Mock the adapter registry factory: capture the { resolveSecret,
//    credentialProvider } deps and expose BOTH describe + invoke. ──────────
const mockDescribe = jest.fn();
const mockInvoke = jest.fn();
const mockResolve = jest.fn(() => ({
  describe: mockDescribe,
  invoke: mockInvoke,
}));
const mockBuildRegistry = jest.fn(() => ({ resolve: mockResolve }));
jest.mock("../../adapters/agent-source/registry-factory", () => ({
  __esModule: true,
  buildDefaultAgentSourceRegistry: (...args: unknown[]) =>
    mockBuildRegistry(...args),
}));

// ── Mock credential-manager: getAgentInvocationSecret + storeAgentInvocationSecret
const mockGetAgentInvocationSecret = jest.fn();
const mockStoreAgentInvocationSecret = jest.fn();
jest.mock("../../utils/external-id", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/external-id"),
  resolveHopExternalId: jest.fn().mockResolvedValue("ORG-ID"),
}));

jest.mock("../../utils/credential-manager", () => ({
  __esModule: true,
  getAgentInvocationSecret: (...a: unknown[]) =>
    mockGetAgentInvocationSecret(...a),
  storeAgentInvocationSecret: (...a: unknown[]) =>
    mockStoreAgentInvocationSecret(...a),
}));

// ── Mock the untrusted-output sanitizer (passthrough) ───────────────────
const mockSanitize = jest.fn((text: string) => ({
  sanitized: text,
  modified: false,
  matches: [],
}));
jest.mock("../../utils/sanitize-agent-output", () => ({
  __esModule: true,
  sanitizeUntrustedAgentOutput: (...a: unknown[]) => mockSanitize(...a),
}));

// ── invoke-support: stub ONLY vendImportCredentials (keep real helpers,
//    including the real toInvokeCredentials mapper). ──────────────────────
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

import {
  testImportedAgent,
  probeAgentCandidate,
  _resetRegistryService,
} from "../agent-import-resolver";

const DEPLOY_ACCOUNT = "111122223333";
const FOREIGN_ACCOUNT = "999988887777";
const ORG = "test-org-a";
const CROSS_ROLE = `arn:aws:iam::${FOREIGN_ACCOUNT}:role/CitadelInvoke`;
const SAME_ROLE = `arn:aws:iam::${DEPLOY_ACCOUNT}:role/SameAccount`;

const adminEvent = { identity: { sub: "admin-1" } };
const architectEvent = { identity: { sub: "arch-1" } };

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

function input(overrides: Record<string, unknown> = {}) {
  return {
    invocationProtocol: "LAMBDA_INVOKE",
    invocationTarget: `arn:aws:lambda:us-east-1:${DEPLOY_ACCOUNT}:function:citadel-internal`,
    invocationAuthMode: "NONE",
    invocationMode: "sync",
    region: "us-east-1",
    prompt: "hello",
    ...overrides,
  };
}

beforeEach(() => {
  process.env.REGISTRY_ENABLED = "true";
  process.env.REGISTRY_ID = "test-registry";
  process.env.AWS_REGION = "us-east-1";
  process.env.ACCOUNT_ID = DEPLOY_ACCOUNT;
  _resetRegistryService();
  jest.clearAllMocks();
  mockExtractOrgFromEvent.mockResolvedValue(ORG);
  mockResolve.mockReturnValue({ describe: mockDescribe, invoke: mockInvoke });
  mockBuildRegistry.mockReturnValue({ resolve: mockResolve });
  mockDescribe.mockResolvedValue({
    name: "c",
    description: "d",
    version: "1",
    skills: [],
    categories: [],
    inputSchema: {},
    outputSchema: {},
    invocation: {
      protocol: "LAMBDA_INVOKE",
      target: "t",
      auth: { mode: "NONE" },
      mode: "sync",
    },
    origin: { substrate: "lambda", discoveredAt: "x", ownership: "external" },
  });
  mockInvoke.mockResolvedValue({ output: "pong" });
  mockSanitize.mockImplementation((text: string) => ({
    sanitized: text,
    modified: false,
    matches: [],
  }));
  mockVend.mockReset();
  mockVend.mockResolvedValue({
    roleArn: CROSS_ROLE,
    accessKeyId: "ASIA-X",
    secretAccessKey: "s",
    sessionToken: "t",
    expiresAt: "2030-01-01T00:00:00.000Z",
  });
});

afterAll(() => {
  delete process.env.ACCOUNT_ID;
});

describe.each([
  [
    "testImportedAgent",
    (i: unknown, e: unknown) => testImportedAgent(i, e as never),
  ],
  [
    "probeAgentCandidate",
    (i: unknown, e: unknown) => probeAgentCandidate(i, e as never),
  ],
])("%s same-account identity gate", (_name, run) => {
  describe.each([
    ["LAMBDA_INVOKE", {}],
    ["AGENTCORE_RUNTIME", { invocationProtocol: "AGENTCORE_RUNTIME" }],
    ["BEDROCK_AGENT", { invocationProtocol: "BEDROCK_AGENT" }],
    [
      "HTTP_ENDPOINT with SIGV4",
      { invocationProtocol: "HTTP_ENDPOINT", invocationAuthMode: "SIGV4" },
    ],
    ["an unknown protocol", { invocationProtocol: "SOMETHING_NEW" }],
  ])("%s", (_label, overrides) => {
    it("refuses an architect with no role and touches no adapter", async () => {
      asArchitect();
      await expect(run(input(overrides), architectEvent)).rejects.toThrow(
        /requires the admin role/i,
      );
      expect(mockBuildRegistry).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockDescribe).not.toHaveBeenCalled();
    });

    it("refuses an architect whose role ARN is in the platform account", async () => {
      asArchitect();
      await expect(
        run(
          input({
            ...overrides,
            invocationRoleArn: SAME_ROLE,
          }),
          architectEvent,
        ),
      ).rejects.toThrow(/requires the admin role/i);
      expect(mockVend).not.toHaveBeenCalled();
    });

    it("still allows an admin", async () => {
      asAdmin();
      await expect(run(input(overrides), adminEvent)).resolves.toBeDefined();
      expect(mockBuildRegistry).toHaveBeenCalled();
    });
  });

  it("allows an architect with a cross-account invoke role (assumed, externalId-gated)", async () => {
    asArchitect();
    await expect(
      run(
        input({
          invocationRoleArn: CROSS_ROLE,
          account: FOREIGN_ACCOUNT,
        }),
        architectEvent,
      ),
    ).resolves.toBeDefined();
    expect(mockVend).toHaveBeenCalledTimes(1);
  });

  it("allows an architect to use a public HTTP endpoint with no SigV4 (no platform identity)", async () => {
    asArchitect();
    await expect(
      run(
        input({
          invocationProtocol: "HTTP_ENDPOINT",
          invocationTarget: "https://agent.example.com/invoke",
        }),
        architectEvent,
      ),
    ).resolves.toBeDefined();
  });

  it("allows an architect to use an MCP endpoint with no SigV4", async () => {
    asArchitect();
    await expect(
      run(
        input({
          invocationProtocol: "MCP",
          invocationTarget: "https://mcp.example.com/mcp",
        }),
        architectEvent,
      ),
    ).resolves.toBeDefined();
  });
});
