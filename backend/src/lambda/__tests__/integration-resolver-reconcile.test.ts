/**
 * reconcileIntegration (CIT-600): re-derives the credential provider binding
 * and the gateway target from the stored row and secret. It is the repair an
 * update's partial-failure error points to, so it must be idempotent and
 * pass the same gate as the sibling write mutations.
 */

const mockDynamoSend = jest.fn();
jest.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("@aws-sdk/lib-dynamodb", () => {
  const actual = jest.requireActual("@aws-sdk/lib-dynamodb");
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: jest.fn().mockReturnValue({ send: mockDynamoSend }),
    },
    PutCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Put", input })),
    UpdateCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Update", input })),
    QueryCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Query", input })),
  };
});

const mockSecretsSend = jest.fn();
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest
    .fn()
    .mockImplementation(() => ({ send: mockSecretsSend })),
  CreateSecretCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "CreateSecret", input })),
  UpdateSecretCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "UpdateSecret", input })),
  UpdateSecretVersionStageCommand: jest.fn().mockImplementation((input) => ({
    _type: "UpdateSecretVersionStage",
    input,
  })),
  GetSecretValueCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "GetSecretValue", input })),
  DeleteSecretCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "DeleteSecret", input })),
}));

const mockSsmSend = jest.fn();
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: mockSsmSend })),
  PutParameterCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "PutParameter", input })),
  GetParameterCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "GetParameter", input })),
  DeleteParameterCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "DeleteParameter", input })),
}));

// assertRowOrg stages the platform-admin write confinement by the role-gate
// mode (CIT-657 PR 4); the mode is stubbed so each test names it.
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

const mockEventBridgeSend = jest.fn();
jest.mock("@aws-sdk/client-eventbridge", () => ({
  EventBridgeClient: jest
    .fn()
    .mockImplementation(() => ({ send: mockEventBridgeSend })),
  PutEventsCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "PutEvents", input })),
}));

jest.mock("../../utils/connection-tester", () => ({
  testConnection: jest.fn().mockResolvedValue({ success: true, message: "OK" }),
}));

jest.mock("../../utils/credential-manager", () => ({
  storeCredentials: jest.fn(),
}));

// The real payload builders run; only the calls that reach AWS are replaced.
jest.mock("../../utils/gateway-target-manager", () => ({
  ...jest.requireActual("../../utils/gateway-target-manager"),
  provisionCredentialProvider: jest.fn(),
  deprovisionCredentialProvider: jest.fn().mockResolvedValue(undefined),
  updateGatewayTarget: jest.fn(),
}));

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("test-uuid") }));

process.env.INTEGRATIONS_TABLE = "TestIntegrationsTable";
process.env.EVENT_BUS_NAME = "test-event-bus";
process.env.GATEWAY_ID_PARAM = "/citadel/gateway-id-test";
process.env.ENVIRONMENT = "dev";
process.env.ACCOUNT_ID = "123456789012";
process.env.AWS_REGION = "us-east-1";
delete process.env.AGENTCORE_GATEWAY_ID;

import { handler } from "../integration-resolver";
import {
  provisionCredentialProvider,
  deprovisionCredentialProvider,
  updateGatewayTarget,
} from "../../utils/gateway-target-manager";

type HandlerEvent = Parameters<typeof handler>[0];

const PROVIDER_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:123456789012:cp/int-2";
const STALE_ARN = "arn:aws:bedrock-agentcore:us-east-1:123456789012:cp/stale";
const MCP_SECRET = JSON.stringify({
  authMethod: "API_KEY",
  apiKey: "STORED-KEY",
  serverUrl: "https://mcp.example.com/rpc",
});
const CONFLUENCE_SECRET = JSON.stringify({
  email: "a@acme.com",
  apiToken: "STORED-TOKEN",
  baseUrl: "https://acme.atlassian.net",
});

