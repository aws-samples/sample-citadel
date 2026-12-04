/**
 * The admin-only platform-identity gates in agent-import-resolver.ts compare
 * the caller's `ref` / role ARN / protocol / auth mode against fixed strings
 * (`startsWith("arn:")`, `isCrossAccountRoleArn`, `=== "SIGV4"`). The resolver
 * downstream (`resolveSourceRef`) trims the ref, so an untrimmed gate comparison
 * let a ref with leading whitespace skip the gate and still be described under
 * the platform identity. Every such value is now trimmed once at entry.
 *
 * Each case runs with leading and trailing spaces, a leading and trailing tab,
 * and a leading newline.
 */

// ── Mock RegistryService (nothing is persisted by a describe/test/probe) ──
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getRegistryId: () => "test-registry",
    createResource: jest.fn(),
    updateResource: jest.fn(),
    listResources: jest.fn(),
    getResource: jest.fn(),
    updateResourceStatus: jest.fn(),
    serializeCustomMetadata: jest.fn((meta: unknown) => JSON.stringify(meta)),
    deserializeCustomMetadata: jest.fn(),
    mapToAgentConfig: jest.fn(),
  })),
}));

// ── Mock auth-event (gate is mocked; defaults deny) ──────────────────────
const mockExtractOrgFromEvent = jest.fn();
const mockIsAdminFromEvent = jest.fn(() => false);
const mockHasRoleFromEvent = jest.fn(() => false);
jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: (...args: unknown[]) => mockExtractOrgFromEvent(...args),
  isAdminFromEvent: (...args: unknown[]) => mockIsAdminFromEvent(...args),
  hasRoleFromEvent: (...args: unknown[]) => mockHasRoleFromEvent(...args),
}));

// ── agent-discovery: the REAL resolveSourceRef (it trims, which is the bug's
//    other half); only the tag scan is stubbed. ────────────────────────────
const mockTagScanDiscover = jest.fn();
jest.mock("../../services/agent-discovery", () => {
  const actual = jest.requireActual("../../services/agent-discovery");
  return {
    __esModule: true,
    ...actual,
    tagScanDiscover: (...args: unknown[]) => mockTagScanDiscover(...args),
  };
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
}));
jest.mock("../adr-resolver", () => ({
  __esModule: true,
  createADR: jest.fn(),
}));
jest.mock("../../utils/credential-manager", () => ({
  __esModule: true,
  getAgentInvocationSecret: jest.fn(),
  storeAgentInvocationSecret: jest.fn(),
}));
jest.mock("../../utils/sanitize-agent-output", () => ({
  __esModule: true,
  sanitizeUntrustedAgentOutput: (text: string) => ({
    sanitized: text,
    modified: false,
    matches: [],
  }),
}));
jest.mock("../../utils/external-id", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/external-id"),
  resolveHopExternalId: jest.fn().mockResolvedValue("ORG-ID"),
}));

// ── Adapter registry: expose describe + invoke ────────────────────────────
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

// ── trust-path: stub ONLY assumeRoleCredentials (keep the real helpers) ───
const mockAssumeRoleCredentials = jest.fn();
// The trust guard has its own suite (utils/__tests__/cross-account-trust-guard
// .test.ts); here it passes the assume straight through.
jest.mock("../../utils/cross-account-trust-guard", () => ({
  assumeInspectedCredentials: (_ctx: unknown, role: string, id: unknown) =>
    mockAssumeRoleCredentials(role, id),
}));

jest.mock("../../utils/trust-path", () => {
  const actual = jest.requireActual("../../utils/trust-path");
  return {
    __esModule: true,
    ...actual,
    assumeRoleCredentials: (...a: unknown[]) => mockAssumeRoleCredentials(...a),
  };
});

// ── invoke-support: stub ONLY vendImportCredentials ───────────────────────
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
  handler,
  proposeAgentManifestTier3,
  testImportedAgent,
  probeAgentCandidate,
  _resetRegistryService,
} from "../agent-import-resolver";

const PLATFORM_ACCOUNT = "111122223333";
const FOREIGN_ACCOUNT = "999988887777";
const ORG = "test-org-a";

