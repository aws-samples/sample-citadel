/**
 * CIT-478: the discovery hops present the ORGANISATION-minted STS external id.
 *
 * `discoverAgents` (SCAN), `describeAgentCandidate` and
 * `proposeAgentManifestTier3` assume an operator-supplied READ-ONLY discovery
 * role. They used to forward a tenant-chosen `discoveryExternalId`, which left
 * the confused-deputy guard CIT-406 put on invoke / attest / test open on
 * these hops. Each hop now resolves the caller organisation's id through
 * `resolveHopExternalId`. The `discoveryExternalId` arguments are gone from the
 * GraphQL schema (CIT-504), so AppSync refuses a client that sends one; the
 * resolver does not read the value, and these tests pin that a stray one is
 * never forwarded.
 *
 * Mocking: `resolveHopExternalId` is stubbed (the real one is covered in
 * utils/__tests__/external-id.test.ts).
 */

// ── Mock RegistryService (nothing is persisted by a discovery hop) ────────
jest.mock("../../services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getRegistryId: () => "test-registry",
  })),
}));

// ── Mock auth-event ───────────────────────────────────────────────────────
const mockExtractOrgFromEvent = jest.fn();
const mockIsAdminFromEvent = jest.fn(() => false);
const mockHasRoleFromEvent = jest.fn(() => false);
jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: (...args: unknown[]) => mockExtractOrgFromEvent(...args),
  isAdminFromEvent: (...args: unknown[]) => mockIsAdminFromEvent(...args),
  hasRoleFromEvent: (...args: unknown[]) => mockHasRoleFromEvent(...args),
}));

// ── Mock agent-discovery: stub resolveSourceRef + tagScanDiscover, KEEP the
//    real typed errors. ────────────────────────────────────────────────────
const mockResolveSourceRef = jest.fn();
const mockTagScanDiscover = jest.fn();
jest.mock("../../services/agent-discovery", () => {
  const actual = jest.requireActual("../../services/agent-discovery");
  return {
    __esModule: true,
    ...actual,
    resolveSourceRef: (...args: unknown[]) => mockResolveSourceRef(...args),
    tagScanDiscover: (...args: unknown[]) => mockTagScanDiscover(...args),
  };
});

// ── Mock events publish helper ────────────────────────────────────────────
jest.mock("../../utils/events", () => {
  const actual = jest.requireActual("../../utils/events");
  return {
    __esModule: true,
    ...actual,
    publishEvent: jest.fn(),
  };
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

// ── Adapter registry factory: expose adapter.describe() ───────────────────
const mockDescribe = jest.fn();
const mockResolve = jest.fn(() => ({ describe: mockDescribe }));
const mockBuildRegistry = jest.fn(() => ({ resolve: mockResolve }));
jest.mock("../../adapters/agent-source/registry-factory", () => ({
  __esModule: true,
  buildDefaultAgentSourceRegistry: (...args: unknown[]) =>
    mockBuildRegistry(...args),
}));

// ── trust-path: stub ONLY assumeRoleCredentials ───────────────────────────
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

// ── external-id: the id presented is the caller organisation's ────────────
const mockResolveHop = jest.fn();
jest.mock("../../utils/external-id", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/external-id"),
  resolveHopExternalId: (...a: unknown[]) => mockResolveHop(...a),
}));

// ── SQS (Tier-3 enqueue) ──────────────────────────────────────────────────
const mockSqsSend = jest.fn().mockResolvedValue({ MessageId: "m-1" });
jest.mock("@aws-sdk/client-sqs", () => ({
  __esModule: true,
  SQSClient: jest.fn().mockImplementation(() => ({ send: mockSqsSend })),
  SendMessageCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input })),
}));

import { handler, _resetRegistryService } from "../agent-import-resolver";

// ── Fixtures ──────────────────────────────────────────────────────────────
const ORG = "test-org-a";
const ORG_ID = "ORG-MINTED-ID";
const TARGET_ACCOUNT = "999988887777";
const DISCOVERY_ROLE = `arn:aws:iam::${TARGET_ACCOUNT}:role/CitadelDiscoveryReadOnly`;
const REF = `arn:aws:lambda:us-east-1:${TARGET_ACCOUNT}:function:imported`;
const QUEUE_URL =
  "https://sqs.us-east-1.amazonaws.com/111122223333/citadel-fabricator-queue-dev";
const TENANT_ID = "tenant-chosen-id";

const identity = { sub: "user-1" };

