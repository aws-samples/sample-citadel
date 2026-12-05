/**
 * Security regression (end to end through the REAL adapter registry): a
 * non-admin (architect) who supplies a cross-account role ARN must have the
 * describe and the HTTP_ENDPOINT SIGV4 signing performed with credentials
 * assumed from THAT role — never with this Lambda's default credential chain
 * (the platform identity).
 *
 *   - testImportedAgent, cross-account role, HTTP_ENDPOINT + SIGV4
 *       -> SignatureV4 built with the ASSUMED credentials; default chain untouched.
 *   - assume failure / no usable credentials
 *       -> normal { ok:false } result; nothing signed; default chain untouched.
 *   - describeAgentCandidate, cross-account discovery role
 *       -> the control-plane client is built with the ASSUMED credentials.
 *   - probeAgentCandidate, cross-account role -> the static describe runs with
 *       the ASSUMED credentials; assume failure refuses the probe before any
 *       client is built.
 *   - same-account admin -> unchanged (default chain); same-account architect
 *       -> still refused by the admin-only platform-identity gate.
 *
 * Unlike the sibling cross-account tests this one does NOT mock the registry
 * factory: the adapters are real and only the AWS SDK edges are replaced.
 */

// ── Mock RegistryService (nothing is persisted by a test/describe) ────────
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getRegistryId: () => "test-registry",
    createResource: jest.fn(),
    updateResource: jest.fn(),
    listResources: jest.fn(),
    getResource: jest.fn(),
    updateResourceStatus: jest.fn(),
    serializeCustomMetadata: (meta: unknown) => JSON.stringify(meta),
    deserializeCustomMetadata: (
      json: string | null | undefined,
      defaults: Record<string, unknown>,
    ) => (json ? { ...defaults, ...JSON.parse(json) } : defaults),
    mapToAgentConfig: (record: { recordId: string }) => ({
      agentId: record.recordId,
    }),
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

// ── Never hit EventBridge ────────────────────────────────────────────────
jest.mock("../../utils/events", () => {
  const actual = jest.requireActual("../../utils/events");
  return { __esModule: true, ...actual, publishEvent: jest.fn() };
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

// ── Mock credential-manager (no AWS at load) ─────────────────────────────
jest.mock("../../utils/credential-manager", () => ({
  __esModule: true,
  getAgentInvocationSecret: jest.fn(),
  storeAgentInvocationSecret: jest.fn(),
}));

// ── Mock the untrusted-output sanitizer (passthrough) ───────────────────
jest.mock("../../utils/sanitize-agent-output", () => ({
  __esModule: true,
  sanitizeUntrustedAgentOutput: (text: string) => ({
    sanitized: text,
    modified: false,
    matches: [],
  }),
}));

// ── invoke-support: stub ONLY vendImportCredentials (real toInvokeCredentials)
const mockVend = jest.fn();
jest.mock("../../adapters/agent-source/invoke-support", () => ({
  __esModule: true,
  ...jest.requireActual("../../adapters/agent-source/invoke-support"),
  vendImportCredentials: (...a: unknown[]) => mockVend(...a),
}));

// ── trust-path: stub ONLY assumeRoleCredentials (real pure helpers) ──────
const mockAssumeRoleCredentials = jest.fn();
// The trust guard has its own suite (utils/__tests__/cross-account-trust-guard
// .test.ts); here it passes the assume straight through.
jest.mock("../../utils/cross-account-trust-guard", () => ({
  assumeInspectedCredentials: (_ctx: unknown, role: string, id: unknown) =>
    mockAssumeRoleCredentials(role, id),
}));

jest.mock("../../utils/trust-path", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/trust-path"),
  assumeRoleCredentials: (...a: unknown[]) => mockAssumeRoleCredentials(...a),
}));

// ── The org-minted external id presented on the hop ──────────────────────
const mockResolveHop = jest.fn();
jest.mock("../../utils/external-id", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/external-id"),
  resolveHopExternalId: (...a: unknown[]) => mockResolveHop(...a),
}));

// ── AWS SDK edges: signer, default credential chain, outbound HTTP, Lambda ─
const mockSign = jest.fn(async () => ({
  headers: { authorization: "AWS4-SIGNED" },
}));
const mockSignatureV4 = jest.fn(() => ({ sign: mockSign }));
jest.mock("@aws-sdk/signature-v4", () => ({ SignatureV4: mockSignatureV4 }));

