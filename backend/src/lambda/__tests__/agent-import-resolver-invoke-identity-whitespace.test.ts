/**
 * The invoke-identity path (importAgent, testImportedAgent, probeAgentCandidate
 * and validateImportInvokeIdentity) compares the invocation protocol, target,
 * invoke role and the origin's claimed account/region/source ARN against fixed
 * forms. PR #796 trimmed the references on the describe paths; here the same
 * normalisation holds on the invoke identity path: every such value is trimmed
 * once at entry, so the validator, the approval marker, the persisted record
 * and the adapter all see the same string.
 *
 * Each case wraps the value in a leading space, a trailing space, a leading
 * and a trailing tab, and a leading newline.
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

const WRAPS: ReadonlyArray<readonly [string, (s: string) => string]> = [
  ["a leading space", (s) => ` ${s}`],
  ["a trailing space", (s) => `${s} `],
  ["a leading tab", (s) => `\t${s}`],
  ["a trailing tab", (s) => `${s}\t`],
  ["a leading newline", (s) => `\n${s}`],
  ["spaces and tabs on both sides", (s) => ` \t ${s} \t `],
];

/** The nested descriptor importAgent takes when called directly. */
function nestedDescriptor(
  c: Case,
  account: string,
  invocation: Record<string, unknown> = {},
  origin: Record<string, unknown> = {},
) {
  return {
    name: "imported-agent",
    invocation: {
      protocol: c.protocol,
      target: c.target(account),
      auth: { mode: "SIGV4" },
      mode: "sync",
      ...c.claims(account),
      ...invocation,
    },
    origin: {
      substrate: c.substrate,
      discoveredAt: "x",
      ownership: "external",
      sourceArn: c.sourceArn(account),
      ...origin,
    },
  };
}

function runImport(input: unknown) {
  return handler({ ...baseEvent, arguments: { input } });
}

describe.each([lambdaCase, bedrockCase])(
  "importAgent: padded values on $protocol",
  (c) => {
    describe.each(WRAPS)("with %s", (_label, wrap) => {
      beforeEach(asArchitect);

      it("imports a cross-account agent whose target is padded, and persists the trimmed target", async () => {
        await runImport(
          importInput(c, {
            invocationTarget: wrap(c.target(CUSTOMER)),
            invocationRoleArn: roleArn(CUSTOMER),
          }),
        );
        expect(persistedInvocation().target).toBe(c.target(CUSTOMER));
      });

      it("imports with a padded protocol, and persists the trimmed protocol", async () => {
        await runImport(
          importInput(c, {
            invocationProtocol: wrap(c.protocol),
            invocationRoleArn: roleArn(CUSTOMER),
          }),
        );
        expect(persistedInvocation().protocol).toBe(c.protocol);
      });

      it("a padded flat invoke role is read as cross-account and persisted trimmed", async () => {
        await runImport(
          importInput(c, { invocationRoleArn: wrap(roleArn(CUSTOMER)) }),
        );
        expect(persistedInvocation().roleArn).toBe(roleArn(CUSTOMER));
      });

      it("a padded nested invoke role is persisted trimmed", async () => {
        const { importAgent } = await import("../agent-import-resolver");
        await importAgent(
          nestedDescriptor(c, CUSTOMER, { roleArn: wrap(roleArn(CUSTOMER)) }),
          { ...baseEvent, arguments: {} },
        );
        expect(persistedInvocation().roleArn).toBe(roleArn(CUSTOMER));
      });

      it("a padded platform-account role is still not a cross-account role", async () => {
        await expect(
          runImport(
            platformInput(c, { invocationRoleArn: wrap(roleArn(PLATFORM)) }),
          ),
        ).rejects.toThrow(/invoke role/i);
        expect(mockCreateResource).not.toHaveBeenCalled();
      });

      it("a padded role in another account than the target is still refused", async () => {
        await expect(
          runImport(
            platformInput(c, { invocationRoleArn: wrap(roleArn(CUSTOMER)) }),
          ),
        ).rejects.toThrow(/does not match/i);
        expect(mockCreateResource).not.toHaveBeenCalled();
      });

      it("persists the trimmed source ARN and claimed account and region", async () => {
        await runImport(
          importInput(c, {
            invocationRoleArn: roleArn(CUSTOMER),
            sourceArn: wrap(c.sourceArn(CUSTOMER)),
            ...(c.targetCarriesAccount
              ? {}
              : { account: wrap(CUSTOMER), region: wrap(REGION) }),
          }),
        );
        const call = mockCreateResource.mock.calls[0];
        const meta = JSON.parse(
          (call[call.length - 1] as { customMetadata: string }).customMetadata,
        );
        expect(meta.origin.sourceArn).toBe(c.sourceArn(CUSTOMER));
        if (!c.targetCarriesAccount) {
          expect(meta.invocation.account).toBe(CUSTOMER);
          expect(meta.invocation.region).toBe(REGION);
        }
      });
    });
  },
);

