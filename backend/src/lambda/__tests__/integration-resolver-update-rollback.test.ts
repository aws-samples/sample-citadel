/**
 * updateIntegration compensation (CIT-600, follow-up of PR #834 / CIT-475).
 *
 * An update that changes secrets, the credential provider, the gateway
 * target, SSM parameters and the row is not one transaction. A failure at
 * any step must put back every step that already ran, in reverse order:
 * the row, the SSM parameters, the gateway target, the secret (AWSCURRENT is
 * moved back to the captured version, not rewritten) and the credential
 * provider rebind. A compensation step that itself fails is reported as a
 * partial failure that names what is left inconsistent and points to
 * reconcileIntegration.
 *
 * Also: a Confluence baseUrl change re-syncs the Confluence gateway target.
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

const OLD_KEY = "OLD-STORED-KEY";
const OLD_URL = "https://mcp.example.com/rpc";
const NEW_URL = "https://mcp2.example.com/rpc";
const PROVIDER_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:123456789012:cp/int-2";
const OAUTH_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:123456789012:oauth/int-2";
const OLD_SECRET = JSON.stringify({
  authMethod: "API_KEY",
  apiKey: OLD_KEY,
  serverUrl: OLD_URL,
});
const OLD_VERSION = "ver-old";
const NEW_VERSION = "ver-new";
const SECRET_ARN =
  "arn:aws:secretsmanager:us-east-1:123456789012:secret:mcp-int-2-AbCdEf";

const MCP_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#MCP_SERVER#int-2",
  integrationId: "int-2",
  integrationType: "MCP_SERVER",
  name: "Tools",
  status: "CONNECTED",
  orgId: "org-a",
  config: { serverUrl: OLD_URL },
  secretArn: SECRET_ARN,
  ssmParameterPrefix: "/citadel/integrations/org-a/mcp_server-int-2",
  credentialProviderArn: PROVIDER_ARN,
  credentialProviderType: "API_KEY",
  gatewayTargetId: "target-1",
  targetStatus: "READY",
  agentCoreRegistered: true,
  version: 1,
};

const CONFLUENCE_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:123456789012:cp/int-1";
const CONFLUENCE_OLD_SECRET = JSON.stringify({
  email: "a@acme.com",
  apiToken: "OLD-TOKEN",
  baseUrl: "https://acme.atlassian.net",
});
const CONFLUENCE_ROW = {
  PK: "ORG#org-a",
  SK: "INTEGRATION#CONFLUENCE#int-1",
  integrationId: "int-1",
  integrationType: "CONFLUENCE",
  name: "Wiki",
  status: "CONNECTED",
  orgId: "org-a",
  config: {
    baseUrl: "https://acme.atlassian.net",
    email: "a@acme.com",
    spaceKeys: "ENG",
  },
  secretArn:
    "arn:aws:secretsmanager:us-east-1:123456789012:secret:conf-int-1-AbCdEf",
  ssmParameterPrefix: "/citadel/integrations/org-a/confluence-int-1",
  credentialProviderArn: CONFLUENCE_ARN,
  credentialProviderType: "API_KEY",
  gatewayTargetId: "target-9",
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
let currentSecret: string;
let ssmValues: Record<string, string | undefined>;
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

const API_KEY_CHANGE = () =>
  rebindToNewUrl({ authMethod: "API_KEY", apiKey: "NEW-KEY" });

const CONFLUENCE_CHANGE = () =>
  makeEvent({
    integrationId: "int-1",
    config: { baseUrl: "https://other.atlassian.net", spaceKeys: "OPS" },
    credentials: { email: "b@acme.com", apiToken: "NEW-TOKEN" },
  });

function secretCommands(type: string) {
  return mockSecretsSend.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd._type === type);
}
function putCalls(): Array<{
  input: {
    Item: Record<string, unknown>;
    ConditionExpression?: string;
    ExpressionAttributeValues?: Record<string, unknown>;
  };
}> {
  return mockDynamoSend.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd._type === "Put");
}
function ssmCommands(type: string) {
  return mockSsmSend.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd._type === type);
}

let failOn: (cmd: {
  _type?: string;
  input?: Record<string, unknown>;
}) => Error | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  callOrder.length = 0;
  failOn = () => undefined;
  process.env.GATEWAY_ID_PARAM = "/citadel/gateway-id-test";
  delete process.env.AGENTCORE_GATEWAY_ID;
  currentRow = { ...MCP_ROW, config: { ...MCP_ROW.config } };
  currentSecret = OLD_SECRET;
  ssmValues = {
    "/citadel/gateway-id-test": "gw-1",
    "/citadel/integrations/org-a/mcp_server-int-2/server-url": OLD_URL,
    "/citadel/integrations/org-a/confluence-int-1/base-url":
      "https://acme.atlassian.net",
    "/citadel/integrations/org-a/confluence-int-1/space-keys": "ENG",
  };
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});

  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Query")
      return Promise.resolve({ Items: [{ ...currentRow }] });
    const err = failOn(cmd);
    callOrder.push(
      `ddb:${cmd._type}${cmd._type === "Put" ? `:v${(cmd as { input: { Item: { version: number } } }).input.Item.version}` : ""}`,
    );
    return err ? Promise.reject(err) : Promise.resolve({});
  });
  mockSecretsSend.mockImplementation(
    (cmd: { _type?: string; input?: Record<string, unknown> }) => {
      const stage = cmd._type === "UpdateSecretVersionStage" ? ":stage" : "";
      callOrder.push(`secret:${cmd._type}${stage}`);
      const err = failOn(cmd);
      if (err) return Promise.reject(err);
      if (cmd._type === "GetSecretValue") {
        return Promise.resolve({
          SecretString: currentSecret,
          VersionId: OLD_VERSION,
        });
      }
      if (cmd._type === "UpdateSecret") {
        return Promise.resolve({ VersionId: NEW_VERSION });
      }
      return Promise.resolve({});
    },
  );
  mockSsmSend.mockImplementation(
    (cmd: { _type?: string; input: { Name: string; Value?: string } }) => {
      callOrder.push(`ssm:${cmd._type}:${cmd.input.Name.split("/").pop()}`);
      const err = failOn(cmd);
      if (err) return Promise.reject(err);
      if (cmd._type === "GetParameter") {
        const value = ssmValues[cmd.input.Name];
        if (value === undefined) {
          return Promise.reject(
            Object.assign(new Error("not found"), {
              name: "ParameterNotFound",
            }),
          );
        }
        return Promise.resolve({ Parameter: { Value: value } });
      }
      return Promise.resolve({});
    },
  );
  (provisionCredentialProvider as jest.Mock).mockImplementation(
    (_id: string, type: string) => {
      callOrder.push(`provision:${type}`);
      const err = failOn({ _type: `provision:${type}` });
      if (err) return Promise.reject(err);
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
      const err = failOn({ _type: `deprovision:${type}` });
      return err ? Promise.reject(err) : Promise.resolve();
    },
  );
  (updateGatewayTarget as jest.Mock).mockImplementation(
    (_id: string, payload: { targetConfiguration?: unknown }) => {
      callOrder.push("gateway:update");
      const err = failOn({
        _type: "gateway:update",
        input: payload as unknown as Record<string, unknown>,
      });
      return err ? Promise.reject(err) : Promise.resolve({ status: "READY" });
    },
  );
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("a successful endpoint change captures the secret version first", () => {
  test("reads the current VersionId before it writes the new secret value", async () => {
    await handler(API_KEY_CHANGE());

    const at = (s: string) => callOrder.indexOf(s);
    expect(at("secret:GetSecretValue")).toBeGreaterThanOrEqual(0);
    expect(at("secret:GetSecretValue")).toBeLessThan(at("secret:UpdateSecret"));
    expect(secretCommands("UpdateSecretVersionStage")).toHaveLength(0);
    expect(putCalls()).toHaveLength(1);
  });

  test("the provider rebind runs after the secret version was captured", async () => {
    await handler(API_KEY_CHANGE());

    expect(callOrder.indexOf("secret:GetSecretValue")).toBeLessThan(
      callOrder.indexOf("provision:API_KEY"),
    );
  });
});

describe("failure at the credential provider rebind", () => {
  test("a failed provision restores the previous provider and writes nothing else", async () => {
    let first = true;
    failOn = (cmd) => {
      if (cmd._type === "provision:API_KEY" && first) {
        first = false;
        return new Error("agentcore throttled");
      }
      return undefined;
    };

    await expect(handler(API_KEY_CHANGE())).rejects.toThrow(
      /agentcore throttled/,
    );

    expect(provisionCredentialProvider).toHaveBeenLastCalledWith(
      "int-2",
      "API_KEY",
      { apiKey: OLD_KEY },
    );
    expect(secretCommands("UpdateSecret")).toHaveLength(0);
    expect(secretCommands("UpdateSecretVersionStage")).toHaveLength(0);
    expect(putCalls()).toHaveLength(0);
    expect(ssmCommands("PutParameter")).toHaveLength(0);
  });

  test("a failure after the new provider exists (old type removal) removes the new provider and brings the old back", async () => {
    let failedOnce = false;
    (deprovisionCredentialProvider as jest.Mock).mockImplementation(
      (_id: string, type: string) => {
        callOrder.push(`deprovision:${type}`);
        if (type === "API_KEY" && !failedOnce) {
          failedOnce = true;
          return Promise.reject(new Error("delete denied"));
        }
        return Promise.resolve();
      },
    );

    await expect(handler(rebindToNewUrl(OAUTH_CREDENTIALS))).rejects.toThrow(
      /delete denied/,
    );

    expect(callOrder.filter((s) => /^(de)?provision:/.test(s))).toEqual([
      "provision:OAUTH2",
      "deprovision:API_KEY",
      "provision:API_KEY",
      "deprovision:OAUTH2",
    ]);
    expect(secretCommands("UpdateSecret")).toHaveLength(0);
  });
});

describe("failure at the secret write", () => {
  test("restores the provider; the secret was never written so its version is not touched", async () => {
    failOn = (cmd) =>
      cmd._type === "UpdateSecret"
        ? new Error("secrets manager unavailable")
        : undefined;

    await expect(handler(API_KEY_CHANGE())).rejects.toThrow(
      /secrets manager unavailable/,
    );

    expect(provisionCredentialProvider).toHaveBeenLastCalledWith(
      "int-2",
      "API_KEY",
      { apiKey: OLD_KEY },
    );
    expect(secretCommands("UpdateSecretVersionStage")).toHaveLength(0);
    expect(putCalls()).toHaveLength(0);
  });
});

describe("failure at the SSM write", () => {
  const failServerUrlPut = () => {
    failOn = (cmd) =>
      cmd._type === "PutParameter" &&
      String((cmd.input as { Name: string }).Name).endsWith("/server-url")
        ? new Error("ssm throttled")
        : undefined;
  };

  test("moves AWSCURRENT back to the captured version instead of rewriting the secret", async () => {
    failServerUrlPut();

    await expect(handler(API_KEY_CHANGE())).rejects.toThrow(/ssm throttled/);

    expect(secretCommands("UpdateSecret")).toHaveLength(1);
    const moves = secretCommands("UpdateSecretVersionStage");
    expect(moves).toHaveLength(1);
    expect(moves[0].input).toEqual({
      SecretId: SECRET_ARN,
      VersionStage: "AWSCURRENT",
      MoveToVersionId: OLD_VERSION,
      RemoveFromVersionId: NEW_VERSION,
    });
  });

  test("restores the gateway target to the previous URL and the provider to the previous key", async () => {
    failServerUrlPut();

    await expect(handler(API_KEY_CHANGE())).rejects.toThrow(/ssm throttled/);

    const updates = (updateGatewayTarget as jest.Mock).mock.calls;
    expect(updates).toHaveLength(2);
    expect(updates[0][1].targetConfiguration.mcp.mcpServer.serverUrl).toBe(
      NEW_URL,
    );
    expect(updates[1][0]).toBe("target-1");
    expect(updates[1][1].targetConfiguration.mcp.mcpServer.serverUrl).toBe(
      OLD_URL,
    );
    expect(provisionCredentialProvider).toHaveBeenLastCalledWith(
      "int-2",
      "API_KEY",
      { apiKey: OLD_KEY },
    );
  });

  test("restores an SSM parameter written before the failure to its previous value", async () => {
    currentRow = { ...CONFLUENCE_ROW, config: { ...CONFLUENCE_ROW.config } };
    currentSecret = CONFLUENCE_OLD_SECRET;
    failOn = (cmd) =>
      cmd._type === "PutParameter" &&
      String((cmd.input as { Name: string }).Name).endsWith("/space-keys")
        ? new Error("ssm throttled")
        : undefined;

    await expect(handler(CONFLUENCE_CHANGE())).rejects.toThrow(/ssm throttled/);

    const puts = ssmCommands("PutParameter").map((c) => [
      c.input.Name.split("/").pop(),
      c.input.Value,
    ]);
    // forward base-url, failed space-keys, then base-url put back.
    expect(puts).toEqual([
      ["base-url", "https://other.atlassian.net"],
      ["space-keys", "OPS"],
      ["base-url", "https://acme.atlassian.net"],
    ]);
  });

  test("a parameter that did not exist before is deleted again", async () => {
    currentRow = { ...CONFLUENCE_ROW, config: { ...CONFLUENCE_ROW.config } };
    currentSecret = CONFLUENCE_OLD_SECRET;
    delete ssmValues["/citadel/integrations/org-a/confluence-int-1/base-url"];
    failOn = (cmd) =>
      cmd._type === "PutParameter" &&
      String((cmd.input as { Name: string }).Name).endsWith("/space-keys")
        ? new Error("ssm throttled")
        : undefined;

    await expect(handler(CONFLUENCE_CHANGE())).rejects.toThrow(/ssm throttled/);

    const deletes = ssmCommands("DeleteParameter");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].input.Name).toBe(
      "/citadel/integrations/org-a/confluence-int-1/base-url",
    );
  });
});

describe("failure at the row write", () => {
  test("a conflict leaves the row alone and undoes everything before it, in reverse order", async () => {
    failOn = (cmd) =>
      cmd._type === "Put"
        ? Object.assign(new Error("cond"), {
            name: "ConditionalCheckFailedException",
          })
        : undefined;

    await expect(handler(API_KEY_CHANGE())).rejects.toThrow(
      /modified concurrently/,
    );

    // Only the failed forward Put: the row was never written, so no restore Put.
    expect(putCalls()).toHaveLength(1);
    const order = callOrder.filter((s) =>
      /^(provision|secret:UpdateSecret|gateway|ssm:PutParameter|ddb:Put)/.test(
        s,
      ),
    );
    expect(order).toEqual([
      "provision:API_KEY",
      "secret:UpdateSecret",
      "gateway:update",
      "ssm:PutParameter:server-url",
      "ddb:Put:v2",
      "ssm:PutParameter:server-url",
      "gateway:update",
      "secret:UpdateSecretVersionStage:stage",
      "provision:API_KEY",
    ]);
  });

  test("an ambiguous row error restores the previous row (conditional on the new version) before the other steps", async () => {
    let putCount = 0;
    failOn = (cmd) => {
      if (cmd._type !== "Put") return undefined;
      putCount += 1;
      return putCount === 1 ? new Error("socket hang up") : undefined;
    };

    await expect(handler(API_KEY_CHANGE())).rejects.toThrow(/socket hang up/);

    const puts = putCalls();
    expect(puts).toHaveLength(2);
    expect(puts[1].input.Item).toMatchObject({
      integrationId: "int-2",
      version: 1,
      config: { serverUrl: OLD_URL },
      status: "CONNECTED",
      credentialProviderArn: PROVIDER_ARN,
    });
    expect(puts[1].input.ConditionExpression).toBe("version = :newVersion");
    expect(puts[1].input.ExpressionAttributeValues).toEqual({
      ":newVersion": 2,
    });
    // The row is the first thing restored.
    const afterForward = callOrder.slice(callOrder.indexOf("ddb:Put:v2") + 1);
    expect(afterForward[0]).toBe("ddb:Put:v1");
  });

  test("a restore that finds the row unchanged is not a failure", async () => {
    let putCount = 0;
    failOn = (cmd) => {
      if (cmd._type !== "Put") return undefined;
      putCount += 1;
      if (putCount === 1) return new Error("socket hang up");
      return Object.assign(new Error("cond"), {
        name: "ConditionalCheckFailedException",
      });
    };

    const err = await handler(API_KEY_CHANGE()).catch((e: Error) => e);

    expect((err as Error).message).toMatch(/socket hang up/);
    expect((err as Error).message).not.toMatch(/Rolling back also failed/);
  });
});

describe("compensation is logged per step with the integration id", () => {
  test("each step that runs is logged", async () => {
    failOn = (cmd) =>
      cmd._type === "PutParameter" ? new Error("ssm throttled") : undefined;
    const log = jest.spyOn(console, "log").mockImplementation(() => {});

    await expect(handler(API_KEY_CHANGE())).rejects.toThrow();

    const compensating = log.mock.calls
      .filter(([msg]) =>
        String(msg).includes("Compensating integration update"),
      )
      .map(([, detail]) => detail as { integrationId: string; step: string });
    expect(compensating.map((d) => d.integrationId)).toEqual([
      "int-2",
      "int-2",
      "int-2",
    ]);
    expect(compensating.map((d) => d.step)).toEqual([
      "gateway target",
      "secret version",
      "credential provider",
    ]);
  });
});

describe("a compensation step that fails is a partial failure", () => {
  test("names what is left inconsistent, points to reconcileIntegration and still runs the other steps", async () => {
    failOn = (cmd) => {
      if (cmd._type === "PutParameter") return new Error("ssm throttled");
      if (cmd._type === "UpdateSecretVersionStage")
        return new Error("stage move denied");
      return undefined;
    };

    const err = await handler(API_KEY_CHANGE()).catch((e: Error) => e);

    const message = (err as Error).message;
    expect(message).toMatch(/ssm throttled/);
    expect(message).toMatch(/Rolling back also failed/);
    expect(message).toMatch(/secret version/);
    expect(message).toMatch(/stage move denied/);
    expect(message).toMatch(/int-2/);
    expect(message).toMatch(/reconcileIntegration/);
    // The failing step did not stop the provider from being restored.
    expect(provisionCredentialProvider).toHaveBeenLastCalledWith(
      "int-2",
      "API_KEY",
      { apiKey: OLD_KEY },
    );
  });

  test("a failed provider restore is named too", async () => {
    failOn = (cmd) => {
      if (cmd._type === "UpdateSecret") return new Error("secrets down");
      return undefined;
    };
    (provisionCredentialProvider as jest.Mock)
      .mockResolvedValueOnce({ credentialProviderArn: PROVIDER_ARN })
      .mockRejectedValueOnce(new Error("agentcore down"));

    const err = await handler(API_KEY_CHANGE()).catch((e: Error) => e);

    expect((err as Error).message).toMatch(/secrets down/);
    expect((err as Error).message).toMatch(/credential provider/);
    expect((err as Error).message).toMatch(/agentcore down/);
    expect((err as Error).message).toMatch(/reconcileIntegration/);
  });
});

describe("a Confluence baseUrl change re-syncs the Confluence gateway target", () => {
  beforeEach(() => {
    currentRow = { ...CONFLUENCE_ROW, config: { ...CONFLUENCE_ROW.config } };
    currentSecret = CONFLUENCE_OLD_SECRET;
  });

  test("the target is updated with the same OpenAPI payload a connect would create", async () => {
    await handler(CONFLUENCE_CHANGE());

    expect(updateGatewayTarget).toHaveBeenCalledTimes(1);
    const [targetId, payload] = (updateGatewayTarget as jest.Mock).mock
      .calls[0];
    expect(targetId).toBe("target-9");
    expect(payload).toMatchObject({
      gatewayIdentifier: "gw-1",
      name: "confluence-int-1",
      targetConfiguration: {
        mcp: {
          openApiSchema: {
            s3: {
              uri: "s3://citadel-schemas-dev-123456789012-us-east-1/confluence-openapi.json",
              bucketOwnerAccountId: "123456789012",
            },
          },
        },
      },
      credentialProviderConfigurations: [
        {
          credentialProviderType: "API_KEY",
          credentialProvider: {
            apiKeyCredentialProvider: {
              providerArn: PROVIDER_ARN,
              credentialPrefix: "Basic",
            },
          },
        },
      ],
    });
  });

  test("a failed target update rolls the change back", async () => {
    failOn = (cmd) =>
      cmd._type === "gateway:update"
        ? new Error("gateway throttled")
        : undefined;

    await expect(handler(CONFLUENCE_CHANGE())).rejects.toThrow(
      /gateway throttled/,
    );

    expect(putCalls()).toHaveLength(0);
    expect(secretCommands("UpdateSecretVersionStage")).toHaveLength(1);
  });

  test("a row with no gateway target does not touch the gateway", async () => {
    delete currentRow.gatewayTargetId;
    currentRow.status = "CONFIGURED";

    await handler(CONFLUENCE_CHANGE());

    expect(updateGatewayTarget).not.toHaveBeenCalled();
  });

  test("an update that keeps the baseUrl leaves the target alone", async () => {
    await handler(makeEvent({ integrationId: "int-1", name: "Renamed" }));

    expect(updateGatewayTarget).not.toHaveBeenCalled();
  });
});