const PLATFORM_ARN = `arn:aws:lambda:us-east-1:${PLATFORM_ACCOUNT}:function:internal`;
const CROSS_ROLE = `arn:aws:iam::${FOREIGN_ACCOUNT}:role/CitadelRole`;
const SAME_ROLE = `arn:aws:iam::${PLATFORM_ACCOUNT}:role/CitadelRole`;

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

const WRAPS: ReadonlyArray<readonly [string, (s: string) => string]> = [
  ["a leading space", (s) => ` ${s}`],
  ["a trailing space", (s) => `${s} `],
  ["a leading tab", (s) => `\t${s}`],
  ["a trailing tab", (s) => `${s}\t`],
  ["a leading newline", (s) => `\n${s}`],
  ["spaces and tabs on both sides", (s) => ` \t ${s} \t `],
];

function gqlEvent(
  fieldName: string,
  args: Record<string, unknown>,
  identity: unknown,
) {
  return { info: { fieldName }, arguments: args, identity };
}

beforeEach(() => {
  process.env.REGISTRY_ENABLED = "true";
  process.env.REGISTRY_ID = "test-registry";
  process.env.AWS_REGION = "us-east-1";
  process.env.ACCOUNT_ID = PLATFORM_ACCOUNT;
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
  mockTagScanDiscover.mockResolvedValue([]);
  mockAssumeRoleCredentials.mockResolvedValue({
    accessKeyId: "ASIA-X",
    secretAccessKey: "s",
    sessionToken: "t",
    expiration: new Date("2030-01-01T00:00:00.000Z"),
  });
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

describe.each(WRAPS)("a ref with %s", (_label, wrap) => {
  it("describeAgentCandidate still requires admin for a same-account ARN", async () => {
    asArchitect();
    await expect(
      handler(
        gqlEvent(
          "describeAgentCandidate",
          { ref: wrap(PLATFORM_ARN) },
          architectEvent,
        ) as never,
      ),
    ).rejects.toThrow(/requires the admin role/i);
    expect(mockDescribe).not.toHaveBeenCalled();
    expect(mockBuildRegistry).not.toHaveBeenCalled();
  });

  it("describeAgentCandidate lets an admin through and describes the trimmed ARN", async () => {
    asAdmin();
    await handler(
      gqlEvent(
        "describeAgentCandidate",
        { ref: wrap(PLATFORM_ARN) },
        adminEvent,
      ) as never,
    );
    const candidate = mockDescribe.mock.calls[0][0] as {
      reference: string;
      origin: { sourceArn?: string; account?: string; region?: string };
    };
    expect(candidate.reference).toBe(PLATFORM_ARN);
    expect(candidate.origin.sourceArn).toBe(PLATFORM_ARN);
    expect(candidate.origin.account).toBe(PLATFORM_ACCOUNT);
    expect(candidate.origin.region).toBe("us-east-1");
  });

  it("proposeAgentManifestTier3 (dispatcher) still requires admin for a same-account ARN", async () => {
    asArchitect();
    await expect(
      handler(
        gqlEvent(
          "proposeAgentManifestTier3",
          { ref: wrap(PLATFORM_ARN) },
          architectEvent,
        ) as never,
      ),
    ).rejects.toThrow(/requires the admin role/i);
    expect(mockDescribe).not.toHaveBeenCalled();
  });

  it("proposeAgentManifestTier3 (direct call) still requires admin for a same-account ARN", async () => {
    asArchitect();
    await expect(
      proposeAgentManifestTier3(wrap(PLATFORM_ARN), architectEvent as never),
    ).rejects.toThrow(/requires the admin role/i);
    expect(mockDescribe).not.toHaveBeenCalled();
  });

  it("discoverAgents PASTE reports the trimmed ARN as reference and sourceArn", async () => {
    asArchitect();
    const out = (await handler(
      gqlEvent(
        "discoverAgents",
        { input: { source: "PASTE", ref: wrap(PLATFORM_ARN) } },
        architectEvent,
      ) as never,
    )) as Array<{
      reference: string;
      sourceArn: string | null;
      account: string | null;
    }>;
    expect(out[0].reference).toBe(PLATFORM_ARN);
    expect(out[0].sourceArn).toBe(PLATFORM_ARN);
    expect(out[0].account).toBe(PLATFORM_ACCOUNT);
  });
});

describe.each(WRAPS)("a discovery role ARN with %s", (_label, wrap) => {
  it("describeAgentCandidate treats a cross-account role as cross-account and assumes the trimmed ARN", async () => {
    asArchitect();
    await handler(
      gqlEvent(
        "describeAgentCandidate",
        { ref: PLATFORM_ARN, discoveryRoleArn: wrap(CROSS_ROLE) },
        architectEvent,
      ) as never,
    );
    expect(mockAssumeRoleCredentials).toHaveBeenCalledTimes(1);
    expect(mockAssumeRoleCredentials.mock.calls[0][0]).toBe(CROSS_ROLE);
  });

  it("describeAgentCandidate still requires admin for a same-account role", async () => {
    asArchitect();
    await expect(
      handler(
        gqlEvent(
          "describeAgentCandidate",
          { ref: PLATFORM_ARN, discoveryRoleArn: wrap(SAME_ROLE) },
          architectEvent,
        ) as never,
      ),
    ).rejects.toThrow(/requires the admin role/i);
    expect(mockAssumeRoleCredentials).not.toHaveBeenCalled();
  });

  it("discoverAgents SCAN scans with the trimmed cross-account role", async () => {
    asArchitect();
    await handler(
      gqlEvent(
        "discoverAgents",
        { input: { source: "SCAN", discoveryRoleArn: wrap(CROSS_ROLE) } },
        architectEvent,
      ) as never,
    );
    expect(mockTagScanDiscover).toHaveBeenCalledTimes(1);
    const scope = mockTagScanDiscover.mock.calls[0][0] as {
      discoveryRoleArn?: string;
    };
    expect(scope.discoveryRoleArn).toBe(CROSS_ROLE);
  });

  it("discoverAgents SCAN still requires admin for a same-account role", async () => {
    asArchitect();
    await expect(
      handler(
        gqlEvent(
          "discoverAgents",
          { input: { source: "SCAN", discoveryRoleArn: wrap(SAME_ROLE) } },
          architectEvent,
        ) as never,
      ),
    ).rejects.toThrow(/requires the admin role/i);
    expect(mockTagScanDiscover).not.toHaveBeenCalled();
  });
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
])("%s", (_name, run) => {
  function input(overrides: Record<string, unknown> = {}) {
    return {
      invocationProtocol: "LAMBDA_INVOKE",
      invocationTarget: PLATFORM_ARN,
      invocationAuthMode: "NONE",
      invocationMode: "sync",
      region: "us-east-1",
      prompt: "hello",
      ...overrides,
    };
  }

  describe.each(WRAPS)("with %s", (_label, wrap) => {
    it("invocationRoleArn: a cross-account role is assumed in its trimmed form", async () => {
      asArchitect();
      await expect(
        run(
          input({
            invocationRoleArn: wrap(CROSS_ROLE),
            account: FOREIGN_ACCOUNT,
          }),
          architectEvent,
        ),
      ).resolves.toBeDefined();
      expect(mockVend).toHaveBeenCalledTimes(1);
      const vended = mockVend.mock.calls[0][0] as { roleArn?: string };
      expect(vended.roleArn).toBe(CROSS_ROLE);
    });

    it("invocationRoleArn: a same-account role still requires admin", async () => {
      asArchitect();
      await expect(
        run(input({ invocationRoleArn: wrap(SAME_ROLE) }), architectEvent),
      ).rejects.toThrow(/requires the admin role/i);
      expect(mockVend).not.toHaveBeenCalled();
    });

    it("invocationAuthMode: SIGV4 still requires admin", async () => {
      asArchitect();
      await expect(
        run(
          input({
            invocationProtocol: "HTTP_ENDPOINT",
            invocationTarget: "https://agent.example.com/invoke",
            invocationAuthMode: wrap("SIGV4"),
          }),
          architectEvent,
        ),
      ).rejects.toThrow(/requires the admin role/i);
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockDescribe).not.toHaveBeenCalled();
    });

    it("invocationProtocol: a public HTTP endpoint stays open to an architect", async () => {
      asArchitect();
      await expect(
        run(
          input({
            invocationProtocol: wrap("HTTP_ENDPOINT"),
            invocationTarget: "https://agent.example.com/invoke",
          }),
          architectEvent,
        ),
      ).resolves.toBeDefined();
    });
  });
});