const MCP_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#MCP_SERVER#int-2",
  integrationId: "int-2",
  integrationType: "MCP_SERVER",
  name: "Tools",
  status: "CONNECTED",
  orgId: "org-a",
  config: { serverUrl: "https://mcp.example.com/rpc" },
  secretArn: "arn:aws:secretsmanager:us-east-1:123456789012:secret:mcp-AbCdEf",
  ssmParameterPrefix: "/citadel/integrations/org-a/mcp_server-int-2",
  credentialProviderArn: PROVIDER_ARN,
  credentialProviderType: "API_KEY",
  gatewayTargetId: "target-1",
  targetStatus: "READY",
  version: 3,
};
const CONFLUENCE_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#CONFLUENCE#int-1",
  integrationId: "int-1",
  integrationType: "CONFLUENCE",
  name: "Wiki",
  status: "CONNECTED",
  orgId: "org-a",
  config: { baseUrl: "https://acme.atlassian.net", email: "a@acme.com" },
  secretArn: "arn:aws:secretsmanager:us-east-1:123456789012:secret:conf-AbCdEf",
  ssmParameterPrefix: "/citadel/integrations/org-a/confluence-int-1",
  credentialProviderArn: PROVIDER_ARN,
  credentialProviderType: "API_KEY",
  gatewayTargetId: "target-9",
  version: 1,
};

const ARCHITECT = {
  sub: "user-1",
  "custom:organization": "org-a",
  "cognito:groups": ["architect"],
};
const OTHER_ORG_ARCHITECT = {
  sub: "user-2",
  "custom:organization": "org-b",
  "cognito:groups": ["architect"],
};
const ADMIN_OTHER_ORG = {
  sub: "user-3",
  "custom:organization": "org-b",
  "cognito:groups": ["admin"],
};
const DEVELOPER = {
  sub: "user-4",
  "custom:organization": "org-a",
  "cognito:groups": ["developer"],
};

let currentRow: Record<string, unknown>;
let currentSecret: string;

function reconcile(
  integrationId: string,
  identity: Record<string, unknown> = ARCHITECT,
): HandlerEvent {
  return {
    info: { fieldName: "reconcileIntegration" },
    arguments: { integrationId },
    identity,
  } as unknown as HandlerEvent;
}

function putCalls() {
  return mockDynamoSend.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd._type === "Put");
}
const awsCalls = () =>
  mockSecretsSend.mock.calls.length +
  mockSsmSend.mock.calls.length +
  (provisionCredentialProvider as jest.Mock).mock.calls.length +
  (deprovisionCredentialProvider as jest.Mock).mock.calls.length +
  (updateGatewayTarget as jest.Mock).mock.calls.length +
  putCalls().length;

