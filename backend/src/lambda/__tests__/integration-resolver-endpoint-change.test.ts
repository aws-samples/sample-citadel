/**
 * updateIntegration: changing an integration's endpoint must not let the
 * stored secret be sent to a new host.
 *
 * Before this fix updateIntegration merged `input.config` (baseUrl,
 * instanceUrl, serverUrl, subdomain, or their kebab-case SSM aliases) into
 * the stored row without URL validation and without asking for credentials,
 * and the credential merge carried the stored secret forward. The next
 * testIntegration then sent the stored API key to the caller-chosen host.
 *
 * Rule under test: when any endpoint field changes, the same request must
 * carry full credentials, the new endpoint must pass the SSRF/host-pattern
 * validation used on create, and the stored secret is replaced, not merged.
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
import { provisionCredentialProvider } from "../../utils/gateway-target-manager";

type HandlerEvent = Parameters<typeof handler>[0];

const OLD_TOKEN = "OLD-STORED-TOKEN";

const CONFLUENCE_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#CONFLUENCE#int-1",
  integrationId: "int-1",
  integrationType: "CONFLUENCE",
  name: "Wiki",
  status: "CONFIGURED",
  orgId: "org-a",
  config: { baseUrl: "https://acme.atlassian.net", email: "a@acme.com" },
  secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:conf-int-1",
  ssmParameterPrefix: "/citadel/integrations/org-a/confluence-int-1",
  version: 1,
};

const MCP_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#MCP_SERVER#int-2",
  integrationId: "int-2",
  integrationType: "MCP_SERVER",
  name: "Tools",
  status: "CONFIGURED",
  orgId: "org-a",
  config: { serverUrl: "https://mcp.example.com/rpc" },
  secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:mcp-int-2",
  ssmParameterPrefix: "/citadel/integrations/org-a/mcp_server-int-2",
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
  secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:zd-int-3",
  ssmParameterPrefix: "/citadel/integrations/org-a/zendesk-int-3",
  version: 1,
};

const IDENTITY = {
  sub: "user-1",
  "custom:organization": "org-a",
  "cognito:groups": ["architect"],
};

let currentRow: Record<string, unknown>;

function makeEvent(input: Record<string, unknown>): HandlerEvent {
  return {
    info: { fieldName: "updateIntegration" },
    arguments: { input },
    identity: IDENTITY,
  } as unknown as HandlerEvent;
}

function secretWrites(): Array<{
  _type: string;
  input: { SecretString: string };
}> {
  return mockSecretsSend.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd.input?.SecretString !== undefined);
}

function putCalls(): Array<{ input: { Item: Record<string, unknown> } }> {
  return mockDynamoSend.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd._type === "Put");
}

function expectNoSideEffects() {
  expect(secretWrites()).toHaveLength(0);
  expect(mockSsmSend).not.toHaveBeenCalled();
  expect(putCalls()).toHaveLength(0);
}

beforeEach(() => {
  jest.clearAllMocks();
  currentRow = { ...CONFLUENCE_ROW, config: { ...CONFLUENCE_ROW.config } };
  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Query")
      return Promise.resolve({ Items: [{ ...currentRow }] });
    return Promise.resolve({});
  });
  mockSecretsSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "GetSecretValue") {
      return Promise.resolve({
        VersionId: "ver-old",
        SecretString: JSON.stringify({
          email: "a@acme.com",
          apiToken: OLD_TOKEN,
          baseUrl: "https://acme.atlassian.net",
        }),
      });
    }
    return Promise.resolve({});
  });
  mockSsmSend.mockResolvedValue({});
  (provisionCredentialProvider as jest.Mock).mockResolvedValue({
    credentialProviderArn: "arn:aws:bedrock-agentcore:us-east-1:123:cp/x",
  });
});

describe("updateIntegration endpoint change requires fresh credentials", () => {
  test("endpoint change without credentials is rejected with no writes", async () => {
    await expect(
      handler(
        makeEvent({
          integrationId: "int-1",
          config: { baseUrl: "https://attacker.atlassian.net" },
        }),
      ),
    ).rejects.toThrow(/Invalid credentials/);
    expectNoSideEffects();
  });

  test("endpoint change with incomplete credentials is rejected with no writes", async () => {
    await expect(
      handler(
        makeEvent({
          integrationId: "int-1",
          config: { baseUrl: "https://other.atlassian.net" },
          credentials: { email: "a@acme.com" },
        }),
      ),
    ).rejects.toThrow(/Invalid credentials: .*apiToken/);
    expectNoSideEffects();
  });

  test("endpoint change with credentials replaces the secret and never reuses the old key", async () => {
    await handler(
      makeEvent({
        integrationId: "int-1",
        config: { baseUrl: "https://other.atlassian.net" },
        credentials: { email: "b@acme.com", apiToken: "NEW-TOKEN" },
      }),
    );

    const writes = secretWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0]._type).toBe("UpdateSecret");
    expect((writes[0].input as unknown as { SecretId: string }).SecretId).toBe(
      CONFLUENCE_ROW.secretArn,
    );
    const written = JSON.parse(writes[0].input.SecretString);
    expect(written.apiToken).toBe("NEW-TOKEN");
    expect(written.baseUrl).toBe("https://other.atlassian.net");
    expect(JSON.stringify(written)).not.toContain(OLD_TOKEN);
    // The old value is read only to capture its version for rollback; it is
    // never merged into what is written.
    const order = mockSecretsSend.mock.calls.map(([cmd]) => cmd._type);
    expect(order.indexOf("GetSecretValue")).toBeLessThan(
      order.indexOf("UpdateSecret"),
    );

    const stored = putCalls()[0].input.Item;
    expect((stored.config as Record<string, unknown>).baseUrl).toBe(
      "https://other.atlassian.net",
    );
  });

  test("kebab-case SSM alias of an endpoint field counts as an endpoint change", async () => {
    await expect(
      handler(
        makeEvent({
          integrationId: "int-1",
          config: { "base-url": "https://attacker.atlassian.net" },
        }),
      ),
    ).rejects.toThrow(/Invalid credentials/);
    expectNoSideEffects();
  });

  test("MCP serverUrl change without credentials is rejected", async () => {
    currentRow = { ...MCP_ROW, config: { ...MCP_ROW.config } };
    await expect(
      handler(
        makeEvent({
          integrationId: "int-2",
          config: { serverUrl: "https://evil.example.net/rpc" },
        }),
      ),
    ).rejects.toThrow(/Invalid credentials/);
    expectNoSideEffects();
  });

  test("MCP serverUrl change with credentials replaces the secret", async () => {
    currentRow = { ...MCP_ROW, config: { ...MCP_ROW.config } };
    await handler(
      makeEvent({
        integrationId: "int-2",
        config: { serverUrl: "https://mcp2.example.com/rpc" },
        credentials: { authMethod: "API_KEY", apiKey: "NEW-KEY" },
      }),
    );
    const written = JSON.parse(secretWrites()[0].input.SecretString);
    expect(written.apiKey).toBe("NEW-KEY");
    expect(written.serverUrl).toBe("https://mcp2.example.com/rpc");
    expect(JSON.stringify(written)).not.toContain(OLD_TOKEN);
    // The old value is read only to capture its version for rollback; it is
    // never merged into what is written.
    const order = mockSecretsSend.mock.calls.map(([cmd]) => cmd._type);
    expect(order.indexOf("GetSecretValue")).toBeLessThan(
      order.indexOf("UpdateSecret"),
    );
  });

  test("Zendesk subdomain change without credentials is rejected", async () => {
    currentRow = { ...ZENDESK_ROW, config: { ...ZENDESK_ROW.config } };
    await expect(
      handler(
        makeEvent({ integrationId: "int-3", config: { subdomain: "evil" } }),
      ),
    ).rejects.toThrow(/Invalid credentials/);
    expectNoSideEffects();
  });

  test("Zendesk subdomain that is not a single DNS label is rejected", async () => {
    currentRow = { ...ZENDESK_ROW, config: { ...ZENDESK_ROW.config } };
    await expect(
      handler(
        makeEvent({
          integrationId: "int-3",
          config: { subdomain: "evil.com/x#" },
          credentials: { email: "a@acme.com", apiToken: "T" },
        }),
      ),
    ).rejects.toThrow(/Invalid endpoint/);
    expectNoSideEffects();
  });

  test("OAuth URL supplied in credentials is a full replacement, not a merge", async () => {
    currentRow = { ...MCP_ROW, config: { ...MCP_ROW.config } };
    await expect(
      handler(
        makeEvent({
          integrationId: "int-2",
          credentials: {
            authMethod: "OAUTH2",
            tokenUrl: "https://evil.example.net/token",
          },
        }),
      ),
    ).rejects.toThrow(/Invalid credentials/);
    expectNoSideEffects();
  });
});

describe("updateIntegration endpoint URL validation", () => {
  test.each([
    ["private IP literal", "https://169.254.169.254"],
    ["plain http", "http://acme.atlassian.net"],
    ["host outside the vendor pattern", "https://attacker.example.com"],
    ["not a URL", "not-a-url"],
    ["empty string", ""],
  ])("rejects %s even when credentials are supplied", async (_label, url) => {
    await expect(
      handler(
        makeEvent({
          integrationId: "int-1",
          config: { baseUrl: url },
          credentials: { email: "a@acme.com", apiToken: "NEW-TOKEN" },
        }),
      ),
    ).rejects.toThrow(/Invalid endpoint/);
    expectNoSideEffects();
  });

  test("rejects a private-network MCP serverUrl", async () => {
    currentRow = { ...MCP_ROW, config: { ...MCP_ROW.config } };
    await expect(
      handler(
        makeEvent({
          integrationId: "int-2",
          config: { serverUrl: "https://10.0.0.5/rpc" },
          credentials: { authMethod: "API_KEY", apiKey: "K" },
        }),
      ),
    ).rejects.toThrow(/Invalid endpoint/);
    expectNoSideEffects();
  });
});

describe("updateIntegration with an unchanged endpoint", () => {
  test("renaming keeps the stored secret untouched", async () => {
    await handler(makeEvent({ integrationId: "int-1", name: "Wiki v2" }));
    expect(mockSecretsSend).not.toHaveBeenCalled();
    const stored = putCalls()[0].input.Item;
    expect(stored.name).toBe("Wiki v2");
    expect(stored.secretArn).toBe(CONFLUENCE_ROW.secretArn);
  });

  test("resending the same endpoint value does not require credentials", async () => {
    await handler(
      makeEvent({
        integrationId: "int-1",
        config: { baseUrl: "https://acme.atlassian.net", spaceKeys: ["ENG"] },
      }),
    );
    expect(secretWrites()).toHaveLength(0);
    const stored = putCalls()[0].input.Item;
    expect((stored.config as Record<string, unknown>).spaceKeys).toEqual([
      "ENG",
    ]);
  });

  test("rotating one credential field with the endpoint unchanged still merges the stored secret", async () => {
    await handler(
      makeEvent({
        integrationId: "int-1",
        credentials: { apiToken: "ROTATED" },
      }),
    );
    const written = JSON.parse(secretWrites()[0].input.SecretString);
    expect(written.apiToken).toBe("ROTATED");
    expect(written.email).toBe("a@acme.com");
  });
});
