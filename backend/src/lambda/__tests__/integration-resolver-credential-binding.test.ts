/**
 * Credential binding on updateIntegration.
 *
 * 1. An endpoint change replaces the stored secret, but the AgentCore
 *    Identity credential provider keeps the old API key / OAuth client, and
 *    the gateway target sends it to the new host. The provider must be
 *    re-provisioned with the fresh credentials in the same request, before
 *    any other write, and the update must fail closed if that fails.
 * 2. A credential update without an endpoint change must update the
 *    integration's existing secret in place. It used to create a new secret
 *    named after the ARN suffix that nothing reads or deletes.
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

jest.mock("../../utils/gateway-target-manager", () => ({
  provisionCredentialProvider: jest.fn(),
  deprovisionCredentialProvider: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("test-uuid") }));

process.env.INTEGRATIONS_TABLE = "TestIntegrationsTable";
process.env.EVENT_BUS_NAME = "test-event-bus";

import { handler } from "../integration-resolver";
import {
  provisionCredentialProvider,
  deprovisionCredentialProvider,
} from "../../utils/gateway-target-manager";

type HandlerEvent = Parameters<typeof handler>[0];

const OLD_KEY = "OLD-STORED-KEY";
const PROVIDER_ARN = "arn:aws:bedrock-agentcore:us-east-1:123:cp/int-2";

const MCP_API_KEY_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#MCP_SERVER#int-2",
  integrationId: "int-2",
  integrationType: "MCP_SERVER",
  name: "Tools",
  status: "CONFIGURED",
  orgId: "org-a",
  config: { serverUrl: "https://mcp.example.com/rpc" },
  secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:mcp-int-2-AbCdEf",
  ssmParameterPrefix: "/citadel/integrations/org-a/mcp_server-int-2",
  credentialProviderArn: PROVIDER_ARN,
  credentialProviderType: "API_KEY",
  version: 1,
};

const CONFLUENCE_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#CONFLUENCE#int-1",
  integrationId: "int-1",
  integrationType: "CONFLUENCE",
  name: "Wiki",
  status: "CONFIGURED",
  orgId: "org-a",
  config: { baseUrl: "https://acme.atlassian.net", email: "a@acme.com" },
  secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:conf-int-1-AbCdEf",
  ssmParameterPrefix: "/citadel/integrations/org-a/confluence-int-1",
  credentialProviderArn: "arn:aws:bedrock-agentcore:us-east-1:123:cp/int-1",
  credentialProviderType: "API_KEY",
  version: 1,
};

const ZENDESK_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#ZENDESK#int-3",
  integrationId: "int-3",
  integrationType: "ZENDESK",
  name: "Support",
  status: "CONFIGURED",
  orgId: "org-a",
  config: { subdomain: "acme" },
  secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:zd-int-3-AbCdEf",
  ssmParameterPrefix: "/citadel/integrations/org-a/zendesk-int-3",
  version: 1,
};

const OAUTH_CREDENTIALS = {
  authMethod: "OAUTH2",
  grantType: "CLIENT_CREDENTIALS",
  clientId: "new-client",
  clientSecret: "new-client-secret",
  tokenUrl: "https://idp.example.com/oauth/token",
  scopes: ["tools.read"],
};

const IDENTITY = {
  sub: "user-1",
  "custom:organization": "org-a",
  "cognito:groups": ["architect"],
};

let currentRow: Record<string, unknown>;
const callOrder: string[] = [];

function makeEvent(input: Record<string, unknown>): HandlerEvent {
  return {
    info: { fieldName: "updateIntegration" },
    arguments: { input },
    identity: IDENTITY,
  } as unknown as HandlerEvent;
}

function secretCommands(type: string) {
  return mockSecretsSend.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd._type === type);
}

function putCalls(): Array<{ input: { Item: Record<string, unknown> } }> {
  return mockDynamoSend.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd._type === "Put");
}

function expectNoWrites() {
  expect(secretCommands("UpdateSecret")).toHaveLength(0);
  expect(secretCommands("CreateSecret")).toHaveLength(0);
  expect(mockSsmSend).not.toHaveBeenCalled();
  expect(putCalls()).toHaveLength(0);
}

beforeEach(() => {
  jest.clearAllMocks();
  callOrder.length = 0;
  currentRow = { ...MCP_API_KEY_ROW, config: { ...MCP_API_KEY_ROW.config } };
  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Query")
      return Promise.resolve({ Items: [{ ...currentRow }] });
    return Promise.resolve({});
  });
  mockSecretsSend.mockImplementation((cmd: { _type?: string }) => {
    callOrder.push(`secret:${cmd._type}`);
    if (cmd._type === "GetSecretValue") {
      return Promise.resolve({
        VersionId: "ver-old",
        SecretString: JSON.stringify({
          authMethod: "API_KEY",
          apiKey: OLD_KEY,
          serverUrl: "https://mcp.example.com/rpc",
        }),
      });
    }
    return Promise.resolve({});
  });
  mockSsmSend.mockResolvedValue({});
  (provisionCredentialProvider as jest.Mock).mockImplementation(
    (_id: string, type: string) => {
      callOrder.push(`provision:${type}`);
      return Promise.resolve({
        credentialProviderArn: PROVIDER_ARN,
        ...(type === "OAUTH2"
          ? { callbackUrl: "https://callback.example.com/cb" }
          : {}),
      });
    },
  );
  (deprovisionCredentialProvider as jest.Mock).mockImplementation(
    (_id: string, type: string) => {
      callOrder.push(`deprovision:${type}`);
      return Promise.resolve();
    },
  );
});

describe("endpoint change rebinds the credential provider", () => {
  test("MCP API_KEY: provider is re-provisioned with the new key before the secret is replaced", async () => {
    await handler(
      makeEvent({
        integrationId: "int-2",
        config: { serverUrl: "https://mcp2.example.com/rpc" },
        credentials: { authMethod: "API_KEY", apiKey: "NEW-KEY" },
      }),
    );

    expect(provisionCredentialProvider).toHaveBeenCalledTimes(1);
    expect(provisionCredentialProvider).toHaveBeenCalledWith(
      "int-2",
      "API_KEY",
      { apiKey: "NEW-KEY" },
    );
    expect(callOrder.indexOf("provision:API_KEY")).toBeLessThan(
      callOrder.indexOf("secret:UpdateSecret"),
    );
    expect(deprovisionCredentialProvider).not.toHaveBeenCalled();
    const stored = putCalls()[0].input.Item;
    expect(stored.credentialProviderArn).toBe(PROVIDER_ARN);
    expect(stored.credentialProviderType).toBe("API_KEY");
  });

  test("MCP OAUTH2: provider is re-provisioned with the new OAuth client", async () => {
    currentRow = {
      ...MCP_API_KEY_ROW,
      config: { ...MCP_API_KEY_ROW.config },
      credentialProviderType: "OAUTH2",
    };
    await handler(
      makeEvent({
        integrationId: "int-2",
        config: { serverUrl: "https://mcp2.example.com/rpc" },
        credentials: OAUTH_CREDENTIALS,
      }),
    );

    expect(provisionCredentialProvider).toHaveBeenCalledWith(
      "int-2",
      "OAUTH2",
      expect.objectContaining({
        clientId: "new-client",
        clientSecret: "new-client-secret",
      }),
    );
    const stored = putCalls()[0].input.Item;
    expect(stored.credentialProviderType).toBe("OAUTH2");
    expect(stored.agentCoreCallbackUrl).toBe("https://callback.example.com/cb");
    expect(deprovisionCredentialProvider).not.toHaveBeenCalled();
  });

  test("CONFLUENCE: provider is re-provisioned with the new basic-auth value", async () => {
    currentRow = { ...CONFLUENCE_ROW, config: { ...CONFLUENCE_ROW.config } };
    await handler(
      makeEvent({
        integrationId: "int-1",
        config: { baseUrl: "https://other.atlassian.net" },
        credentials: { email: "b@acme.com", apiToken: "NEW-TOKEN" },
      }),
    );

    expect(provisionCredentialProvider).toHaveBeenCalledWith(
      "int-1",
      "API_KEY",
      { apiKey: Buffer.from("b@acme.com:NEW-TOKEN").toString("base64") },
    );
  });

  test("a provisioning failure rejects the update with no secret, SSM or row write", async () => {
    (provisionCredentialProvider as jest.Mock).mockRejectedValue(
      new Error("AgentCore throttled"),
    );
    await expect(
      handler(
        makeEvent({
          integrationId: "int-2",
          config: { serverUrl: "https://mcp2.example.com/rpc" },
          credentials: { authMethod: "API_KEY", apiKey: "NEW-KEY" },
        }),
      ),
    ).rejects.toThrow(
      /Failed to rebind credential provider: AgentCore throttled/,
    );
    expectNoWrites();
  });

  test("switching from API_KEY to OAUTH2 provisions the new type and removes the old provider", async () => {
    await handler(
      makeEvent({
        integrationId: "int-2",
        config: { serverUrl: "https://mcp2.example.com/rpc" },
        credentials: OAUTH_CREDENTIALS,
      }),
    );

    expect(provisionCredentialProvider).toHaveBeenCalledWith(
      "int-2",
      "OAUTH2",
      expect.anything(),
    );
    expect(deprovisionCredentialProvider).toHaveBeenCalledWith(
      "int-2",
      "API_KEY",
    );
    expect(callOrder.indexOf("provision:OAUTH2")).toBeLessThan(
      callOrder.indexOf("deprovision:API_KEY"),
    );
    expect(putCalls()[0].input.Item.credentialProviderType).toBe("OAUTH2");
  });

  test("switching to CUSTOM auth removes the old provider and clears its fields from the row", async () => {
    await handler(
      makeEvent({
        integrationId: "int-2",
        config: { serverUrl: "https://mcp2.example.com/rpc" },
        credentials: { authMethod: "CUSTOM" },
      }),
    );

    expect(provisionCredentialProvider).not.toHaveBeenCalled();
    expect(deprovisionCredentialProvider).toHaveBeenCalledWith(
      "int-2",
      "API_KEY",
    );
    const stored = putCalls()[0].input.Item;
    expect(stored.credentialProviderArn).toBeUndefined();
    expect(stored.credentialProviderType).toBeUndefined();
  });

  test("a failure removing the superseded provider rejects the update with no further writes", async () => {
    (deprovisionCredentialProvider as jest.Mock).mockRejectedValue(
      new Error("delete denied"),
    );
    await expect(
      handler(
        makeEvent({
          integrationId: "int-2",
          config: { serverUrl: "https://mcp2.example.com/rpc" },
          credentials: { authMethod: "CUSTOM" },
        }),
      ),
    ).rejects.toThrow(/Failed to rebind credential provider: delete denied/);
    expectNoWrites();
  });

  test("an endpoint change on a type without a credential provider does not touch providers", async () => {
    currentRow = { ...ZENDESK_ROW, config: { ...ZENDESK_ROW.config } };
    await handler(
      makeEvent({
        integrationId: "int-3",
        config: { subdomain: "other" },
        credentials: { email: "a@acme.com", apiToken: "T" },
      }),
    );
    expect(provisionCredentialProvider).not.toHaveBeenCalled();
    expect(deprovisionCredentialProvider).not.toHaveBeenCalled();
  });

  test("an update that does not change the endpoint does not touch providers", async () => {
    await handler(makeEvent({ integrationId: "int-2", name: "Renamed" }));
    expect(provisionCredentialProvider).not.toHaveBeenCalled();
    expect(deprovisionCredentialProvider).not.toHaveBeenCalled();
  });
});

describe("credential update without an endpoint change", () => {
  test("updates the integration's own secret in place and creates no new secret", async () => {
    await handler(
      makeEvent({
        integrationId: "int-2",
        credentials: { authMethod: "API_KEY", apiKey: "ROTATED-KEY" },
      }),
    );

    expect(secretCommands("CreateSecret")).toHaveLength(0);
    const updates = secretCommands("UpdateSecret");
    expect(updates).toHaveLength(1);
    expect(updates[0].input.SecretId).toBe(MCP_API_KEY_ROW.secretArn);
    const written = JSON.parse(updates[0].input.SecretString);
    expect(written.apiKey).toBe("ROTATED-KEY");
    expect(written.serverUrl).toBe("https://mcp.example.com/rpc");
  });
});
