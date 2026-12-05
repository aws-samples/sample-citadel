/**
 * Tests for agent-credential-vender model-catalog integration.
 *
 * Verifies the vender reads MODEL_CATALOG_TABLE to compute inference-profile
 * ARNs and passes them as modelResources to computeAgentPolicies, and that
 * every declared model must be an enabled catalog entry (CIT-626: fail
 * closed on a missing, disabled, wildcard, unset-table or unreadable catalog;
 * caller-supplied modelResources are never honoured).
 */

const mockGetAccountContext = jest.fn();
const mockEnsureRole = jest.fn();
const mockAssumeScopedRole = jest.fn();
const mockDynamoSend = jest.fn();

jest.mock("../../utils/policy-manager", () => {
  const MockPolicyManager = jest.fn().mockImplementation(() => ({
    getAccountContext: mockGetAccountContext,
    ensureRole: mockEnsureRole,
    assumeScopedRole: mockAssumeScopedRole,
  }));
  (
    MockPolicyManager as unknown as {
      getRoleName: (id: string, scope: string) => string;
    }
  ).getRoleName = (id: string, scope: string) => {
    const prefixes: Record<string, string> = {
      datastore: "citadel-ds-",
      integration: "citadel-int-",
      agent: "citadel-agent-",
    };
    return `${prefixes[scope] || "citadel-ds-"}${id}`;
  };
  (
    MockPolicyManager as unknown as {
      buildPolicyDocument: (
        policies: Array<{ actions: string[]; resources: string[] }>,
      ) => unknown;
    }
  ).buildPolicyDocument = (
    policies: Array<{ actions: string[]; resources: string[] }>,
  ) => ({
    Version: "2012-10-17",
    Statement: policies.map((p) => ({
      Effect: "Allow",
      Action: p.actions,
      Resource: p.resources,
    })),
  });
  return { PolicyManager: MockPolicyManager };
});

jest.mock("@aws-sdk/lib-dynamodb", () => {
  const actual = jest.requireActual("@aws-sdk/lib-dynamodb");
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({ send: mockDynamoSend })),
    },
  };
});

process.env.AGENT_CONFIG_TABLE = "agent-config-table";
process.env.DATASTORES_TABLE = "datastores-table";
process.env.INTEGRATIONS_TABLE = "integrations-table";
process.env.MODEL_CATALOG_TABLE = "model-catalog-table";

import { handler } from "../agent-credential-vender";

const ORG = "org-test";
const ACCOUNT_ID = "123456789012";
const REGION = "us-west-2";