function event(
  fieldName: string,
  args: Record<string, unknown>,
): {
  info: { fieldName: string };
  arguments: Record<string, unknown>;
  identity: unknown;
} {
  return { info: { fieldName }, arguments: args, identity };
}

function scanEvent(extra: Record<string, unknown> = {}) {
  return event("discoverAgents", {
    input: { source: "SCAN", discoveryRoleArn: DISCOVERY_ROLE, ...extra },
  });
}

function assumedOk() {
  return {
    accessKeyId: "ASIA-DISC",
    secretAccessKey: "disc-secret-NEVER-LOG",
    sessionToken: "disc-token-NEVER-LOG",
    expiration: new Date("2030-01-01T00:00:00.000Z"),
  };
}

beforeEach(() => {
  process.env.REGISTRY_ENABLED = "true";
  process.env.REGISTRY_ID = "test-registry";
  process.env.AWS_REGION = "us-east-1";
  process.env.ACCOUNT_ID = "111122223333";
  process.env.FABRICATOR_QUEUE_URL = QUEUE_URL;
  _resetRegistryService();
  jest.clearAllMocks();
  mockIsAdminFromEvent.mockReturnValue(true);
  mockHasRoleFromEvent.mockReturnValue(false);
  mockExtractOrgFromEvent.mockResolvedValue(ORG);
  mockResolveHop.mockReset();
  mockResolveHop.mockResolvedValue(ORG_ID);
  mockResolveSourceRef.mockReturnValue({
    protocol: "LAMBDA_INVOKE",
    substrate: "lambda",
    target: REF,
  });
  mockTagScanDiscover.mockResolvedValue([]);
  mockAssumeRoleCredentials.mockReset();
  mockAssumeRoleCredentials.mockResolvedValue(assumedOk());
  mockResolve.mockReturnValue({ describe: mockDescribe });
  mockBuildRegistry.mockReturnValue({ resolve: mockResolve });
  mockDescribe.mockResolvedValue({
    name: "imported",
    description: "d",
    version: "1.0.0",
    skills: [],
    categories: [],
    inputSchema: {},
    outputSchema: {},
  });
});

afterAll(() => {
  delete process.env.ACCOUNT_ID;
});

// ===========================================================================
// discoverAgents SCAN
// ===========================================================================
describe("discoverAgents SCAN presents the organisation's external id", () => {
  it("resolves the caller organisation's id for the import-discover hop and hands it to the scan", async () => {
    await handler(scanEvent());

    expect(mockResolveHop).toHaveBeenCalledWith({
      org: ORG,
      hop: "import-discover",
    });
    expect(mockTagScanDiscover).toHaveBeenCalledTimes(1);
    expect(mockTagScanDiscover.mock.calls[0][0]).toMatchObject({
      discoveryRoleArn: DISCOVERY_ROLE,
      discoveryExternalId: ORG_ID,
    });
  });

  it("ignores a stray discoveryExternalId: the organisation's id is the one handed to the scan", async () => {
    await handler(scanEvent({ discoveryExternalId: TENANT_ID }));

    expect(mockTagScanDiscover.mock.calls[0][0].discoveryExternalId).toBe(
      ORG_ID,
    );
    expect(JSON.stringify(mockTagScanDiscover.mock.calls)).not.toContain(
      TENANT_ID,
    );
  });

  it("fails closed when the organisation's id cannot be resolved", async () => {
    mockResolveHop.mockRejectedValue(
      new Error("organization external id has not been issued yet"),
    );

    await expect(handler(scanEvent())).rejects.toThrow(/has not been issued/);
    expect(mockTagScanDiscover).not.toHaveBeenCalled();
  });

  it("passes an empty org to the resolver when the caller has none (it fails closed there)", async () => {
    mockExtractOrgFromEvent.mockResolvedValue(null);

    await handler(scanEvent());

    expect(mockResolveHop).toHaveBeenCalledWith({
      org: "",
      hop: "import-discover",
    });
  });

  it("does not resolve an id when no discovery role is supplied (same-account scan)", async () => {
    await handler(event("discoverAgents", { input: { source: "SCAN" } }));

    expect(mockResolveHop).not.toHaveBeenCalled();
    expect(mockTagScanDiscover.mock.calls[0][0].discoveryExternalId).toBe(
      undefined,
    );
  });

  it("a stray client id is not forwarded even when no role is supplied", async () => {
    await handler(
      event("discoverAgents", {
        input: { source: "SCAN", discoveryExternalId: TENANT_ID },
      }),
    );
    expect(mockResolveHop).not.toHaveBeenCalled();
    expect(mockTagScanDiscover.mock.calls[0][0].discoveryExternalId).toBe(
      undefined,
    );
  });
});