const DEFAULT_CHAIN = jest.fn(async () => ({
  accessKeyId: "PLATFORM-DEFAULT",
  secretAccessKey: "platform-secret",
}));
const mockDefaultProvider = jest.fn(() => DEFAULT_CHAIN);
jest.mock("@aws-sdk/credential-provider-node", () => ({
  defaultProvider: mockDefaultProvider,
}));

const mockSafeFetch = jest.fn();
jest.mock("../../utils/url-safety", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/url-safety"),
  safeFetch: (...a: unknown[]) => mockSafeFetch(...a),
}));

const mockLambdaSend = jest.fn(async () => {
  throw new Error("stop-after-client-construction");
});
jest.mock("@aws-sdk/client-lambda", () => ({
  ...jest.requireActual("@aws-sdk/client-lambda"),
  LambdaClient: jest.fn(() => ({ send: mockLambdaSend })),
}));

import {
  handler,
  testImportedAgent,
  probeAgentCandidate,
  _resetRegistryService,
} from "../agent-import-resolver";

// ── Fixtures ────────────────────────────────────────────────────────────
const ORG = "test-org-a";
const DEPLOY_ACCOUNT = "111122223333";
const FOREIGN_ACCOUNT = "999988887777";
const CROSS_ROLE = `arn:aws:iam::${FOREIGN_ACCOUNT}:role/CitadelInvoke`;
const SAME_ROLE = `arn:aws:iam::${DEPLOY_ACCOUNT}:role/SameAccount`;
const DISCOVERY_ROLE = `arn:aws:iam::${FOREIGN_ACCOUNT}:role/CitadelDiscoveryReadOnly`;
const LAMBDA_REF = `arn:aws:lambda:us-east-1:${FOREIGN_ACCOUNT}:function:imported`;
const ASSUMED_KEY = "ASIA-ASSUMED";
const ASSUMED_SECRET = "assumed-secret-NEVER-LOG-0123456789";
const ASSUMED_TOKEN = "assumed-token-NEVER-LOG";

const architectEvent = {
  identity: { claims: { "custom:organization": ORG }, sub: "arch-1" },
};
const adminEvent = {
  identity: { claims: { "custom:role": "admin" }, sub: "admin-1" },
};

function asArchitect(): void {
  mockIsAdminFromEvent.mockReturnValue(false);
  mockHasRoleFromEvent.mockImplementation(
    (_e: unknown, role: unknown) => role === "architect",
  );
}
function asAdmin(): void {
  mockIsAdminFromEvent.mockReturnValue(true);
  mockHasRoleFromEvent.mockReturnValue(false);
}

function sigv4Input(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    invocationProtocol: "HTTP_ENDPOINT",
    invocationTarget: "https://api.example.com/agent",
    invocationAuthMode: "SIGV4",
    invocationMode: "sync",
    region: "us-east-1",
    account: FOREIGN_ACCOUNT,
    invocationRoleArn: CROSS_ROLE,
    prompt: "hello",
    ...overrides,
  };
}

function vendedOk() {
  return {
    roleArn: CROSS_ROLE,
    accessKeyId: ASSUMED_KEY,
    secretAccessKey: ASSUMED_SECRET,
    sessionToken: ASSUMED_TOKEN,
    expiresAt: "2030-01-01T00:00:00.000Z",
  };
}

function signerCredentials(): unknown {
  const cfg = (mockSignatureV4.mock.calls[0] as unknown[])[0] as {
    credentials: unknown;
  };
  return cfg.credentials;
}

function describeEvent(args: Record<string, unknown>, identity: unknown) {
  return {
    info: { fieldName: "describeAgentCandidate" },
    arguments: args,
    identity,
  };
}

const lambdaCtor = (): jest.Mock =>
  jest.requireMock("@aws-sdk/client-lambda").LambdaClient as jest.Mock;

beforeEach(() => {
  process.env.REGISTRY_ENABLED = "true";
  process.env.REGISTRY_ID = "test-registry";
  process.env.AWS_REGION = "us-east-1";
  process.env.ACCOUNT_ID = DEPLOY_ACCOUNT;
  _resetRegistryService();
  jest.clearAllMocks();
  mockExtractOrgFromEvent.mockResolvedValue(ORG);
  mockResolveHop.mockResolvedValue("ORG-ID");
  mockVend.mockReset();
  mockAssumeRoleCredentials.mockReset();
  mockSafeFetch.mockResolvedValue({
    text: async () => JSON.stringify({ output: "signed-ok" }),
  });
  asArchitect();
});

afterAll(() => {
  delete process.env.ACCOUNT_ID;
});