describe("agent-credential-vender model-catalog integration", () => {
  beforeEach(() => {
    mockGetAccountContext.mockClear();
    mockEnsureRole.mockClear();
    mockAssumeScopedRole.mockClear();
    mockDynamoSend.mockClear();

    mockGetAccountContext.mockResolvedValue({
      accountId: ACCOUNT_ID,
      region: REGION,
    });
    mockEnsureRole.mockResolvedValue(undefined);
    mockAssumeScopedRole.mockResolvedValue({
      accessKeyId: "AKIA_SCOPED",
      secretAccessKey: "SECRET_SCOPED",
      sessionToken: "TOKEN_SCOPED",
    });
  });

  const SONNET = "anthropic.claude-sonnet-4-20250514-v1:0";
  const SONNET_KEY = "anthropic-claude-sonnet-4-20250514-v1-0";

  function catalogEntry(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      modelKey: SONNET_KEY,
      baseModelId: SONNET,
      status: "enabled",
      regionProfiles: {
        us: `us.${SONNET}`,
        eu: `eu.${SONNET}`,
      },
      ...overrides,
    };
  }

  /** Catalog lookups resolve by modelKey; `catalog` maps key -> item or Error. */
  function setupDynamoMock(
    catalog: Record<string, Record<string, unknown> | Error | undefined>,
  ): void {
    mockDynamoSend.mockImplementation((command: unknown) => {
      const input =
        (command as { input?: Record<string, unknown> }).input || {};
      const tableName = input.TableName as string | undefined;

      if (tableName === "agent-config-table") {
        return Promise.resolve({
          Item: {
            agentId: (input.Key as { agentId: string }).agentId,
            orgId: ORG,
          },
        });
      }
      if (tableName === "model-catalog-table") {
        const key = (input.Key as { modelKey: string }).modelKey;
        const entry = catalog[key];
        if (entry instanceof Error) return Promise.reject(entry);
        return Promise.resolve({ Item: entry });
      }
      return Promise.resolve({});
    });
  }

  function modelPolicyOf(): { actions: string[]; resources: string[] } {
    const policies = mockEnsureRole.mock.calls[0][1];
    return policies.find((p: { actions: string[] }) =>
      p.actions.includes("bedrock:InvokeModel"),
    );
  }

  test("uses inference-profile ARNs from model catalog when available", async () => {
    setupDynamoMock({ [SONNET_KEY]: catalogEntry() });

    const result = await handler({
      agentId: "agent-1",
      org: ORG,
      requiredPermissions: { models: [SONNET] },
    });

    expect(result.error).toBeUndefined();
    expect(mockEnsureRole).toHaveBeenCalledTimes(1);
    const modelPolicy = modelPolicyOf();
    expect(modelPolicy).toBeDefined();
    expect(modelPolicy.resources).toContainEqual(
      `arn:aws:bedrock:${REGION}::foundation-model/${SONNET}`,
    );
    expect(modelPolicy.resources).toContainEqual(
      `arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:inference-profile/us.${SONNET}`,
    );
    expect(modelPolicy.resources).toContainEqual(
      `arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:inference-profile/eu.${SONNET}`,
    );
  });

  test("an enabled model with no region profiles yields only its catalog foundation-model ARN", async () => {
    setupDynamoMock({ [SONNET_KEY]: catalogEntry({ regionProfiles: {} }) });

    const result = await handler({
      agentId: "agent-1",
      org: ORG,
      requiredPermissions: { models: [SONNET] },
    });

    expect(result.error).toBeUndefined();
    expect(modelPolicyOf().resources).toEqual([
      `arn:aws:bedrock:${REGION}::foundation-model/${SONNET}`,
    ]);
  });

  test("an enabled model yields only catalog ARNs", async () => {
    setupDynamoMock({ [SONNET_KEY]: catalogEntry() });

    await handler({
      agentId: "agent-1",
      org: ORG,
      requiredPermissions: { models: [SONNET] },
    });

    expect(modelPolicyOf().resources.sort()).toEqual(
      [
        `arn:aws:bedrock:${REGION}::foundation-model/${SONNET}`,
        `arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:inference-profile/us.${SONNET}`,
        `arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:inference-profile/eu.${SONNET}`,
      ].sort(),
    );
  });

  test("caller-supplied modelResources are ignored", async () => {
    setupDynamoMock({ [SONNET_KEY]: catalogEntry() });

    const result = await handler({
      agentId: "agent-1",
      org: ORG,
      requiredPermissions: {
        models: [SONNET],
        modelResources: ["arn:aws:bedrock:*::foundation-model/*"],
      },
    });

    expect(result.error).toBeUndefined();
    const resources = modelPolicyOf().resources;
    expect(resources).not.toContain("arn:aws:bedrock:*::foundation-model/*");
    expect(resources.every((r: string) => !r.includes("*"))).toBe(true);
  });

  test("caller-supplied modelResources never widen a vend whose model is not enabled", async () => {
    setupDynamoMock({ [SONNET_KEY]: catalogEntry({ status: "discovered" }) });

    const result = await handler({
      agentId: "agent-1",
      org: ORG,
      requiredPermissions: {
        models: [SONNET],
        modelResources: ["arn:aws:bedrock:*::foundation-model/*"],
      },
    });

    expect(result.credentials).toBeNull();
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });

  test.each([
    ["a bare wildcard", "*"],
    ["a trailing wildcard", "anthropic.*"],
    ["a single-char wildcard", "anthropic.claude-?"],
    ["an ARN", "arn:aws:bedrock:us-west-2::foundation-model/anything"],
    ["a path-like id", "anthropic/claude"],
    ["an empty id", ""],
    ["a non-string id", 42 as unknown as string],
  ])("refuses %s as a model id without a catalog read", async (_label, id) => {
    setupDynamoMock({});

    const result = await handler({
      agentId: "agent-1",
      org: ORG,
      requiredPermissions: { models: [id] },
    });

    expect(result.credentials).toBeNull();
    expect(result.error).toMatch(/invalid model id/i);
    expect(result.retryable).toBeUndefined();
    expect(mockEnsureRole).not.toHaveBeenCalled();
    const catalogReads = mockDynamoSend.mock.calls.filter(
      ([cmd]) =>
        (cmd as { input?: { TableName?: string } }).input?.TableName ===
        "model-catalog-table",
    );
    expect(catalogReads).toHaveLength(0);
  });

  test("a disabled catalog model is refused with MODEL_NOT_ENABLED", async () => {
    setupDynamoMock({ [SONNET_KEY]: catalogEntry({ status: "disabled" }) });

    const result = await handler({
      agentId: "agent-1",
      org: ORG,
      requiredPermissions: { models: [SONNET] },
    });

    expect(result.credentials).toBeNull();
    expect(result.error).toContain("MODEL_NOT_ENABLED");
    expect(result.retryable).toBeUndefined();
    expect(mockEnsureRole).not.toHaveBeenCalled();
    expect(mockAssumeScopedRole).not.toHaveBeenCalled();
  });

  test("a catalog entry with no status is refused with MODEL_NOT_ENABLED", async () => {
    setupDynamoMock({ [SONNET_KEY]: catalogEntry({ status: undefined }) });

    const result = await handler({
      agentId: "agent-1",
      org: ORG,
      requiredPermissions: { models: [SONNET] },
    });

    expect(result.credentials).toBeNull();
    expect(result.error).toContain("MODEL_NOT_ENABLED");
  });

  test("one disabled model among several refuses the whole vend", async () => {
    const other = "amazon.nova-pro-v1:0";
    setupDynamoMock({
      [SONNET_KEY]: catalogEntry(),
      "amazon-nova-pro-v1-0": catalogEntry({
        modelKey: "amazon-nova-pro-v1-0",
        baseModelId: other,
        status: "disabled",
      }),
    });

    const result = await handler({
      agentId: "agent-1",
      org: ORG,
      requiredPermissions: { models: [SONNET, other] },
    });

    expect(result.credentials).toBeNull();
    expect(result.error).toContain("MODEL_NOT_ENABLED");
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });

  test("refuses when the catalog entry is missing (no foundation-model fallback)", async () => {
    setupDynamoMock({});

    const result = await handler({
      agentId: "agent-2",
      org: ORG,
      requiredPermissions: { models: [SONNET] },
    });

    expect(result.credentials).toBeNull();
    expect(result.error).toContain("MODEL_NOT_ENABLED");
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });

  test("refuses when a catalog entry's baseModelId differs from the declared id (key collision)", async () => {
    setupDynamoMock({
      [SONNET_KEY]: catalogEntry({ baseModelId: "other.model-v1:0" }),
    });

    const result = await handler({
      agentId: "agent-2",
      org: ORG,
      requiredPermissions: { models: [SONNET] },
    });

    expect(result.credentials).toBeNull();
    expect(result.error).toContain("MODEL_NOT_ENABLED");
    expect(mockEnsureRole).not.toHaveBeenCalled();
  });

  test("refuses with a non-retryable error when MODEL_CATALOG_TABLE is unset", async () => {
    const savedTable = process.env.MODEL_CATALOG_TABLE;
    delete process.env.MODEL_CATALOG_TABLE;
    try {
      setupDynamoMock({ [SONNET_KEY]: catalogEntry() });

      const result = await handler({
        agentId: "agent-3",
        org: ORG,
        requiredPermissions: { models: [SONNET] },
      });

      expect(result.credentials).toBeNull();
      expect(result.error).toMatch(/MODEL_CATALOG_TABLE/);
      expect(result.retryable).toBeUndefined();
      expect(mockEnsureRole).not.toHaveBeenCalled();
    } finally {
      process.env.MODEL_CATALOG_TABLE = savedTable;
    }
  });

  test("a catalog read error returns a retryable refusal", async () => {
    setupDynamoMock({
      [SONNET_KEY]: new Error("ProvisionedThroughputExceeded"),
    });

    const result = await handler({
      agentId: "agent-4",
      org: ORG,
      requiredPermissions: { models: [SONNET] },
    });

    expect(result.credentials).toBeNull();
    expect(result.retryable).toBe(true);
    expect(result.error).toMatch(/model catalog/i);
    expect(mockEnsureRole).not.toHaveBeenCalled();
    expect(mockAssumeScopedRole).not.toHaveBeenCalled();
  });

  test("a vend with no declared models does not touch the catalog table", async () => {
    const savedTable = process.env.MODEL_CATALOG_TABLE;
    delete process.env.MODEL_CATALOG_TABLE;
    try {
      setupDynamoMock({});
      const result = await handler({
        agentId: "agent-5",
        org: ORG,
        requiredPermissions: { dataStores: [], models: [] },
      });
      expect(result.credentials).toBeNull();
      expect(result.error).toBeUndefined();
    } finally {
      process.env.MODEL_CATALOG_TABLE = savedTable;
    }
  });
});
