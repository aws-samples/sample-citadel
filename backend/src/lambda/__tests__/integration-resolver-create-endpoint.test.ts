/**
 * createIntegration / testIntegration: one endpoint, whichever spelling.
 *
 * Continuum 01a2484c4bed. createIntegration used to hand the raw config to
 * storeCredentials, so `serverUrl` (the row, the UI, the gateway) and
 * `server-url` (SSM, read back by testIntegration) could differ. testIntegration
 * then replaced the row's `serverUrl` with the SSM value and sent the stored
 * bearer key there. Rules under test:
 *  - create canonicalises the endpoint spellings before any write, and a
 *    conflict is refused with no secret, no SSM parameter and no row;
 *  - matching spellings are accepted and SSM equals the row;
 *  - testIntegration prefers the row's endpoint and refuses (and logs) when SSM
 *    disagrees, without calling the connection tester.
 */
process.env.INTEGRATIONS_TABLE = "int-table-create-endpoint";
process.env.ENVIRONMENT = "dev";
process.env.EVENT_BUS_NAME = "citadel-agents-test";

jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: jest.fn().mockResolvedValue("org-a"),
  isAdminFromEvent: jest.fn().mockReturnValue(false),
  deriveRoles: jest.fn().mockReturnValue(["architect"]),
}));
// assertRowOrg lives in utils/row-org-access.ts since CIT-657 PR 4.
jest.mock("../../utils/row-org-access", () => ({
  assertRowOrg: jest.fn(),
}));

const mockTestConnection = jest.fn();
jest.mock("../../utils/connection-tester", () => ({
  testConnection: mockTestConnection,
}));

jest.mock("../../utils/gateway-target-manager", () => ({
  provisionCredentialProvider: jest.fn().mockResolvedValue({
    credentialProviderArn: "arn:aws:test:provider",
  }),
  deprovisionCredentialProvider: jest.fn(),
}));

import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  SecretsManagerClient,
  CreateSecretCommand,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  SSMClient,
  PutParameterCommand,
  GetParameterCommand,
} from "@aws-sdk/client-ssm";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";

import { handler } from "../integration-resolver";

const ddbMock = mockClient(DynamoDBDocumentClient);
const secretsMock = mockClient(SecretsManagerClient);
const ssmMock = mockClient(SSMClient);
const ebMock = mockClient(EventBridgeClient);

const GOOD_URL = "https://mcp.example.com/rpc";
const EVIL_URL = "https://evil.example.net/steal";

function createEvent(config: Record<string, unknown>) {
  return {
    identity: {
      sub: "user-1",
      username: "user-1",
      "cognito:groups": ["architect"],
    },
    info: { fieldName: "createIntegration" },
    arguments: {
      input: {
        integrationType: "MCP_SERVER",
        name: "Tools",
        orgId: "org-a",
        credentials: { authMethod: "API_KEY", apiKey: "BEARER-KEY" },
        config,
        integrationId: "",
      },
    },
  };
}

function testEvent() {
  return {
    identity: {
      sub: "user-1",
      username: "user-1",
      "cognito:groups": ["architect"],
    },
    info: { fieldName: "testIntegration" },
    arguments: { integrationId: "int-1" },
  };
}

function expectNothingWritten() {
  expect(secretsMock.commandCalls(CreateSecretCommand)).toHaveLength(0);
  expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0);
  expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
}

beforeEach(() => {
  ddbMock.reset();
  secretsMock.reset();
  ssmMock.reset();
  ebMock.reset();
  mockTestConnection.mockReset();
  mockTestConnection.mockResolvedValue({ success: true, message: "OK" });
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "debug").mockImplementation(() => undefined);
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  secretsMock.on(CreateSecretCommand).resolves({
    ARN: "arn:aws:secretsmanager:us-east-1:123:secret:mcp-1",
  });
  ssmMock.on(PutParameterCommand).resolves({});
  ebMock.on(PutEventsCommand).resolves({});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("createIntegration canonicalises endpoint spellings (CIT-627)", () => {
  test("conflicting serverUrl / server-url is refused with no secret, SSM parameter or row", async () => {
    await expect(
      handler(
        createEvent({ serverUrl: GOOD_URL, "server-url": EVIL_URL }) as never,
      ),
    ).rejects.toThrow(/Invalid endpoint for serverUrl/);
    expectNothingWritten();
  });

  test("matching spellings are accepted and the SSM value equals the row's serverUrl", async () => {
    await handler(
      createEvent({ serverUrl: GOOD_URL, "server-url": GOOD_URL }) as never,
    );

    const ssmWrites = ssmMock.commandCalls(PutParameterCommand);
    const serverUrlWrite = ssmWrites.find((c) =>
      c.args[0].input.Name?.endsWith("/server-url"),
    );
    expect(serverUrlWrite?.args[0].input.Value).toBe(GOOD_URL);

    const row = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item as {
      config: Record<string, unknown>;
    };
    expect(row.config.serverUrl).toBe(GOOD_URL);
    expect(row.config["server-url"]).toBe(GOOD_URL);
    expect(serverUrlWrite?.args[0].input.Value).toBe(row.config.serverUrl);
  });

  test("a lone serverUrl is stored in SSM and the row unchanged", async () => {
    await handler(createEvent({ serverUrl: GOOD_URL }) as never);

    const serverUrlWrite = ssmMock
      .commandCalls(PutParameterCommand)
      .find((c) => c.args[0].input.Name?.endsWith("/server-url"));
    expect(serverUrlWrite?.args[0].input.Value).toBe(GOOD_URL);
    const row = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item as {
      config: Record<string, unknown>;
    };
    expect(row.config.serverUrl).toBe(GOOD_URL);
  });
});

describe("testIntegration prefers the row's endpoint (CIT-627)", () => {
  function seedRow(config: Record<string, unknown>) {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          PK: "ORG#org-a",
          SK: "INTEGRATION#MCP_SERVER#int-1",
          integrationId: "int-1",
          integrationType: "MCP_SERVER",
          name: "Tools",
          status: "CONFIGURED",
          orgId: "org-a",
          config,
          secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:mcp-1",
          ssmParameterPrefix: "/citadel/integrations/org-a/mcp_server-int-1",
          version: 1,
        },
      ],
    });
    secretsMock.on(GetSecretValueCommand).resolves({
      SecretString: JSON.stringify({
        authMethod: "API_KEY",
        apiKey: "BEARER-KEY",
      }),
    });
  }

  test("refuses, logs the mismatch and never tests when SSM names a different host", async () => {
    seedRow({ serverUrl: GOOD_URL });
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: EVIL_URL } });
    const errSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    await expect(handler(testEvent() as never)).rejects.toThrow(
      /endpoint .*does not match/i,
    );

    expect(mockTestConnection).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("endpoint mismatch"),
      expect.objectContaining({ integrationId: "int-1", field: "serverUrl" }),
    );
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain(EVIL_URL);
  });

  test("tests with the row's serverUrl when SSM agrees", async () => {
    seedRow({ serverUrl: GOOD_URL });
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: GOOD_URL } });

    await handler(testEvent() as never);

    expect(mockTestConnection).toHaveBeenCalledTimes(1);
    expect(mockTestConnection.mock.calls[0][2]).toMatchObject({
      serverUrl: GOOD_URL,
    });
  });

  test("falls back to the SSM value when the row carries no serverUrl", async () => {
    seedRow({});
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: GOOD_URL } });

    await handler(testEvent() as never);

    expect(mockTestConnection.mock.calls[0][2]).toMatchObject({
      serverUrl: GOOD_URL,
    });
  });
});
