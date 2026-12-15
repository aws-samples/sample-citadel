/**
 * CIT-218: the message handler invokes an administrator-approved
 * platform-account import under the record's own `citadel-imp-<id>` role.
 *
 * The handler's own identity holds no invoke grant for imports. A record with a
 * valid platform-target approval assumes its role and the adapter runs under
 * those credentials; a failed assume fails the invoke and never falls back to
 * the handler identity. A record without the approval (a cross-account role,
 * or a legacy record inside the grace period) never calls the role path.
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

// ── SigV4 + Sha256 + credentials (AppSync trigger) ──────────────────────────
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

// ── AgentCore runtime (legacy invoke) ───────────────────────────────────────
const mockAgentCoreSend = jest.fn();
jest.mock("@aws-sdk/client-bedrock-agentcore", () => ({
  BedrockAgentCoreClient: jest.fn(() => ({ send: mockAgentCoreSend })),
  InvokeAgentRuntimeCommand: jest.fn((input: unknown) => ({
    __cmd: "InvokeAgentRuntime",
    input,
  })),
}));

// ── Lambda (LAMBDA_INVOKE adapter) — capture the constructed client config ──
const mockLambdaSend = jest.fn();
jest.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: jest.fn(() => ({ send: mockLambdaSend })),
  InvokeCommand: jest.fn((input: unknown) => ({ __cmd: "Invoke", input })),
}));

// ── RegistryService (invocation-block lookup) ───────────────────────────────
const mockGetResource = jest.fn();
jest.mock("../../services/registry-service", () => ({
  // The dispatch gate (CIT-579) compares the record status with this constant.
  RegistryRecordStatusValues: { APPROVED: "APPROVED" },
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: mockGetResource,
    deserializeCustomMetadata: (
      json: string | null | undefined,
      defaults: unknown,
    ) => ({
      ...(defaults as Record<string, unknown>),
      ...(json ? JSON.parse(json) : {}),
    }),
  })),
}));

// ── invoke-support: stub ONLY vendImportCredentials (keep real helpers) ─────
const mockVend = jest.fn();
jest.mock("../../adapters/agent-source/invoke-support", () => {
  const actual = jest.requireActual(
    "../../adapters/agent-source/invoke-support",
  );
  return { ...actual, vendImportCredentials: mockVend };
});

// ── import-invoke-role: stub ONLY the assume (keep the real predicates) ─────
const mockVendRole = jest.fn();
jest.mock("../../utils/import-invoke-role", () => ({
  ...jest.requireActual("../../utils/import-invoke-role"),
  vendImportInvokeCredentials: (...a: unknown[]) => mockVendRole(...a),
}));

// Stored external ids are resolved from Secrets Manager via credential-manager.
const mockGetAgentInvocationSecret = jest.fn();
jest.mock("../../utils/credential-manager", () => ({
  __esModule: true,
  getAgentInvocationSecret: (...a: unknown[]) =>
    mockGetAgentInvocationSecret(...a),
}));

// The id presented on the hop is the record organisation's, minted by the
// platform; a record that predates that keeps its stored id (legacy rule).
const mockResolveHop = jest.fn();
jest.mock("../../utils/external-id", () => ({
  __esModule: true,
  ...jest.requireActual("../../utils/external-id"),
  resolveHopExternalId: (...a: unknown[]) => mockResolveHop(...a),
}));

const DEPLOY_ACCOUNT = "111122223333";
const FOREIGN_ACCOUNT = "999988887777";
const CROSS_ROLE = `arn:aws:iam::${FOREIGN_ACCOUNT}:role/CitadelInvoke`;

type Handler = typeof import("../agent-message-handler").handler;
let handler: Handler;
let resetCaches: () => void;

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

const lambdaCtor = (): jest.Mock =>
  jest.requireMock("@aws-sdk/client-lambda").LambdaClient as jest.Mock;

function makeEvent() {
  return {
    id: "evt-1",
    detail: {
      projectId: "proj-1",
      agentId: "agent-1",
      message: "hi agent",
      messageId: "msg-1",
      userId: "user-1",
      timestamp: "2026-06-28T00:00:00.000Z",
    },
  } as unknown as Parameters<Handler>[0];
}

function recordWithInvocation(invocation: Record<string, unknown> | undefined) {
  const meta: Record<string, unknown> = {
    manifest: {},
    categories: [],
    icon: "",
    state: "active",
    // Same org as the project row served by the Dynamo mock below.
    orgId: "test-org",
  };
  if (invocation) meta.invocation = invocation;
  return {
    recordId: "rec-1",
    name: "agent-1",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify(meta),
  };
}

const storedAgentResponse = (): string | undefined => {
  const puts = mockDynamoSend.mock.calls
    .map(
      (c) =>
        c[0] as {
          input?: { Item?: { message?: string; messageType?: string } };
        },
    )
    .filter((c) => c.input?.Item?.messageType === "AGENT_RESPONSE");
  return puts.length ? puts[puts.length - 1].input?.Item?.message : undefined;
};

beforeAll(async () => {
  process.env.CONVERSATIONS_TABLE = "conv-table";
  process.env.APPSYNC_ENDPOINT =
    "https://example.appsync-api.us-east-1.amazonaws.com/graphql";
  process.env.IDEMPOTENCY_TABLE = "idem-table";
  process.env.PROJECTS_TABLE = "projects-table";
  process.env.AWS_REGION = "us-east-1";
  process.env.ENVIRONMENT = "dev";
  process.env.ACCOUNT_ID = DEPLOY_ACCOUNT;
  const mod = await import("../agent-message-handler");
  handler = mod.handler;
  resetCaches = mod._resetCaches;
});

afterAll(() => {
  delete process.env.ACCOUNT_ID;
});

beforeEach(() => {
  jest.clearAllMocks();
  // These tests model a record with no vended credentials and no platform-target
  // approval. That is refused by default, so opt into the grace period.
  process.env.IMPORT_INVOKE_LEGACY_CUTOFF = "2099-01-01T00:00:00Z";
  process.env.IMPORT_ENABLED = "true";
  process.env.REGISTRY_ID = "reg-1";
  process.env.ACCOUNT_ID = DEPLOY_ACCOUNT;
  resetCaches();

  (global as unknown as { fetch: jest.Mock }).fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: { publishConversationMessage: { id: "x" } } }),
    text: async () => JSON.stringify({ output: "http-out" }),
  }));

  mockSsmSend.mockResolvedValue({
    Parameter: {
      Value: JSON.stringify({
        agentRuntimeArn:
          "arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/legacy",
        region: "us-east-1",
      }),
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
  mockVend.mockReset();
  mockResolveHop.mockReset();
  mockResolveHop.mockImplementation(
    async (a: { legacyId?: string }) => a.legacyId ?? "ORG-ID",
  );
});

const RUNTIME_TARGET = `arn:aws:lambda:us-east-1:${DEPLOY_ACCOUNT}:function:imported`;
const ROLE_CREDENTIALS = {
  accessKeyId: "ASIA-ROLE",
  secretAccessKey: "role-secret-NEVER-LOG",
  sessionToken: "role-token",
};

const approvedInvocation = {
  protocol: "LAMBDA_INVOKE",
  target: RUNTIME_TARGET,
  auth: { mode: "NONE" },
  mode: "sync",
  region: "us-east-1",
  platformTargetApproval: {
    target: RUNTIME_TARGET,
    approvedBy: "admin-1",
    approvedAt: "2026-12-14T00:00:00.000Z",
  },
};

describe("platform-account import invoked under its own role (CIT-218)", () => {
  beforeEach(() => {
    mockVendRole.mockReset();
    mockVendRole.mockResolvedValue({ ...ROLE_CREDENTIALS });
  });

  it("assumes the record's role and the protocol invoke uses those credentials", async () => {
    mockGetResource.mockResolvedValue(recordWithInvocation(approvedInvocation));

    await handler(makeEvent());

    expect(mockVendRole).toHaveBeenCalledTimes(1);
    expect(mockVendRole.mock.calls[0][1]).toBe("agent-1");
    expect(mockVendRole.mock.calls[0][2]).toMatchObject({
      accountId: DEPLOY_ACCOUNT,
    });
    const cfg = lambdaCtor().mock.calls[0][0] as {
      credentials?: Record<string, unknown>;
    };
    expect(cfg.credentials).toMatchObject(ROLE_CREDENTIALS);
    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
    expect(mockVend).not.toHaveBeenCalled();
    expect(mockSsmSend).not.toHaveBeenCalled();
  });

  it("the invoke is not a legacy platform-identity invoke: no grace period is needed", async () => {
    delete process.env.IMPORT_INVOKE_LEGACY_CUTOFF;
    mockGetResource.mockResolvedValue(recordWithInvocation(approvedInvocation));

    await handler(makeEvent());

    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
  });

  it("FAILS the invoke when the role cannot be assumed: no invoke, no fall back to the handler identity", async () => {
    const errorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    mockVendRole.mockRejectedValue(new Error("AccessDenied: sts:AssumeRole"));
    mockGetResource.mockResolvedValue(recordWithInvocation(approvedInvocation));

    await handler(makeEvent());

    expect(mockVendRole).toHaveBeenCalledTimes(1);
    expect(lambdaCtor()).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(mockSsmSend).not.toHaveBeenCalled();
    expect(mockAgentCoreSend).not.toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((c) => JSON.stringify(c)).join("\n");
    expect(logged.toLowerCase()).toContain("not falling back");
    expect(storedAgentResponse()).toContain("Invoke-role assume failed");
    errorSpy.mockRestore();
  });

  it("an approval that names another target does not earn the role: the record is refused, and no role is assumed", async () => {
    const errorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    delete process.env.IMPORT_INVOKE_LEGACY_CUTOFF;
    mockGetResource.mockResolvedValue(
      recordWithInvocation({
        ...approvedInvocation,
        platformTargetApproval: {
          ...approvedInvocation.platformTargetApproval,
          target: `arn:aws:lambda:us-east-1:${DEPLOY_ACCOUNT}:function:other`,
        },
      }),
    );

    await handler(makeEvent());

    expect(mockVendRole).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("a record without an approval does not use the role path (legacy grace period unchanged)", async () => {
    const { platformTargetApproval: _drop, ...bare } = approvedInvocation;
    mockGetResource.mockResolvedValue(recordWithInvocation(bare));

    await handler(makeEvent());

    expect(mockVendRole).not.toHaveBeenCalled();
    expect(mockLambdaSend).toHaveBeenCalledTimes(1);
  });

  it("a cross-account record assumes the customer's role, not a platform role", async () => {
    mockVend.mockResolvedValue({
      roleArn: CROSS_ROLE,
      accessKeyId: "ASIA-ASSUMED",
      secretAccessKey: "s",
      sessionToken: "t",
    });
    mockGetResource.mockResolvedValue(
      recordWithInvocation({
        protocol: "LAMBDA_INVOKE",
        target: `arn:aws:lambda:us-east-1:${FOREIGN_ACCOUNT}:function:imported`,
        auth: { mode: "NONE" },
        mode: "sync",
        region: "us-east-1",
        roleArn: CROSS_ROLE,
        externalId: "ext-1",
        account: FOREIGN_ACCOUNT,
      }),
    );

    await handler(makeEvent());

    expect(mockVend).toHaveBeenCalledTimes(1);
    expect(mockVendRole).not.toHaveBeenCalled();
  });

  it("NEVER logs the role's credentials", async () => {
    const spies = (["log", "warn", "error"] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation(() => undefined),
    );
    mockGetResource.mockResolvedValue(recordWithInvocation(approvedInvocation));

    await handler(makeEvent());

    const all = spies
      .flatMap((s) => s.mock.calls)
      .map((c) => JSON.stringify(c))
      .join("\n");
    expect(all).not.toContain(ROLE_CREDENTIALS.secretAccessKey);
    expect(all).not.toContain(ROLE_CREDENTIALS.sessionToken);
    spies.forEach((s) => s.mockRestore());
  });
});
