/**
 * CIT-579 (finding f77229cd): an imported agent must not be invoked while its
 * Registry record is DRAFT / PENDING_APPROVAL / REJECTED / DEPRECATED, or while
 * its governance attestation is pending under a strict activation gate.
 *
 * Before this gate, dispatchImportedInvocation read the record's invocation
 * block and invoked straight away, so an agent that had never been approved or
 * attested was callable by anyone in the organisation, bypassing the very gate
 * that blocks its activation (agent-config-resolver enforceImportActivationGate).
 *
 * The refusal must happen BEFORE credential vending, adapter resolution and any
 * progress event, so nothing reaches the foreign agent. The legacy (non-imported)
 * path is untouched.
 */

// ── Idempotency: run the wrapped callback so the inner handler logic executes.
jest.mock("../../utils/idempotency", () => ({
  IdempotencyGuard: jest.fn().mockImplementation(() => ({
    withIdempotency: jest.fn(async (_key: string, fn: () => Promise<void>) => {
      await fn();
      return { executed: true };
    }),
  })),
}));

// ── SSM (legacy getAgentConfig) ─────────────────────────────────────────────
const mockSsmSend = jest.fn();
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn(() => ({ send: mockSsmSend })),
  GetParameterCommand: jest.fn((input: unknown) => ({
    __cmd: "GetParameter",
    input,
  })),
}));

// ── DynamoDB doc client (storeAgentResponse) ────────────────────────────────
const mockDynamoSend = jest.fn();
jest.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));
jest.mock("@aws-sdk/lib-dynamodb", () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDynamoSend })) },
  PutCommand: jest.fn((input: unknown) => ({ __cmd: "Put", input })),
  GetCommand: jest.fn((input: unknown) => ({ __cmd: "Get", input })),
}));

// ── SigV4 + Sha256 + credentials (AppSync trigger + HTTP adapter) ───────────
const mockSign = jest.fn(async (req: unknown) => req);
jest.mock("@aws-sdk/signature-v4", () => ({
  SignatureV4: jest.fn(() => ({ sign: mockSign })),
}));
jest.mock("@aws-crypto/sha256-js", () => ({ Sha256: jest.fn() }));
jest.mock("@aws-sdk/credential-provider-node", () => ({
  defaultProvider: jest.fn(() => async () => ({
    accessKeyId: "AK",
    secretAccessKey: "SK",
  })),
}));

// ── AgentCore runtime (legacy invoke + AGENTCORE_RUNTIME adapter) ───────────
const mockAgentCoreSend = jest.fn();
jest.mock("@aws-sdk/client-bedrock-agentcore", () => ({
  BedrockAgentCoreClient: jest.fn(() => ({ send: mockAgentCoreSend })),
  InvokeAgentRuntimeCommand: jest.fn((input: unknown) => ({
    __cmd: "InvokeAgentRuntime",
    input,
  })),
}));

// ── Lambda (LAMBDA_INVOKE adapter) ──────────────────────────────────────────
const mockLambdaSend = jest.fn();
jest.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: jest.fn(() => ({ send: mockLambdaSend })),
  InvokeCommand: jest.fn((input: unknown) => ({ __cmd: "Invoke", input })),
}));

// ── RegistryService (invocation-block lookup) ───────────────────────────────
const mockGetResource = jest.fn();
jest.mock("../../services/registry-service", () => ({
  RegistryRecordStatusValues: {
    DRAFT: "DRAFT",
    PENDING_APPROVAL: "PENDING_APPROVAL",
    APPROVED: "APPROVED",
    REJECTED: "REJECTED",
    DEPRECATED: "DEPRECATED",
  },
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    // Mirror the real merge-with-defaults behaviour closely enough for dispatch.
    deserializeCustomMetadata: (
      json: string | null | undefined,
      defaults: unknown,
    ) => ({
      ...(defaults as Record<string, unknown>),
      ...(json ? JSON.parse(json) : {}),
    }),
  })),
}));