describe.each(WRAPS)(
  "importAgent: admin platform target with %s",
  (_l, wrap) => {
    beforeEach(asAdmin);

    it.each([lambdaCase, bedrockCase])(
      "$protocol: the approval marker is bound to the trimmed target",
      async (c) => {
        await runImport(
          platformInput(c, { invocationTarget: wrap(c.target(PLATFORM)) }),
        );
        const inv = persistedInvocation();
        expect(inv.target).toBe(c.target(PLATFORM));
        expect((inv.platformTargetApproval as { target: string }).target).toBe(
          c.target(PLATFORM),
        );
      },
    );
  },
);

describe.each(WRAPS)(
  "importAgent: a padded source ARN naming another account, with %s",
  (_l, wrap) => {
    beforeEach(asArchitect);

    it("is compared like an unpadded one and refused against the role's account", async () => {
      await expect(
        runImport(
          importInput(bedrockCase, {
            invocationRoleArn: roleArn(CUSTOMER),
            // The target and claims name the customer; only the alias ARN
            // (the origin's source) names the platform account.
            sourceArn: wrap(bedrockCase.sourceArn(PLATFORM)),
          }),
        ),
      ).rejects.toThrow(/does not match/i);
      expect(mockCreateResource).not.toHaveBeenCalled();
    });
  },
);

describe("importAgent: the unpadded source ARN control", () => {
  beforeEach(asArchitect);

  it("an unpadded alias ARN naming another account is refused", async () => {
    await expect(
      runImport(
        importInput(bedrockCase, {
          invocationRoleArn: roleArn(CUSTOMER),
          sourceArn: bedrockCase.sourceArn(PLATFORM),
        }),
      ),
    ).rejects.toThrow(/does not match/i);
  });
});

describe.each(WRAPS)(
  "testImportedAgent / probeAgentCandidate: padded invocation, with %s",
  (_l, wrap) => {
    it.each([lambdaCase, bedrockCase])(
      "$protocol test-invoke gives the adapter the trimmed protocol and target",
      async (c) => {
        asArchitect();
        const res = await testImportedAgent(
          {
            invocationProtocol: wrap(c.protocol),
            invocationTarget: wrap(c.target(CUSTOMER)),
            invocationRoleArn: roleArn(CUSTOMER),
            invocationAuthMode: "SIGV4",
            ...c.claims(CUSTOMER),
          },
          { ...baseEvent, arguments: {} },
        );
        expect(res.ok).toBe(true);
        expect(mockResolve).toHaveBeenCalledTimes(1);
        const descriptor = mockInvoke.mock.calls[0][1] as {
          invocation: { protocol: string; target: string };
        };
        expect(descriptor.invocation.protocol).toBe(c.protocol);
        expect(descriptor.invocation.target).toBe(c.target(CUSTOMER));
      },
    );

    it.each([lambdaCase, bedrockCase])(
      "$protocol probe resolves, describes and dry-runs with the trimmed protocol and target",
      async (c) => {
        asArchitect();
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
            target: c.target(CUSTOMER),
            auth: { mode: "SIGV4" },
            mode: "sync",
          },
          origin: {
            substrate: c.substrate,
            discoveredAt: "x",
            ownership: "external",
          },
        });
        await probeAgentCandidate(
          {
            invocationProtocol: wrap(c.protocol),
            invocationTarget: wrap(c.target(CUSTOMER)),
            invocationRoleArn: roleArn(CUSTOMER),
            invocationAuthMode: "SIGV4",
            ...c.claims(CUSTOMER),
          },
          { ...baseEvent, arguments: {} },
        );
        expect(mockResolve.mock.calls.map((call) => call[0])).toEqual([
          c.protocol,
          c.protocol,
        ]);
        expect(mockDescribe.mock.calls[0][0].reference).toBe(
          c.target(CUSTOMER),
        );
        const invoked = mockInvoke.mock.calls[0][1] as {
          invocation: { protocol: string; target: string };
        };
        expect(invoked.invocation.protocol).toBe(c.protocol);
        expect(invoked.invocation.target).toBe(c.target(CUSTOMER));
      },
    );

    it.each([lambdaCase, bedrockCase])(
      "$protocol admin test-invoke of a platform target stamps the approval for the trimmed target",
      async (c) => {
        asAdmin();
        await testImportedAgent(
          {
            invocationProtocol: wrap(c.protocol),
            invocationTarget: wrap(c.target(PLATFORM)),
            invocationAuthMode: "SIGV4",
            ...c.claims(PLATFORM),
          },
          { ...baseEvent, arguments: {} },
        );
        const descriptor = mockInvoke.mock.calls[0][1] as {
          invocation: {
            target: string;
            platformTargetApproval?: { target: string };
          };
        };
        expect(descriptor.invocation.target).toBe(c.target(PLATFORM));
        expect(descriptor.invocation.platformTargetApproval?.target).toBe(
          c.target(PLATFORM),
        );
      },
    );
  },
);