// ===========================================================================
// describeAgentCandidate
// ===========================================================================
describe("describeAgentCandidate presents the organisation's external id", () => {
  const describeEvent = (extra: Record<string, unknown> = {}) =>
    event("describeAgentCandidate", {
      ref: REF,
      discoveryRoleArn: DISCOVERY_ROLE,
      ...extra,
    });

  it("assumes the discovery role with the organisation's id for the import-describe hop", async () => {
    await handler(describeEvent());

    expect(mockResolveHop).toHaveBeenCalledWith({
      org: ORG,
      hop: "import-describe",
    });
    expect(mockAssumeRoleCredentials).toHaveBeenCalledTimes(1);
    expect(mockAssumeRoleCredentials.mock.calls[0][0]).toBe(DISCOVERY_ROLE);
    expect(mockAssumeRoleCredentials.mock.calls[0][1]).toBe(ORG_ID);
  });

  it("ignores a stray discoveryExternalId: the discovery role is assumed with the organisation's id", async () => {
    await handler(describeEvent({ discoveryExternalId: TENANT_ID }));

    expect(mockAssumeRoleCredentials).toHaveBeenCalledTimes(1);
    expect(mockAssumeRoleCredentials.mock.calls[0][1]).toBe(ORG_ID);
    expect(JSON.stringify(mockAssumeRoleCredentials.mock.calls)).not.toContain(
      TENANT_ID,
    );
  });

  it("fails closed (no assume, no describe) when the organisation's id cannot be resolved", async () => {
    mockResolveHop.mockRejectedValue(
      new Error("organization external id unavailable"),
    );

    await expect(handler(describeEvent())).rejects.toThrow(/unavailable/);
    expect(mockAssumeRoleCredentials).not.toHaveBeenCalled();
    expect(mockDescribe).not.toHaveBeenCalled();
  });

  it("does not resolve an id for a same-account describe (no role)", async () => {
    await handler(event("describeAgentCandidate", { ref: REF }));

    expect(mockResolveHop).not.toHaveBeenCalled();
    expect(mockAssumeRoleCredentials).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// proposeAgentManifestTier3
// ===========================================================================
describe("proposeAgentManifestTier3 presents the organisation's external id", () => {
  const proposeEvent = (extra: Record<string, unknown> = {}) =>
    event("proposeAgentManifestTier3", {
      ref: REF,
      discoveryRoleArn: DISCOVERY_ROLE,
      ...extra,
    });

  it("assumes the discovery role with the organisation's id for the import-propose hop", async () => {
    const res = (await handler(proposeEvent())) as { status: string };

    expect(res.status).toBe("PENDING");
    expect(mockResolveHop).toHaveBeenCalledWith({
      org: ORG,
      hop: "import-propose",
    });
    expect(mockAssumeRoleCredentials.mock.calls[0][0]).toBe(DISCOVERY_ROLE);
    expect(mockAssumeRoleCredentials.mock.calls[0][1]).toBe(ORG_ID);
    expect(mockSqsSend).toHaveBeenCalledTimes(1);
  });

  it("ignores a stray discoveryExternalId: the discovery role is assumed with the organisation's id", async () => {
    await handler(proposeEvent({ discoveryExternalId: TENANT_ID }));

    expect(mockAssumeRoleCredentials).toHaveBeenCalledTimes(1);
    expect(mockAssumeRoleCredentials.mock.calls[0][1]).toBe(ORG_ID);
    expect(JSON.stringify(mockAssumeRoleCredentials.mock.calls)).not.toContain(
      TENANT_ID,
    );
    expect(JSON.stringify(mockSqsSend.mock.calls)).not.toContain(TENANT_ID);
  });

  it("fails closed (nothing assumed or enqueued) when the organisation's id cannot be resolved", async () => {
    mockResolveHop.mockRejectedValue(
      new Error("organization external id has not been issued yet"),
    );

    await expect(handler(proposeEvent())).rejects.toThrow(
      /has not been issued/,
    );
    expect(mockAssumeRoleCredentials).not.toHaveBeenCalled();
    expect(mockSqsSend).not.toHaveBeenCalled();
  });
});