// ── safeFetch: bridge to global.fetch so existing stubs still work ──────────
jest.mock("../../utils/url-safety", () => {
  const actual = jest.requireActual("../../utils/url-safety");
  return {
    ...actual,
    safeFetch: async (url: string, init: Record<string, unknown> = {}) => {
      const res = await global.fetch(url, init as RequestInit);
      return {
        ok: res.ok,
        status: res.status,
        statusText: String(res.status),
        headers: {},
        text: async () => res.text(),
        json: async () => res.json(),
      };
    },
  };
});

// ── Governance mode + telemetry seams used by the shared activation gate ────
const mockGetGovernanceEnforce = jest.fn();
const mockResolveModeForOrg = jest.fn();
jest.mock("../../utils/governance-flag", () => ({
  ...jest.requireActual("../../utils/governance-flag"),
  getGovernanceEnforce: (...args: unknown[]) =>
    mockGetGovernanceEnforce(...args),
  resolveEnforcementModeForOrgName: (...args: unknown[]) =>
    mockResolveModeForOrg(...args),
}));
const mockPublishEvent = jest.fn();
jest.mock("../../utils/events", () => ({
  ...jest.requireActual("../../utils/events"),
  publishEvent: (...args: unknown[]) => mockPublishEvent(...args),
}));
const mockEmitMetrics = jest.fn();
jest.mock("../../utils/emf", () => ({
  emitMetrics: (...args: unknown[]) => mockEmitMetrics(...args),
}));

const SSM_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/legacy-agent";

type Handler = typeof import("../agent-message-handler").handler;
let handler: Handler;
let resetCaches: () => void;

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function makeEvent(
  invocationAgentId = "agent-1",
  metadata?: Record<string, unknown>,
) {
  return {
    id: "evt-1",
    detail: {
      projectId: "proj-1",
      agentId: invocationAgentId,
      message: "hi agent",
      messageId: "msg-1",
      userId: "user-1",
      timestamp: "2026-06-26T00:00:00.000Z",
      ...(metadata ? { metadata } : {}),
    },
  } as unknown as Parameters<Handler>[0];
}

// The project row served by the Dynamo mock below belongs to PROJECT_ORG.
const PROJECT_ORG = "test-org";

function recordWithInvocation(
  invocation: Record<string, unknown> | undefined,
  orgId: string | null = PROJECT_ORG,
  opts: {
    status?: string | null;
    attestation?: "pending" | "attested" | null;
  } = {},
) {
  const meta: Record<string, unknown> = {
    manifest: {},
    categories: [],
    icon: "",
    state: "active",
  };
  if (orgId !== null) meta.orgId = orgId;
  if (invocation) meta.invocation = invocation;
  if (opts.attestation) {
    meta.governanceAttestation = {
      status: opts.attestation,
      enforcementMode: "strict",
      authorityRequested: true,
      requestedAt: "2026-06-26T00:00:00.000Z",
    };
  }
  return {
    recordId: "rec-1",
    name: "agent-1",
    ...(opts.status === null ? {} : { status: opts.status ?? "APPROVED" }),
    customDescriptorContent: JSON.stringify(meta),
  };
}

beforeAll(async () => {
  process.env.CONVERSATIONS_TABLE = "conv-table";
  process.env.APPSYNC_ENDPOINT =
    "https://example.appsync-api.us-east-1.amazonaws.com/graphql";
  process.env.IDEMPOTENCY_TABLE = "idem-table";
  process.env.PROJECTS_TABLE = "projects-table";
  process.env.AWS_REGION = "us-east-1";
  process.env.ENVIRONMENT = "dev";
  const mod = await import("../agent-message-handler");
  handler = mod.handler;
  resetCaches = mod._resetCaches;
});

