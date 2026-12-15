/**
 * CIT-042 PR2: tag-policy enforcement for datastore.provision
 * (datastore-resolver.ts).
 *
 * CreateDataStoreInput carries optional `tags` (AWSJSON), validated like
 * registry records: format limits always, org policy via enforceTagPolicy
 * BEFORE any write. Omitted tags skip enforcement (same as records).
 * Accepted tags are persisted on the row and stamped on the citadel-ds-*
 * role.
 */
process.env.DATASTORES_TABLE = "ds-table-test";
process.env.HEALTH_MONITOR_ROLE_PARAM = "";

// ── mocks: tag-policy-check ────────────────────────────────────────────
const mockEnforceTagPolicy = jest.fn();
// The role gate has its own suite (datastore-resolver-role-gate.test.ts);
// these tests exercise the handler's own behaviour with the gate allowing.
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../tag-policy-check", () => ({
  __esModule: true,
  enforceTagPolicy: mockEnforceTagPolicy,
}));

// ── mocks: auth ────────────────────────────────────────────────────────
jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: jest.fn().mockResolvedValue("org-ds-test"),
  isAdminFromEvent: jest.fn().mockReturnValue(false),
}));
// assertRowOrg lives in utils/row-org-access.ts since CIT-657 PR 4.
jest.mock("../../utils/row-org-access", () => ({
  assertRowOrg: jest.fn(),
}));

// ── mocks: adapters ────────────────────────────────────────────────────
const mockProvision = jest.fn().mockResolvedValue({
  resourceArn: "arn:aws:dynamodb:us-east-1:123:table/test",
  size: "100MB",
  records: 42,
});
const mockConnect = jest.fn().mockResolvedValue(undefined);
const mockRequiredPolicies = jest.fn();
const mockGetMetrics = jest.fn().mockResolvedValue({
  size: "100MB",
  records: 42,
});
jest.mock("../adapters/registry", () => ({
  getAdapter: jest.fn().mockReturnValue({
    spec: { authentication: { method: "IAM_ROLE" } },
    provision: mockProvision,
    connect: mockConnect,
    disconnect: jest.fn(),
    deprovision: jest.fn(),
    getMetrics: mockGetMetrics,
    testConnection: jest.fn(),
    requiredPolicies: mockRequiredPolicies,
  }),
}));

// ── mocks: policy-manager ──────────────────────────────────────────────
const mockEnsureRole = jest.fn();
jest.mock("../../utils/policy-manager", () => ({
  PolicyManager: jest.fn().mockImplementation(() => ({
    getAccountContext: jest
      .fn()
      .mockResolvedValue({ accountId: "123456789012", region: "us-east-1" }),
    ensureRole: mockEnsureRole,
    assumeScopedRole: jest.fn(),
    deleteRole: jest.fn(),
  })),
}));

// ── mocks: AWS SDK ─────────────────────────────────────────────────────
import {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);

jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({ ARN: "arn:aws:secret:test" }),
  })),
  CreateSecretCommand: jest.fn(),
  GetSecretValueCommand: jest.fn(),
  DeleteSecretCommand: jest.fn(),
}));

// ── SUT ────────────────────────────────────────────────────────────────
import { handler } from "../datastore-resolver";

// ── helpers ────────────────────────────────────────────────────────────
const TEST_ORG = "org-ds-test";
const CALLER_EVENT = {
  identity: { sub: "user-1", claims: { "custom:organization": TEST_ORG } },
  info: { fieldName: "createDataStore" },
  arguments: {
    orgId: TEST_ORG,
    dataStoreId: "",
    input: {
      orgId: TEST_ORG,
      name: "Test DS",
      type: "DYNAMODB",
      category: "DOCUMENT",
      provisionMode: "CREATE_NEW",
      config: JSON.stringify({ tableName: "test-table" }),
      dataStoreId: "",
      version: 1,
    },
  },
};