beforeEach(() => {
  jest.clearAllMocks();
  mockRoleGateMode.mockResolvedValue("shadow");
  process.env.GATEWAY_ID_PARAM = "/citadel/gateway-id-test";
  delete process.env.AGENTCORE_GATEWAY_ID;
  currentRow = { ...MCP_ROW, config: { ...MCP_ROW.config } };
  currentSecret = MCP_SECRET;
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});

  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Query")
      return Promise.resolve({ Items: [{ ...currentRow }] });
    if (cmd._type === "Put") {
      currentRow = {
        ...(cmd as unknown as { input: { Item: Record<string, unknown> } })
          .input.Item,
      };
    }
    return Promise.resolve({});
  });
  mockSecretsSend.mockImplementation((cmd: { _type?: string }) =>
    cmd._type === "GetSecretValue"
      ? Promise.resolve({ SecretString: currentSecret, VersionId: "v1" })
      : Promise.resolve({}),
  );
  mockSsmSend.mockResolvedValue({ Parameter: { Value: "gw-1" } });
  (provisionCredentialProvider as jest.Mock).mockResolvedValue({
    credentialProviderArn: PROVIDER_ARN,
  });
  (deprovisionCredentialProvider as jest.Mock).mockResolvedValue(undefined);
  (updateGatewayTarget as jest.Mock).mockResolvedValue({ status: "READY" });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("reconcileIntegration re-derives the bindings from the stored row and secret", () => {
  test("MCP: the provider is re-provisioned from the stored secret and the target is rebuilt from the stored row", async () => {
    await handler(reconcile("int-2"));

    expect(provisionCredentialProvider).toHaveBeenCalledWith(
      "int-2",
      "API_KEY",
      { apiKey: "STORED-KEY" },
    );
    expect(updateGatewayTarget).toHaveBeenCalledTimes(1);
    const [targetId, payload] = (updateGatewayTarget as jest.Mock).mock
      .calls[0];
    expect(targetId).toBe("target-1");
    expect(payload).toMatchObject({
      name: "integration-int-2",
      targetConfiguration: {
        mcp: { mcpServer: { serverUrl: "https://mcp.example.com/rpc" } },
      },
    });
  });

  test("CONFLUENCE: the target is rebuilt as the Confluence OpenAPI target", async () => {
    currentRow = { ...CONFLUENCE_ROW, config: { ...CONFLUENCE_ROW.config } };
    currentSecret = CONFLUENCE_SECRET;

    await handler(reconcile("int-1"));

    expect(provisionCredentialProvider).toHaveBeenCalledWith(
      "int-1",
      "API_KEY",
      { apiKey: Buffer.from("a@acme.com:STORED-TOKEN").toString("base64") },
    );
    const [targetId, payload] = (updateGatewayTarget as jest.Mock).mock
      .calls[0];
    expect(targetId).toBe("target-9");
    expect(payload.name).toBe("confluence-int-1");
  });

  test("never writes the secret or SSM parameters", async () => {
    await handler(reconcile("int-2"));

    expect(
      mockSecretsSend.mock.calls.filter(
        ([cmd]) => cmd._type !== "GetSecretValue",
      ),
    ).toHaveLength(0);
    expect(
      mockSsmSend.mock.calls.filter(([cmd]) => cmd._type === "PutParameter"),
    ).toHaveLength(0);
  });

  test("a row that points at a stale provider is corrected and saved with a version bump", async () => {
    currentRow.credentialProviderArn = STALE_ARN;

    const result = (await handler(reconcile("int-2"))) as Record<
      string,
      unknown
    >;

    const puts = putCalls();
    expect(puts).toHaveLength(1);
    expect(puts[0].input.Item.credentialProviderArn).toBe(PROVIDER_ARN);
    expect(puts[0].input.Item.version).toBe(4);
    expect(puts[0].input.ConditionExpression).toBe("version = :currentVersion");
    expect(puts[0].input.ExpressionAttributeValues).toEqual({
      ":currentVersion": 3,
    });
    expect(result.integrationId).toBe("int-2");
  });

  test("a stored auth method that no longer needs a provider removes it", async () => {
    currentSecret = JSON.stringify({
      authMethod: "CUSTOM",
      serverUrl: "https://mcp.example.com/rpc",
    });

    await handler(reconcile("int-2"));

    expect(deprovisionCredentialProvider).toHaveBeenCalledWith(
      "int-2",
      "API_KEY",
    );
    expect(putCalls()[0].input.Item.credentialProviderArn).toBeUndefined();
  });

  test("no live gateway target: the gateway is not touched", async () => {
    delete currentRow.gatewayTargetId;
    currentRow.status = "CONFIGURED";

    await handler(reconcile("int-2"));

    expect(updateGatewayTarget).not.toHaveBeenCalled();
  });

  test("a DISCONNECTED row with a stale target id is left alone at the gateway", async () => {
    currentRow.status = "DISCONNECTED";

    await handler(reconcile("int-2"));

    expect(updateGatewayTarget).not.toHaveBeenCalled();
  });
});