beforeEach(() => {
  jest.clearAllMocks();
  // These tests model a record with no vended credentials and no platform-target
  // approval. That is refused by default, so opt into the grace period.
  process.env.IMPORT_INVOKE_LEGACY_CUTOFF = "2099-01-01T00:00:00Z";
  delete process.env.IMPORT_ENABLED;
  process.env.REGISTRY_ID = "reg-1";
  resetCaches();

  // global fetch serves BOTH the HTTP adapter and the AppSync trigger.
  (global as unknown as { fetch: jest.Mock }).fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: { publishConversationMessage: { id: "x" } } }),
    text: async () => JSON.stringify({ output: "http-out" }),
  }));

  mockSsmSend.mockResolvedValue({
    Parameter: {
      Value: JSON.stringify({ agentRuntimeArn: SSM_ARN, region: "us-east-1" }),
    },
  });
  mockAgentCoreSend.mockResolvedValue({
    contentType: "application/json",
    response: {
      transformToByteArray: async () =>
        enc(JSON.stringify({ response: "legacy-out" })),
    },
  });
  mockLambdaSend.mockResolvedValue({
    StatusCode: 200,
    Payload: enc(JSON.stringify({ output: "lambda-out" })),
  });
  mockDynamoSend.mockImplementation(async (cmd: unknown) => {
    const c = cmd as {
      __cmd?: string;
      input?: { ProjectionExpression?: string };
    };
    if (c.__cmd === "Get" && c.input?.ProjectionExpression === "organization") {
      return { Item: { organization: "test-org" } };
    }
    return {};
  });
  mockGetResource.mockResolvedValue(null);
  mockGetGovernanceEnforce.mockResolvedValue("strict");
  mockResolveModeForOrg.mockResolvedValue("strict");
  mockPublishEvent.mockResolvedValue(undefined);
  process.env.IMPORT_ENABLED = "true";
});

const LAMBDA_TARGET =
  "arn:aws:lambda:us-east-1:123456789012:function:imported-agent";
const LAMBDA_INVOCATION = {
  protocol: "LAMBDA_INVOKE",
  target: LAMBDA_TARGET,
  auth: { mode: "NONE" },
  mode: "sync",
};

/** Text of every message the handler stored for the user. */
function storedMessages(): string[] {
  return mockDynamoSend.mock.calls
    .map(
      (c) =>
        c[0] as { __cmd?: string; input?: { Item?: { message?: string } } },
    )
    .filter((c) => c.__cmd === "Put")
    .map((c) => c.input?.Item?.message ?? "");
}

function refusalMetrics(): Array<Record<string, unknown>> {
  return mockEmitMetrics.mock.calls
    .map(
      (c) =>
        c[0] as {
          metrics: { name: string }[];
          dimensions?: Record<string, string>;
        },
    )
    .filter((o) =>
      o.metrics.some((m) => m.name === "ImportedAgentDispatchRefused"),
    )
    .map((o) => o.dimensions ?? {});
}

function expectNothingReachedTheForeignAgent() {
  expect(mockLambdaSend).not.toHaveBeenCalled();
  expect(mockAgentCoreSend).not.toHaveBeenCalled();
  expect(mockSsmSend).not.toHaveBeenCalled();
  expect(
    mockFetch().mock.calls.map((c: unknown[]) => String(c[0])),
  ).not.toContain(LAMBDA_TARGET);
}

const mockFetch = () => (global as unknown as { fetch: jest.Mock }).fetch;