// ── tests ──────────────────────────────────────────────────────────────
describe("datastore-resolver tag-policy enforcement", () => {
  let debugSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequiredPolicies.mockReturnValue({ provision: [], connect: [] });
    ddbMock.reset();
    debugSpy = jest.spyOn(console, "debug").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);

    // Conditional PutItem succeeds
    ddbMock.on(PutCommand).resolves({});
    // Update returns the final record
    ddbMock.on(UpdateCommand).resolves({
      Attributes: {
        dataStoreId: "ds-123",
        name: "Test DS",
        status: "CONNECTED",
        orgId: TEST_ORG,
      },
    });
    // No existing token
    ddbMock.on(QueryCommand).resolves({ Items: [] });
  });

  afterEach(() => {
    debugSpy.mockRestore();
    jest.restoreAllMocks();
  });

  const withTags = (tags: unknown) => ({
    ...CALLER_EVENT,
    arguments: {
      ...CALLER_EVENT.arguments,
      input: { ...CALLER_EVENT.arguments.input, tags },
    },
  });
  const putCalls = () => ddbMock.commandCalls(PutCommand);

  test("tags supplied → enforceTagPolicy called with caller org and createDatastore action", async () => {
    await handler(withTags({ team: "data", env: "dev" }) as never);

    expect(mockEnforceTagPolicy).toHaveBeenCalledTimes(1);
    expect(mockEnforceTagPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: TEST_ORG,
        tags: { team: "data", env: "dev" },
        action: "createDatastore",
        subjectId: expect.any(String),
      }),
    );
  });

  test("tags arriving as an AWSJSON string are parsed before enforcement", async () => {
    await handler(withTags(JSON.stringify({ team: "data" })) as never);

    expect(mockEnforceTagPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ tags: { team: "data" } }),
    );
  });

  test("strict violation → rejects before any DynamoDB write or role creation", async () => {
    mockEnforceTagPolicy.mockRejectedValueOnce(
      new Error("tag_policy_violation: missing required keys: costCenter"),
    );

    await expect(handler(withTags({ team: "data" }) as never)).rejects.toThrow(
      /tag_policy_violation/,
    );
    expect(putCalls()).toHaveLength(0);
    expect(mockEnsureRole).not.toHaveBeenCalled();
    expect(mockProvision).not.toHaveBeenCalled();
  });

  test("malformed tags (non-string value) → format error, enforcement and writes skipped", async () => {
    await expect(handler(withTags({ team: 42 }) as never)).rejects.toThrow(
      /must be a string/,
    );
    expect(mockEnforceTagPolicy).not.toHaveBeenCalled();
    expect(putCalls()).toHaveLength(0);
  });

  test("malformed tags (unparseable JSON string) → rejected before any write", async () => {
    await expect(handler(withTags("{not json") as never)).rejects.toThrow();
    expect(mockEnforceTagPolicy).not.toHaveBeenCalled();
    expect(putCalls()).toHaveLength(0);
  });

  test("more than 10 tag keys → rejected by the format limit", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [`k${i}`, "v"]),
    );
    await expect(handler(withTags(many) as never)).rejects.toThrow(
      /at most 10 keys/,
    );
    expect(putCalls()).toHaveLength(0);
  });

  test("accepted tags are persisted on the datastore row as a JSON string", async () => {
    await handler(withTags({ team: "data" }) as never);

    const item = putCalls()[0].args[0].input.Item as Record<string, unknown>;
    expect(item.tags).toBe(JSON.stringify({ team: "data" }));
  });

  test("accepted tags are stamped on the citadel-ds role via ensureRole resourceTags", async () => {
    mockRequiredPolicies.mockReturnValue({
      provision: [],
      connect: [
        {
          Effect: "Allow",
          Action: ["dynamodb:GetItem"],
          Resource: [
            "arn:aws:dynamodb:us-east-1:123456789012:table/test-table",
          ],
        },
      ],
    });
    await handler(withTags({ team: "data" }) as never);

    expect(mockEnsureRole).toHaveBeenCalled();
    const resourceTags = mockEnsureRole.mock.calls.map((c) => c[7]);
    for (const rt of resourceTags) {
      expect(rt).toEqual(
        expect.objectContaining({ orgId: TEST_ORG, tags: { team: "data" } }),
      );
    }
  });

  test("no tags on input → enforceTagPolicy NOT called and no tags attribute written", async () => {
    await handler(CALLER_EVENT as never);

    expect(mockEnforceTagPolicy).not.toHaveBeenCalled();
    const item = putCalls()[0].args[0].input.Item as Record<string, unknown>;
    expect(item).not.toHaveProperty("tags");
  });

  test("explicit null tags behave like omitted tags", async () => {
    await handler(withTags(null) as never);

    expect(mockEnforceTagPolicy).not.toHaveBeenCalled();
    const item = putCalls()[0].args[0].input.Item as Record<string, unknown>;
    expect(item).not.toHaveProperty("tags");
  });

  test("the debug 'skipped_no_owning_agent' marker is gone", async () => {
    await handler(CALLER_EVENT as never);

    const skipped = debugSpy.mock.calls
      .map((c) => c[0])
      .some(
        (m) => typeof m === "string" && m.includes("skipped_no_owning_agent"),
      );
    expect(skipped).toBe(false);
  });

  test("createDataStore still succeeds without tags", async () => {
    const result = await handler(CALLER_EVENT as never);

    expect(result).toBeDefined();
  });
});
