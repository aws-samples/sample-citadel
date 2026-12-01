/**
 * createIntegration / updateIntegration are registry-style writes: the
 * caller must hold registry:create / registry:update (architect, admin).
 * A read-only role (developer) or a role with no registry grant
 * (project_manager) is refused before any Secrets Manager, SSM, or DynamoDB
 * write, mirroring the UnauthorizedError shape the other resolvers use.
 *
 * deleteIntegration, connectIntegration, disconnectIntegration and
 * testIntegration also change state or send the stored secret to the
 * configured host, so they require registry:update and are refused before
 * the row is read or any event, secret, SSM or DynamoDB call is made.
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
import { storeCredentials } from "../../utils/credential-manager";
import { provisionCredentialProvider } from "../../utils/gateway-target-manager";

type HandlerEvent = Parameters<typeof handler>[0];

const ROW = {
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

function identity(groups: string[]) {
  return {
    sub: "user-1",
    username: "user-1",
    "custom:organization": "org-a",
    "cognito:groups": groups,
  };
}

function createEvent(groups: string[]): HandlerEvent {
  return {
    info: { fieldName: "createIntegration" },
    arguments: {
      input: {
        orgId: "org-a",
        integrationType: "CONFLUENCE",
        name: "Wiki",
        config: { baseUrl: "https://acme.atlassian.net", email: "a@acme.com" },
        credentials: { email: "a@acme.com", apiToken: "tok" },
      },
    },
    identity: identity(groups),
  } as unknown as HandlerEvent;
}

function updateEvent(groups: string[]): HandlerEvent {
  return {
    info: { fieldName: "updateIntegration" },
    arguments: { input: { integrationId: "int-1", name: "Renamed" } },
    identity: identity(groups),
  } as unknown as HandlerEvent;
}

function lifecycleEvent(fieldName: string, groups: string[]): HandlerEvent {
  return {
    info: { fieldName },
    arguments: { integrationId: "int-1" },
    identity: identity(groups),
  } as unknown as HandlerEvent;
}

function writeCalls() {
  const secretWrites = mockSecretsSend.mock.calls.filter(
    ([cmd]) => cmd._type === "CreateSecret" || cmd._type === "UpdateSecret",
  );
  const puts = mockDynamoSend.mock.calls.filter(([cmd]) => cmd._type === "Put");
  return { secretWrites, puts, ssm: mockSsmSend.mock.calls };
}

let currentStatus = "CONFIGURED";

beforeEach(() => {
  jest.clearAllMocks();
  currentStatus = "CONFIGURED";
  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Query")
      return Promise.resolve({ Items: [{ ...ROW, status: currentStatus }] });
    return Promise.resolve({});
  });
  mockSecretsSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "CreateSecret")
      return Promise.resolve({ ARN: ROW.secretArn });
    if (cmd._type === "GetSecretValue")
      return Promise.resolve({
        SecretString: JSON.stringify({
          email: "a@acme.com",
          apiToken: "old",
          baseUrl: "https://acme.atlassian.net",
        }),
      });
    return Promise.resolve({});
  });
  mockSsmSend.mockResolvedValue({});
  mockEventBridgeSend.mockResolvedValue({});
  (provisionCredentialProvider as jest.Mock).mockResolvedValue({
    credentialProviderArn: "arn:aws:bedrock-agentcore:us-east-1:123:cp/x",
  });
  (storeCredentials as jest.Mock).mockResolvedValue({
    secretArn: ROW.secretArn,
    ssmParameterPrefix: ROW.ssmParameterPrefix,
  });
});

describe("integration writes require the registry write permission", () => {
  describe.each([["developer"], ["project_manager"], [""]])(
    "caller role %p",
    (role) => {
      const groups = role ? [role] : [];

      test("createIntegration is denied with no writes", async () => {
        await expect(handler(createEvent(groups))).rejects.toThrow(
          /UnauthorizedError: registry:create permission required/,
        );
        const w = writeCalls();
        expect(w.secretWrites).toHaveLength(0);
        expect(w.puts).toHaveLength(0);
        expect(w.ssm).toHaveLength(0);
      });

      test("updateIntegration is denied with no writes", async () => {
        await expect(handler(updateEvent(groups))).rejects.toThrow(
          /UnauthorizedError: registry:update permission required/,
        );
        const w = writeCalls();
        expect(w.secretWrites).toHaveLength(0);
        expect(w.puts).toHaveLength(0);
        expect(w.ssm).toHaveLength(0);
      });
    },
  );

  describe.each([["architect"], ["admin"]])("caller role %p", (role) => {
    test("createIntegration succeeds", async () => {
      await expect(handler(createEvent([role]))).resolves.toBeDefined();
      expect(writeCalls().puts).toHaveLength(1);
    });

    test("updateIntegration succeeds", async () => {
      await expect(handler(updateEvent([role]))).resolves.toBeDefined();
      expect(writeCalls().puts).toHaveLength(1);
    });
  });

  test("a role named editor (not a platform role) is denied", async () => {
    await expect(handler(createEvent(["editor"]))).rejects.toThrow(
      /UnauthorizedError/,
    );
  });
});

describe("integration lifecycle mutations require the registry write permission", () => {
  const LIFECYCLE_FIELDS = [
    "deleteIntegration",
    "connectIntegration",
    "disconnectIntegration",
    "testIntegration",
  ];

  describe.each(LIFECYCLE_FIELDS)("%s", (fieldName) => {
    // disconnect is only valid from CONNECTED; the others from CONFIGURED.
    const startStatus =
      fieldName === "disconnectIntegration" ? "CONNECTED" : "CONFIGURED";

    describe.each([["developer"], ["project_manager"], [""]])(
      "caller role %p",
      (role) => {
        test("is denied before the row is read or any side effect runs", async () => {
          currentStatus = startStatus;
          await expect(
            handler(lifecycleEvent(fieldName, role ? [role] : [])),
          ).rejects.toThrow(
            /UnauthorizedError: registry:update permission required/,
          );
          expect(mockDynamoSend).not.toHaveBeenCalled();
          expect(mockSecretsSend).not.toHaveBeenCalled();
          expect(mockSsmSend).not.toHaveBeenCalled();
          expect(mockEventBridgeSend).not.toHaveBeenCalled();
        });
      },
    );

    describe.each([["architect"], ["admin"]])("caller role %p", (role) => {
      test("is allowed", async () => {
        currentStatus = startStatus;
        mockSecretsSend.mockImplementation(() =>
          Promise.resolve({ SecretString: JSON.stringify({ apiToken: "t" }) }),
        );
        await expect(
          handler(lifecycleEvent(fieldName, [role])),
        ).resolves.toBeDefined();
      });
    });
  });
});