describe("record lifecycle: only an APPROVED imported agent is invoked", () => {
  it.each(["DRAFT", "PENDING_APPROVAL", "REJECTED", "DEPRECATED"])(
    "refuses a %s record, tells the user why, and invokes nothing",
    async (status) => {
      mockGetResource.mockResolvedValue(
        recordWithInvocation(LAMBDA_INVOCATION, PROJECT_ORG, { status }),
      );

      await handler(makeEvent());

      expectNothingReachedTheForeignAgent();
      const shown = storedMessages().join("\n");
      expect(shown).toContain("agent-1");
      expect(shown).toContain("not approved");
      expect(shown).toContain(status);
      expect(refusalMetrics()).toEqual([
        expect.objectContaining({ Reason: "not_approved" }),
      ]);
    },
  );

  it("refuses a record whose status is missing (fail closed)", async () => {
    mockGetResource.mockResolvedValue(
      recordWithInvocation(LAMBDA_INVOCATION, PROJECT_ORG, { status: null }),
    );

    await handler(makeEvent());

    expectNothingReachedTheForeignAgent();
    expect(refusalMetrics()).toHaveLength(1);
  });

  it("does not consult the governance mode for a non-approved record", async () => {
    mockGetResource.mockResolvedValue(
      recordWithInvocation(LAMBDA_INVOCATION, PROJECT_ORG, {
        status: "DRAFT",
        attestation: "pending",
      }),
    );

    await handler(makeEvent());

    expect(mockGetGovernanceEnforce).not.toHaveBeenCalled();
    expect(mockResolveModeForOrg).not.toHaveBeenCalled();
  });

  it("invokes an APPROVED, attested record and emits no refusal metric", async () => {
    mockGetResource.mockResolvedValue(
      recordWithInvocation(LAMBDA_INVOCATION, PROJECT_ORG, {
        attestation: "attested",
      }),
    );

    await handler(makeEvent());

    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
    expect(refusalMetrics()).toEqual([]);
    expect(mockPublishEvent).not.toHaveBeenCalled();
  });

  it("invokes an APPROVED record that carries no attestation block (gate not applicable)", async () => {
    mockGetResource.mockResolvedValue(recordWithInvocation(LAMBDA_INVOCATION));

    await handler(makeEvent());

    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
    expect(mockGetGovernanceEnforce).not.toHaveBeenCalled();
  });

  it("leaves a legacy (no invocation block) record on the legacy path whatever its status", async () => {
    mockGetResource.mockResolvedValue(
      recordWithInvocation(undefined, PROJECT_ORG, { status: "DRAFT" }),
    );

    await handler(makeEvent());

    expect(mockAgentCoreSend).toHaveBeenCalledTimes(1);
    expect(refusalMetrics()).toEqual([]);
  });

  it("reports another organisation's record as an org mismatch, not as its status", async () => {
    mockGetResource.mockResolvedValue(
      recordWithInvocation(LAMBDA_INVOCATION, "other-org", { status: "DRAFT" }),
    );

    await handler(makeEvent());

    expectNothingReachedTheForeignAgent();
    const shown = storedMessages().join("\n");
    expect(shown).toContain("not available to this project");
    expect(shown).not.toContain("DRAFT");
    expect(refusalMetrics()).toEqual([]);
  });
});

describe("governance attestation: the activation gate, applied at dispatch", () => {
  const pendingApproved = () =>
    recordWithInvocation(LAMBDA_INVOCATION, PROJECT_ORG, {
      attestation: "pending",
    });

  it("refuses an unattested import under strict and says why", async () => {
    mockGetResource.mockResolvedValue(pendingApproved());
    mockResolveModeForOrg.mockResolvedValue("strict");

    await handler(makeEvent());

    expectNothingReachedTheForeignAgent();
    const shown = storedMessages().join("\n");
    expect(shown).toContain("attestation");
    expect(shown).toContain("agent-1");
    expect(refusalMetrics()).toEqual([
      expect.objectContaining({ Reason: "attestation_pending" }),
    ]);
  });

  it("resolves the mode for the record's own organisation, like activation does", async () => {
    mockGetResource.mockResolvedValue(pendingApproved());

    await handler(makeEvent());

    expect(mockResolveModeForOrg).toHaveBeenCalledWith(PROJECT_ORG, "dev");
  });

  it.each(["shadow", "permissive"])(
    "invokes an unattested import under %s, counts it as would-block, and publishes no event",
    async (mode) => {
      mockGetResource.mockResolvedValue(pendingApproved());
      mockResolveModeForOrg.mockResolvedValue(mode);

      await handler(makeEvent());

      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      expect(refusalMetrics()).toEqual([]);
      const wouldBlock = mockEmitMetrics.mock.calls
        .map(
          (c) =>
            c[0] as {
              metrics: { name: string }[];
              dimensions?: Record<string, string>;
            },
        )
        .filter((o) =>
          o.metrics.some((m) => m.name === "ImportedAgentDispatchWouldBlock"),
        )
        .map((o) => o.dimensions);
      expect(wouldBlock).toEqual([expect.objectContaining({ Mode: mode })]);
      // The handler has no event bus wiring; it must not depend on one.
      expect(mockPublishEvent).not.toHaveBeenCalled();
    },
  );
});
