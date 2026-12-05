/**
 * Follow-ups of the integration credential binding (CIT-475).
 *
 * 1. An MCP endpoint change must move the live AgentCore gateway target to the
 *    new serverUrl (and the new provider / OAuth settings) in the same
 *    request. The target used to keep the old URL.
 * 2. The credential provider rebind must not outlive a failed update: when the
 *    secret write (or the gateway target update) fails after the provider was
 *    rebound, the provider is moved back to the previous credentials.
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

// The real payload builder runs, so the test sees the exact wire payload the
// gateway would receive; only the calls that reach AWS are replaced.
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
delete process.env.AGENTCORE_GATEWAY_ID;

import { handler } from "../integration-resolver";
import {
  provisionCredentialProvider,
  deprovisionCredentialProvider,
  updateGatewayTarget,
} from "../../utils/gateway-target-manager";

type HandlerEvent = Parameters<typeof handler>[0];

const OLD_KEY = "OLD-STORED-KEY";
const OLD_URL = "https://mcp.example.com/rpc";
const NEW_URL = "https://mcp2.example.com/rpc";
const PROVIDER_ARN = "arn:aws:bedrock-agentcore:us-east-1:123:cp/int-2";
const OAUTH_ARN = "arn:aws:bedrock-agentcore:us-east-1:123:oauth/int-2";
const OLD_SECRET = JSON.stringify({
  authMethod: "API_KEY",
  apiKey: OLD_KEY,
  serverUrl: OLD_URL,
});

const LIVE_MCP_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#MCP_SERVER#int-2",
  integrationId: "int-2",
  integrationType: "MCP_SERVER",
  name: "Tools",
  status: "CONNECTED",
  orgId: "org-a",
  config: { serverUrl: OLD_URL },
  secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:mcp-int-2-AbCdEf",
  ssmParameterPrefix: "/citadel/integrations/org-a/mcp_server-int-2",
  credentialProviderArn: PROVIDER_ARN,
  credentialProviderType: "API_KEY",
  gatewayTargetId: "target-1",
  targetStatus: "READY",
  agentCoreRegistered: true,
  version: 1,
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
  secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:conf-int-1-AbCdEf",
  ssmParameterPrefix: "/citadel/integrations/org-a/confluence-int-1",
  credentialProviderArn: "arn:aws:bedrock-agentcore:us-east-1:123:cp/int-1",
  credentialProviderType: "API_KEY",
  gatewayTargetId: "target-9",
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

const rebindToNewUrl = (credentials: Record<string, unknown>) =>
  makeEvent({
    integrationId: "int-2",
    config: { serverUrl: NEW_URL },
    credentials,
  });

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

function ssmCommands(type: string) {
  return mockSsmSend.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd._type === type);
}

function expectNoRowOrSsmWrites() {
  expect(putCalls()).toHaveLength(0);
  expect(ssmCommands("PutParameter")).toHaveLength(0);
}

beforeEach(() => {
  jest.clearAllMocks();
  callOrder.length = 0;
  process.env.GATEWAY_ID_PARAM = "/citadel/gateway-id-test";
  delete process.env.AGENTCORE_GATEWAY_ID;
  currentRow = { ...LIVE_MCP_ROW, config: { ...LIVE_MCP_ROW.config } };
  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Query")
      return Promise.resolve({ Items: [{ ...currentRow }] });
    callOrder.push(`ddb:${cmd._type}`);
    return Promise.resolve({});
  });
  mockSecretsSend.mockImplementation((cmd: { _type?: string }) => {
    callOrder.push(`secret:${cmd._type}`);
    if (cmd._type === "GetSecretValue") {
      return Promise.resolve({
        SecretString: OLD_SECRET,
        VersionId: "ver-old",
      });
    }
    return Promise.resolve({});
  });
  mockSsmSend.mockImplementation((cmd: { _type?: string }) => {
    callOrder.push(`ssm:${cmd._type}`);
    if (cmd._type === "GetParameter") {
      return Promise.resolve({ Parameter: { Value: "gw-1" } });
    }
    return Promise.resolve({});
  });
  (provisionCredentialProvider as jest.Mock).mockImplementation(
    (_id: string, type: string) => {
      callOrder.push(`provision:${type}`);
      return Promise.resolve({
        credentialProviderArn: type === "OAUTH2" ? OAUTH_ARN : PROVIDER_ARN,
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
  (updateGatewayTarget as jest.Mock).mockImplementation(() => {
    callOrder.push("gateway:update");
    return Promise.resolve({ status: "READY" });
  });
});

describe("an MCP endpoint change updates the live gateway target (CIT-475)", () => {
  test("the target is moved to the new serverUrl with the rebound API key provider", async () => {
    await handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" }));

    expect(updateGatewayTarget).toHaveBeenCalledTimes(1);
    const [targetId, payload] = (updateGatewayTarget as jest.Mock).mock
      .calls[0];
    expect(targetId).toBe("target-1");
    expect(payload).toMatchObject({
      gatewayIdentifier: "gw-1",
      name: "integration-int-2",
      targetConfiguration: { mcp: { mcpServer: { serverUrl: NEW_URL } } },
      credentialProviderConfigurations: [
        {
          credentialProviderType: "API_KEY",
          credentialProvider: {
            apiKeyCredentialProvider: { providerArn: PROVIDER_ARN },
          },
        },
      ],
    });
  });

  test("the update runs after the provider rebind and the secret write, before the row write", async () => {
    await handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" }));

    const at = (step: string) => callOrder.indexOf(step);
    expect(at("provision:API_KEY")).toBeGreaterThanOrEqual(0);
    expect(at("provision:API_KEY")).toBeLessThan(at("secret:UpdateSecret"));
    expect(at("secret:UpdateSecret")).toBeLessThan(at("gateway:update"));
    expect(at("gateway:update")).toBeLessThan(at("ddb:Put"));
  });

  test("the gateway id is read from the SSM parameter named by GATEWAY_ID_PARAM", async () => {
    await handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" }));

    const reads = ssmCommands("GetParameter").filter(
      (c) => c.input.Name === "/citadel/gateway-id-test",
    );
    expect(reads).toHaveLength(1);
  });

  test("an OAUTH2 change carries the new scopes, grant type and provider", async () => {
    await handler(rebindToNewUrl(OAUTH_CREDENTIALS));

    const payload = (updateGatewayTarget as jest.Mock).mock.calls[0][1];
    expect(payload.credentialProviderConfigurations).toEqual([
      {
        credentialProviderType: "OAUTH",
        credentialProvider: {
          oauthCredentialProvider: {
            providerArn: OAUTH_ARN,
            scopes: ["tools.read"],
            grantType: "CLIENT_CREDENTIALS",
          },
        },
      },
    ]);
  });

  test("a switch to CUSTOM auth sends a target without credential providers", async () => {
    await handler(rebindToNewUrl({ authMethod: "CUSTOM" }));

    const payload = (updateGatewayTarget as jest.Mock).mock.calls[0][1];
    expect(payload.credentialProviderConfigurations).toEqual([]);
    expect(payload.targetConfiguration.mcp.mcpServer.serverUrl).toBe(NEW_URL);
  });

  test("the row keeps the target id and records the status the gateway returned", async () => {
    (updateGatewayTarget as jest.Mock).mockResolvedValue({
      status: "UPDATING",
    });

    await handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" }));

    const stored = putCalls()[0].input.Item;
    expect(stored.gatewayTargetId).toBe("target-1");
    expect(stored.targetStatus).toBe("UPDATING");
    expect((stored.config as Record<string, unknown>).serverUrl).toBe(NEW_URL);
  });

  test("an authorization URL returned by the gateway is kept for the user to complete", async () => {
    (updateGatewayTarget as jest.Mock).mockResolvedValue({
      status: "UPDATE_PENDING_AUTH",
      authorizationUrl: "https://idp.example.com/authorize?x=1",
    });

    await handler(rebindToNewUrl(OAUTH_CREDENTIALS));

    const stored = putCalls()[0].input.Item;
    expect(stored.targetStatus).toBe("UPDATE_PENDING_AUTH");
    expect(stored.authorizationUrl).toBe(
      "https://idp.example.com/authorize?x=1",
    );
  });

  test("a target that no longer exists does not fail the update", async () => {
    const notFound = Object.assign(new Error("gone"), {
      name: "ResourceNotFoundException",
    });
    (updateGatewayTarget as jest.Mock).mockRejectedValue(notFound);

    await expect(
      handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" })),
    ).resolves.toBeDefined();
    expect(putCalls()).toHaveLength(1);
  });

  test("an integration with no gateway target does not touch the gateway", async () => {
    currentRow = { ...LIVE_MCP_ROW, config: { ...LIVE_MCP_ROW.config } };
    delete currentRow.gatewayTargetId;
    currentRow.status = "CONFIGURED";

    await handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" }));

    expect(updateGatewayTarget).not.toHaveBeenCalled();
    expect(
      ssmCommands("GetParameter").filter(
        (c) => c.input.Name === "/citadel/gateway-id-test",
      ),
    ).toHaveLength(0);
  });

  test("a DISCONNECTED integration with a stale target id does not touch the gateway", async () => {
    currentRow = {
      ...LIVE_MCP_ROW,
      config: { ...LIVE_MCP_ROW.config },
      status: "DISCONNECTED",
      agentCoreRegistered: false,
    };

    await handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" }));

    expect(updateGatewayTarget).not.toHaveBeenCalled();
  });

  test("an update that does not change the endpoint leaves the target alone", async () => {
    await handler(makeEvent({ integrationId: "int-2", name: "Renamed" }));

    expect(updateGatewayTarget).not.toHaveBeenCalled();
  });

  test("a CONFLUENCE endpoint change updates the Confluence target, not an MCP one (CIT-600)", async () => {
    currentRow = { ...CONFLUENCE_ROW, config: { ...CONFLUENCE_ROW.config } };

    await handler(
      makeEvent({
        integrationId: "int-1",
        config: { baseUrl: "https://other.atlassian.net" },
        credentials: { email: "b@acme.com", apiToken: "NEW-TOKEN" },
      }),
    );

    expect(updateGatewayTarget).toHaveBeenCalledTimes(1);
    const [targetId, payload] = (updateGatewayTarget as jest.Mock).mock
      .calls[0];
    expect(targetId).toBe("target-9");
    expect(payload.name).toBe("confluence-int-1");
    expect(payload.targetConfiguration.mcp.openApiSchema).toBeDefined();
    expect(payload.targetConfiguration.mcp.mcpServer).toBeUndefined();
  });
});

describe("a failed gateway target update rolls the change back", () => {
  beforeEach(() => {
    (updateGatewayTarget as jest.Mock).mockRejectedValue(
      new Error("gateway throttled"),
    );
  });

  test("rejects with the gateway error and writes no row or SSM parameter", async () => {
    await expect(
      handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" })),
    ).rejects.toThrow(/gateway throttled/);
    expectNoRowOrSsmWrites();
  });

  test("moves the secret back to its previous version and restores the previous provider credentials", async () => {
    await expect(
      handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" })),
    ).rejects.toThrow();

    // The secret is not rewritten: AWSCURRENT is moved back (CIT-600).
    expect(secretCommands("UpdateSecret")).toHaveLength(1);
    const moves = secretCommands("UpdateSecretVersionStage");
    expect(moves).toHaveLength(1);
    expect(moves[0].input).toMatchObject({
      VersionStage: "AWSCURRENT",
      MoveToVersionId: "ver-old",
    });
    expect(provisionCredentialProvider).toHaveBeenLastCalledWith(
      "int-2",
      "API_KEY",
      { apiKey: OLD_KEY },
    );
  });

  test("a failure to read the gateway id also rolls the rebind back", async () => {
    mockSsmSend.mockImplementation((cmd: { _type?: string }) =>
      cmd._type === "GetParameter"
        ? Promise.reject(new Error("ssm denied"))
        : Promise.resolve({}),
    );

    await expect(
      handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" })),
    ).rejects.toThrow(/ssm denied/);
    expect(updateGatewayTarget).not.toHaveBeenCalled();
    expect(provisionCredentialProvider).toHaveBeenLastCalledWith(
      "int-2",
      "API_KEY",
      { apiKey: OLD_KEY },
    );
    expectNoRowOrSsmWrites();
  });
});

describe("a failed secret write after a provider rebind rolls the rebind back (CIT-475)", () => {
  function failSecretUpdateOnce() {
    let failed = false;
    mockSecretsSend.mockImplementation((cmd: { _type?: string }) => {
      callOrder.push(`secret:${cmd._type}`);
      if (cmd._type === "GetSecretValue") {
        return Promise.resolve({
          SecretString: OLD_SECRET,
          VersionId: "ver-old",
        });
      }
      if (cmd._type === "UpdateSecret" && !failed) {
        failed = true;
        return Promise.reject(new Error("secrets manager unavailable"));
      }
      return Promise.resolve({});
    });
  }

  test("API_KEY: the provider is re-provisioned with the previous key and the error is surfaced", async () => {
    failSecretUpdateOnce();

    await expect(
      handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" })),
    ).rejects.toThrow(/secrets manager unavailable/);

    const calls = (provisionCredentialProvider as jest.Mock).mock.calls;
    expect(calls).toEqual([
      ["int-2", "API_KEY", { apiKey: "NEW-KEY" }],
      ["int-2", "API_KEY", { apiKey: OLD_KEY }],
    ]);
    expectNoRowOrSsmWrites();
    expect(updateGatewayTarget).not.toHaveBeenCalled();
  });

  test("switch to OAUTH2: the new provider is removed and the API key provider comes back", async () => {
    failSecretUpdateOnce();

    await expect(handler(rebindToNewUrl(OAUTH_CREDENTIALS))).rejects.toThrow(
      /secrets manager unavailable/,
    );

    // Forward: OAUTH2 created, API_KEY removed. Back: API_KEY created from the
    // previous secret, OAUTH2 removed.
    expect(callOrder.filter((s) => /^(de)?provision:/.test(s))).toEqual([
      "provision:OAUTH2",
      "deprovision:API_KEY",
      "provision:API_KEY",
      "deprovision:OAUTH2",
    ]);
    expect(provisionCredentialProvider).toHaveBeenLastCalledWith(
      "int-2",
      "API_KEY",
      { apiKey: OLD_KEY },
    );
    expectNoRowOrSsmWrites();
  });

  test("switch to CUSTOM: the removed API key provider is created again", async () => {
    failSecretUpdateOnce();

    await expect(
      handler(rebindToNewUrl({ authMethod: "CUSTOM" })),
    ).rejects.toThrow(/secrets manager unavailable/);

    expect(callOrder.filter((s) => /^(de)?provision:/.test(s))).toEqual([
      "deprovision:API_KEY",
      "provision:API_KEY",
    ]);
  });

  test("the original error still surfaces when the rollback also fails, with a note for the operator", async () => {
    failSecretUpdateOnce();
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (provisionCredentialProvider as jest.Mock)
      .mockResolvedValueOnce({ credentialProviderArn: PROVIDER_ARN })
      .mockRejectedValueOnce(new Error("agentcore down"));

    await expect(
      handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" })),
    ).rejects.toThrow(
      /secrets manager unavailable.*credential provider.*agentcore down/s,
    );
    errSpy.mockRestore();
  });

  test("an integration without a credential provider has nothing to roll back", async () => {
    currentRow = { ...ZENDESK_ROW, config: { ...ZENDESK_ROW.config } };
    failSecretUpdateOnce();

    await expect(
      handler(
        makeEvent({
          integrationId: "int-3",
          config: { subdomain: "other" },
          credentials: { email: "a@acme.com", apiToken: "T" },
        }),
      ),
    ).rejects.toThrow(/secrets manager unavailable/);

    expect(provisionCredentialProvider).not.toHaveBeenCalled();
    expect(deprovisionCredentialProvider).not.toHaveBeenCalled();
  });

  test("when the previous secret cannot be read, the update is refused before anything changes", async () => {
    mockSecretsSend.mockImplementation((cmd: { _type?: string }) =>
      cmd._type === "GetSecretValue"
        ? Promise.reject(new Error("get denied"))
        : Promise.resolve({}),
    );

    await expect(
      handler(rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" })),
    ).rejects.toThrow(/get denied/);

    expect(provisionCredentialProvider).not.toHaveBeenCalled();
    expect(secretCommands("UpdateSecret")).toHaveLength(0);
    expectNoRowOrSsmWrites();
  });
});