describe("reconcileIntegration is idempotent", () => {
  test("a second run makes the same calls and writes no row", async () => {
    currentRow.credentialProviderArn = STALE_ARN;

    await handler(reconcile("int-2"));
    const firstPuts = putCalls().length;
    const provisionsAfterFirst = (provisionCredentialProvider as jest.Mock).mock
      .calls.length;
    const updatesAfterFirst = (updateGatewayTarget as jest.Mock).mock.calls
      .length;

    await handler(reconcile("int-2"));

    expect(firstPuts).toBe(1);
    expect(putCalls()).toHaveLength(1);
    expect(
      (provisionCredentialProvider as jest.Mock).mock.calls.length -
        provisionsAfterFirst,
    ).toBe(provisionsAfterFirst);
    expect(
      (updateGatewayTarget as jest.Mock).mock.calls.length - updatesAfterFirst,
    ).toBe(updatesAfterFirst);
    expect((provisionCredentialProvider as jest.Mock).mock.calls[1]).toEqual(
      (provisionCredentialProvider as jest.Mock).mock.calls[0],
    );
  });

  test("a row that is already in sync is not rewritten", async () => {
    const first = (await handler(reconcile("int-2"))) as Record<
      string,
      unknown
    >;
    const second = (await handler(reconcile("int-2"))) as Record<
      string,
      unknown
    >;

    expect(putCalls().length).toBeLessThanOrEqual(1);
    expect(second).toEqual(first);
  });
});

describe("reconcileIntegration authorization", () => {
  test("refuses a caller without registry:update before any AWS call", async () => {
    await expect(handler(reconcile("int-2", DEVELOPER))).rejects.toThrow(
      /registry:update permission required/,
    );

    expect(mockDynamoSend).not.toHaveBeenCalled();
    expect(awsCalls()).toBe(0);
  });

  test("refuses an architect from another organisation before touching the secret, provider or gateway", async () => {
    await expect(
      handler(reconcile("int-2", OTHER_ORG_ARCHITECT)),
    ).rejects.toThrow();

    expect(mockSecretsSend).not.toHaveBeenCalled();
    expect(provisionCredentialProvider).not.toHaveBeenCalled();
    expect(updateGatewayTarget).not.toHaveBeenCalled();
    expect(putCalls()).toHaveLength(0);
  });

  test("allows an architect of the owning organisation", async () => {
    await expect(handler(reconcile("int-2", ARCHITECT))).resolves.toBeDefined();
  });

  test("allows an admin from another organisation while the role gate is shadow", async () => {
    await expect(
      handler(reconcile("int-2", ADMIN_OTHER_ORG)),
    ).resolves.toBeDefined();
  });

  test("refuses an admin from another organisation under strict, before any write (CIT-657 PR 4)", async () => {
    mockRoleGateMode.mockResolvedValue("strict");
    await expect(handler(reconcile("int-2", ADMIN_OTHER_ORG))).rejects.toThrow(
      /Access denied/,
    );
    expect(putCalls()).toHaveLength(0);
    expect(provisionCredentialProvider).not.toHaveBeenCalled();
    expect(updateGatewayTarget).not.toHaveBeenCalled();
  });
});

describe("reconcileIntegration failures", () => {
  test("an unreadable stored secret is refused before the provider is touched", async () => {
    currentSecret = "not json";

    await expect(handler(reconcile("int-2"))).rejects.toThrow(
      /stored credentials are not readable/,
    );
    expect(provisionCredentialProvider).not.toHaveBeenCalled();
  });

  test("a gateway failure is surfaced and the row is not written", async () => {
    currentRow.credentialProviderArn = STALE_ARN;
    (updateGatewayTarget as jest.Mock).mockRejectedValue(
      new Error("gateway throttled"),
    );

    await expect(handler(reconcile("int-2"))).rejects.toThrow(
      /gateway throttled/,
    );
    expect(putCalls()).toHaveLength(0);
  });

  test("an unknown integration id is reported", async () => {
    mockDynamoSend.mockResolvedValue({ Items: [] });

    await expect(handler(reconcile("missing"))).rejects.toThrow(
      /Integration not found/,
    );
  });
});