describe("testImportedAgent — HTTP_ENDPOINT SIGV4 signs as the assumed role", () => {
  it("non-admin + cross-account role: signs with the ASSUMED credentials, never the default chain", async () => {
    mockVend.mockResolvedValue(vendedOk());

    const res = await testImportedAgent(sigv4Input(), architectEvent);

    expect(res.ok).toBe(true);
    expect(mockVend).toHaveBeenCalledTimes(1);
    expect(mockVend.mock.calls[0][0]).toMatchObject({
      roleArn: CROSS_ROLE,
      externalId: "ORG-ID",
    });
    expect(mockSignatureV4).toHaveBeenCalledTimes(1);
    expect(signerCredentials()).toMatchObject({
      accessKeyId: ASSUMED_KEY,
      secretAccessKey: ASSUMED_SECRET,
      sessionToken: ASSUMED_TOKEN,
    });
    expect(mockDefaultProvider).not.toHaveBeenCalled();
    expect(DEFAULT_CHAIN).not.toHaveBeenCalled();
    expect(mockSafeFetch).toHaveBeenCalledTimes(1);
  });

  it("assume FAILURE is refused: ok:false, nothing signed, no default-credential call, no request sent", async () => {
    mockVend.mockRejectedValue(
      new Error("AccessDenied: not authorized to perform sts:AssumeRole"),
    );

    const res = await testImportedAgent(sigv4Input(), architectEvent);

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/assume|accessdenied/i);
    expect(mockSignatureV4).not.toHaveBeenCalled();
    expect(mockSign).not.toHaveBeenCalled();
    expect(mockDefaultProvider).not.toHaveBeenCalled();
    expect(DEFAULT_CHAIN).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it("an assume that yields NO usable credentials is refused the same way", async () => {
    mockVend.mockResolvedValue({ roleArn: CROSS_ROLE });

    const res = await testImportedAgent(sigv4Input(), architectEvent);

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/no usable credentials/i);
    expect(mockSignatureV4).not.toHaveBeenCalled();
    expect(mockDefaultProvider).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it("same-account admin with a role: assumes it and signs with the assumed credentials (CIT-608)", async () => {
    asAdmin();
    mockVend.mockResolvedValue({ ...vendedOk(), roleArn: SAME_ROLE });

    const res = await testImportedAgent(
      sigv4Input({ invocationRoleArn: SAME_ROLE, account: DEPLOY_ACCOUNT }),
      adminEvent,
    );

    expect(res.ok).toBe(true);
    expect(mockVend).toHaveBeenCalledTimes(1);
    expect(signerCredentials()).toMatchObject({ accessKeyId: ASSUMED_KEY });
    expect(mockDefaultProvider).not.toHaveBeenCalled();
  });

  it("same-account non-admin is still refused by the platform-identity gate", async () => {
    await expect(
      testImportedAgent(
        sigv4Input({ invocationRoleArn: SAME_ROLE }),
        architectEvent,
      ),
    ).rejects.toThrow(/platform identity.*admin/i);

    expect(mockSignatureV4).not.toHaveBeenCalled();
    expect(mockDefaultProvider).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });
});

describe("describeAgentCandidate — describes with the assumed role", () => {
  it("non-admin + cross-account discovery role: the control-plane client uses the ASSUMED credentials", async () => {
    mockAssumeRoleCredentials.mockResolvedValue({
      accessKeyId: ASSUMED_KEY,
      secretAccessKey: ASSUMED_SECRET,
      sessionToken: ASSUMED_TOKEN,
      expiration: new Date("2030-01-01T00:00:00.000Z"),
    });

    await expect(
      handler(
        describeEvent(
          {
            ref: LAMBDA_REF,
            discoveryRoleArn: DISCOVERY_ROLE,
          },
          architectEvent.identity,
        ),
      ),
    ).rejects.toThrow(/stop-after-client-construction/);

    expect(mockAssumeRoleCredentials).toHaveBeenCalledTimes(1);
    expect(mockAssumeRoleCredentials.mock.calls[0][1]).toBe("ORG-ID");
    expect(lambdaCtor()).toHaveBeenCalled();
    const cfg = lambdaCtor().mock.calls[0][0] as Record<string, unknown>;
    expect(cfg.credentials).toMatchObject({
      accessKeyId: ASSUMED_KEY,
      secretAccessKey: ASSUMED_SECRET,
      sessionToken: ASSUMED_TOKEN,
    });
  });

  it("assume FAILURE is refused: describe throws and no client is ever built", async () => {
    mockAssumeRoleCredentials.mockRejectedValue(new Error("AccessDenied"));

    await expect(
      handler(
        describeEvent(
          {
            ref: LAMBDA_REF,
            discoveryRoleArn: DISCOVERY_ROLE,
          },
          architectEvent.identity,
        ),
      ),
    ).rejects.toThrow(/AccessDenied/);

    expect(lambdaCtor()).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  it("same-account admin describe is unchanged: no assume, client built without credentials", async () => {
    asAdmin();

    await expect(
      handler(describeEvent({ ref: LAMBDA_REF }, adminEvent.identity)),
    ).rejects.toThrow(/stop-after-client-construction/);

    expect(mockAssumeRoleCredentials).not.toHaveBeenCalled();
    const cfg = lambdaCtor().mock.calls[0][0] as Record<string, unknown>;
    expect(cfg).not.toHaveProperty("credentials");
  });

  it("same-account non-admin describe is still refused before any client is built", async () => {
    await expect(
      handler(describeEvent({ ref: LAMBDA_REF }, architectEvent.identity)),
    ).rejects.toThrow(/platform identity.*admin/i);

    expect(lambdaCtor()).not.toHaveBeenCalled();
  });
});

describe("probeAgentCandidate — describes with the assumed role", () => {
  function probeInput(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      invocationProtocol: "LAMBDA_INVOKE",
      invocationTarget: LAMBDA_REF,
      invocationAuthMode: "IAM",
      invocationMode: "sync",
      region: "us-east-1",
      account: FOREIGN_ACCOUNT,
      invocationRoleArn: CROSS_ROLE,
      ...overrides,
    };
  }

  it("non-admin + cross-account role: the static describe client uses the ASSUMED credentials", async () => {
    mockVend.mockResolvedValue(vendedOk());

    await expect(
      probeAgentCandidate(probeInput(), architectEvent),
    ).rejects.toThrow(/stop-after-client-construction/);

    expect(mockVend).toHaveBeenCalledTimes(1);
    expect(mockVend.mock.calls[0][0]).toMatchObject({
      roleArn: CROSS_ROLE,
      externalId: "ORG-ID",
    });
    expect(lambdaCtor()).toHaveBeenCalledTimes(1);
    const cfg = lambdaCtor().mock.calls[0][0] as Record<string, unknown>;
    expect(cfg.credentials).toMatchObject({
      accessKeyId: ASSUMED_KEY,
      secretAccessKey: ASSUMED_SECRET,
      sessionToken: ASSUMED_TOKEN,
    });
    expect(mockDefaultProvider).not.toHaveBeenCalled();
  });

  it("assume FAILURE refuses the probe: no describe client is built, default chain untouched", async () => {
    mockVend.mockRejectedValue(
      new Error("AccessDenied: not authorized to perform sts:AssumeRole"),
    );

    await expect(
      probeAgentCandidate(probeInput(), architectEvent),
    ).rejects.toThrow(/assume|accessdenied/i);

    expect(lambdaCtor()).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(mockDefaultProvider).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });

  it("an assume that yields NO usable credentials refuses the probe the same way", async () => {
    mockVend.mockResolvedValue({ roleArn: CROSS_ROLE });

    await expect(
      probeAgentCandidate(probeInput(), architectEvent),
    ).rejects.toThrow(/no usable credentials/i);

    expect(lambdaCtor()).not.toHaveBeenCalled();
    expect(mockDefaultProvider).not.toHaveBeenCalled();
  });

  it("same-account admin probe is unchanged: no assume, client built without credentials", async () => {
    asAdmin();

    await expect(
      probeAgentCandidate(
        probeInput({ invocationRoleArn: SAME_ROLE, account: DEPLOY_ACCOUNT }),
        adminEvent,
      ),
    ).rejects.toThrow(/stop-after-client-construction/);

    expect(mockVend).not.toHaveBeenCalled();
    const cfg = lambdaCtor().mock.calls[0][0] as Record<string, unknown>;
    expect(cfg).not.toHaveProperty("credentials");
  });

  it("same-account non-admin probe is still refused before any client is built", async () => {
    await expect(
      probeAgentCandidate(
        probeInput({ invocationRoleArn: SAME_ROLE }),
        architectEvent,
      ),
    ).rejects.toThrow(/platform identity.*admin/i);

    expect(mockVend).not.toHaveBeenCalled();
    expect(lambdaCtor()).not.toHaveBeenCalled();
  });
});
