/**
 * CIT-042 PR2: tag-policy enforcement for integration.provision
 * (integration-resolver.ts).
 *
 * CreateIntegrationInput carries optional `tags` (AWSJSON), validated like
 * registry records: format limits always, org policy via enforceTagPolicy
 * BEFORE any credential or DynamoDB write. Omitted tags skip enforcement
 * (same as records). Accepted tags are persisted on the row.
 */
process.env.INTEGRATIONS_TABLE = "int-table-test";
process.env.ENVIRONMENT = "dev";
process.env.EVENT_BUS_NAME = "citadel-agents-test";

// ── mocks: tag-policy-check ────────────────────────────────────────────
const mockEnforceTagPolicy = jest.fn();
jest.mock("../tag-policy-check", () => ({
  __esModule: true,
  enforceTagPolicy: mockEnforceTagPolicy,
}));

// ── mocks: auth ────────────────────────────────────────────────────────
jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: jest.fn().mockResolvedValue("org-int-test"),
  isAdminFromEvent: jest.fn().mockReturnValue(false),
  deriveRoles: jest.fn().mockReturnValue(["architect"]),
}));
// assertRowOrg lives in utils/row-org-access.ts since CIT-657 PR 4.
jest.mock("../../utils/row-org-access", () => ({
  assertRowOrg: jest.fn(),
}));

// ── mocks: connector-registry ──────────────────────────────────────────
jest.mock("../../utils/connector-registry", () => ({
  getConnectorSpec: jest.fn().mockReturnValue({
    provider: "test",
    authentication: { method: "API_KEY", fields: ["apiKey"] },
    configuration: { required: [], ssmParameters: [] },
  }),
  validateCredentials: jest.fn().mockReturnValue({ valid: true, errors: [] }),
  validateConfiguration: jest.fn().mockReturnValue({ valid: true, errors: [] }),
}));

// ── mocks: credential-manager ──────────────────────────────────────────
const mockStoreCredentials = jest.fn();
jest.mock("../../utils/credential-manager", () => ({
  storeCredentials: mockStoreCredentials,
}));

// ── mocks: connection-tester ───────────────────────────────────────────
jest.mock("../../utils/connection-tester", () => ({
  testConnection: jest.fn().mockResolvedValue({ success: true }),
}));

// ── mocks: lifecycle-validator ─────────────────────────────────────────
jest.mock("../../utils/lifecycle-validator", () => ({
  validateTransition: jest.fn(),
  getStatusAfterSuccessfulTest: jest.fn().mockReturnValue("TESTED"),
  getStatusAfterFailedTest: jest.fn().mockReturnValue("CONNECTION_FAILED"),
  canTest: jest.fn().mockReturnValue(true),
  canConnect: jest.fn().mockReturnValue(true),
  canDisconnect: jest.fn().mockReturnValue(true),
}));

// ── mocks: gateway-target-manager ──────────────────────────────────────
jest.mock("../../utils/gateway-target-manager", () => ({
  provisionCredentialProvider: jest.fn().mockResolvedValue({
    credentialProviderArn: "arn:aws:test:provider",
  }),
  deprovisionCredentialProvider: jest.fn(),
}));

// ── mocks: AWS SDK ─────────────────────────────────────────────────────
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const ddbMock = mockClient(DynamoDBDocumentClient);

jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({}),
  })),
  CreateSecretCommand: jest.fn(),
  GetSecretValueCommand: jest.fn(),
  DeleteSecretCommand: jest.fn(),
}));

jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({}),
  })),
  PutParameterCommand: jest.fn(),
  GetParameterCommand: jest.fn(),
}));

jest.mock("@aws-sdk/client-eventbridge", () => ({
  EventBridgeClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({}),
  })),
  PutEventsCommand: jest.fn(),
}));

// ── SUT ────────────────────────────────────────────────────────────────
import { handler } from "../integration-resolver";

// ── helpers ────────────────────────────────────────────────────────────
const TEST_ORG = "org-int-test";
const CALLER_EVENT = {
  identity: {
    sub: "user-1",
    username: "user-1",
    "cognito:groups": ["architect"],
  },
  info: { fieldName: "createIntegration" },
  arguments: {
    orgId: TEST_ORG,
    integrationId: "",
    integrationType: "JIRA",
    input: {
      integrationType: "JIRA",
      name: "Test Integration",
      orgId: TEST_ORG,
      credentials: { apiKey: "test-key" },
      config: { baseUrl: "https://test.atlassian.net" },
      integrationId: "",
    },
  },
};

// ── tests ──────────────────────────────────────────────────────────────
describe("integration-resolver tag-policy enforcement", () => {
  let debugSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    ddbMock.reset();
    debugSpy = jest.spyOn(console, "debug").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);

    mockStoreCredentials.mockResolvedValue({
      secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:test",
      ssmParameterPrefix: "/citadel/test",
    });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(UpdateCommand).resolves({});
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

  test("tags supplied → enforceTagPolicy called with the input org and createIntegration action", async () => {
    await handler(withTags({ team: "ops", env: "dev" }) as never);

    expect(mockEnforceTagPolicy).toHaveBeenCalledTimes(1);
    expect(mockEnforceTagPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: TEST_ORG,
        tags: { team: "ops", env: "dev" },
        action: "createIntegration",
        subjectId: expect.any(String),
      }),
    );
  });

  test("tags arriving as an AWSJSON string are parsed before enforcement", async () => {
    await handler(withTags(JSON.stringify({ team: "ops" })) as never);

    expect(mockEnforceTagPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ tags: { team: "ops" } }),
    );
  });

  test("strict violation → rejects before credentials are stored or any row is written", async () => {
    mockEnforceTagPolicy.mockRejectedValueOnce(
      new Error("tag_policy_violation: missing required keys: costCenter"),
    );

    await expect(handler(withTags({ team: "ops" }) as never)).rejects.toThrow(
      /tag_policy_violation/,
    );
    expect(mockStoreCredentials).not.toHaveBeenCalled();
    expect(putCalls()).toHaveLength(0);
  });

  test("malformed tags (non-string value) → format error, enforcement and writes skipped", async () => {
    await expect(handler(withTags({ team: 42 }) as never)).rejects.toThrow(
      /must be a string/,
    );
    expect(mockEnforceTagPolicy).not.toHaveBeenCalled();
    expect(mockStoreCredentials).not.toHaveBeenCalled();
    expect(putCalls()).toHaveLength(0);
  });

  test("malformed tags (unparseable JSON string) → rejected before any write", async () => {
    await expect(handler(withTags("{not json") as never)).rejects.toThrow();
    expect(mockStoreCredentials).not.toHaveBeenCalled();
    expect(putCalls()).toHaveLength(0);
  });

  test("accepted tags are persisted on the integration row and returned", async () => {
    const result = (await handler(withTags({ team: "ops" }) as never)) as {
      tags?: unknown;
    };

    const item = putCalls()[0].args[0].input.Item as Record<string, unknown>;
    expect(item.tags).toEqual({ team: "ops" });
    expect(result.tags).toEqual({ team: "ops" });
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

  test("createIntegration still succeeds without tags", async () => {
    const result = await handler(CALLER_EVENT as never);

    expect(result).toBeDefined();
  });
});
