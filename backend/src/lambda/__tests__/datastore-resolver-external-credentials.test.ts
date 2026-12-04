/**
 * CIT-593: EXTERNAL_* data stores connect through credentials kept in Secrets
 * Manager.
 *
 * An external MongoDB store's connection string travels in the credentials
 * bag, never in config. Under IAM_ROLE auth dispatchCreds() handed the adapter
 * no credentials (no scoped role exists), so createDataStore and
 * testDataStoreConnection failed with "Invalid MongoDB connection string".
 * This suite drives the real adapters and registry through the resolver with
 * the TCP probe and DNS pinned.
 */
const mockDynamoSend = jest.fn();
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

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
    GetCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Get", input })),
    UpdateCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Update", input })),
    DeleteCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Delete", input })),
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
  GetSecretValueCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "GetSecretValue", input })),
  DeleteSecretCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "DeleteSecret", input })),
}));

const mockPolicyManager = {
  getAccountContext: jest
    .fn()
    .mockResolvedValue({ accountId: "123456789012", region: "us-east-1" }),
  ensureRole: jest.fn().mockResolvedValue(undefined),
  assumeScopedRole: jest.fn().mockResolvedValue({
    accessKeyId: "AKID",
    secretAccessKey: "SECRET",
    sessionToken: "TOKEN",
  }),
  deleteRole: jest.fn().mockResolvedValue(undefined),
};
jest.mock("../../utils/policy-manager", () => ({
  PolicyManager: jest.fn().mockImplementation(() => mockPolicyManager),
}));

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("test-uuid") }));

process.env.DATASTORES_TABLE = "TestDataStoresTable";

import net from "net";
import { handler } from "../datastore-resolver";
import { getAdapter } from "../adapters/registry";
import type { ExternalDatabaseAdapter } from "../adapters/external-adapter";

type HandlerEvent = Parameters<typeof handler>[0];

const MONGO_CREDENTIALS = {
  connectionString: "mongodb://svc:pw@db.example.com:27017/app",
};
const PG_CONFIG = { host: "db.example.com", port: 5432 };
const PG_CREDENTIALS = { username: "svc", password: "pw" };

const makeCreateEvent = (input: Record<string, unknown>): HandlerEvent =>
  ({
    info: { fieldName: "createDataStore" },
    arguments: { input },
    identity: { username: "test-user", "custom:organization": "org-test" },
  }) as unknown as HandlerEvent;

const makeEvent = (
  fieldName: string,
  args: Record<string, unknown>,
): HandlerEvent =>
  ({
    info: { fieldName },
    arguments: args,
    identity: { username: "test-user", "custom:organization": "org-test" },
  }) as unknown as HandlerEvent;

function lastUpdateValues(): Record<string, unknown> {
  const updates = mockDynamoSend.mock.calls
    .map((c) => c[0])
    .filter((cmd) => cmd._type === "Update");
  return updates[updates.length - 1].input.ExpressionAttributeValues;
}

let connectSpy: jest.SpyInstance;

describe.each([
  {
    type: "EXTERNAL_MONGODB",
    config: {},
    credentials: MONGO_CREDENTIALS,
  },
  {
    type: "EXTERNAL_POSTGRESQL",
    config: PG_CONFIG,
    credentials: PG_CREDENTIALS,
  },
])(
  "datastore-resolver with $type credentials (CIT-593)",
  ({ type, config, credentials }) => {
    beforeEach(() => {
      jest.clearAllMocks();
      connectSpy = jest
        .spyOn(net.Socket.prototype, "connect")
        .mockImplementation(function (this: net.Socket) {
          process.nextTick(() => this.emit("connect"));
          return this;
        } as unknown as typeof net.Socket.prototype.connect);
      (getAdapter(type) as ExternalDatabaseAdapter)._dnsLookup = async () => [
        "93.184.216.34",
      ];
      mockSecretsSend.mockImplementation(
        (cmd: { _type?: string; input?: Record<string, unknown> }) => {
          if (cmd._type === "CreateSecret") {
            return Promise.resolve({
              ARN: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${cmd.input?.Name}`,
            });
          }
          if (cmd._type === "GetSecretValue") {
            return Promise.resolve({
              SecretString: JSON.stringify(credentials),
            });
          }
          return Promise.resolve({});
        },
      );
      mockDynamoSend.mockImplementation(
        (cmd: { _type?: string; input?: Record<string, unknown> }) => {
          if (cmd._type === "Query") return Promise.resolve({ Items: [] });
          if (cmd._type === "Get") {
            return Promise.resolve({
              Item: {
                dataStoreId: "ds-1",
                type,
                orgId: "org-test",
                config: JSON.stringify(config),
                secretArn: "arn:aws:secretsmanager:us-east-1:1:secret:stored",
                version: 1,
                status: "CONNECTED",
              },
            });
          }
          if (cmd._type === "Update") {
            const values = (cmd.input?.ExpressionAttributeValues ??
              {}) as Record<string, unknown>;
            return Promise.resolve({
              Attributes: {
                dataStoreId: "test-uuid",
                status: values[":status"] ?? "CONNECTED",
                errorMessage: values[":errorMessage"],
                version: 1,
              },
            });
          }
          return Promise.resolve({});
        },
      );
    });

    afterEach(() => {
      connectSpy.mockRestore();
      (getAdapter(type) as ExternalDatabaseAdapter)._dnsLookup = undefined;
    });

    const createInput = () => ({
      name: `my-${type.toLowerCase()}`,
      type,
      category: "EXTERNAL",
      provisionMode: "CONNECT_EXISTING",
      orgId: "org-test",
      config: JSON.stringify(config),
      credentials: JSON.stringify(credentials),
      clientRequestToken: `tok-${type}`,
    });

    test("createDataStore stores the credentials bag in Secrets Manager", async () => {
      await handler(makeCreateEvent(createInput()));

      const create = mockSecretsSend.mock.calls
        .map((c) => c[0])
        .find((cmd) => cmd._type === "CreateSecret");
      expect(create.input.Name).toBe(
        `/citadel/datastores/org-test/${type.toLowerCase()}-test-uuid`,
      );
      expect(JSON.parse(create.input.SecretString)).toEqual(credentials);
    });

    test("createDataStore connects with those credentials and reaches CONNECTED", async () => {
      await handler(makeCreateEvent(createInput()));

      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(lastUpdateValues()[":status"]).toBe("CONNECTED");
      expect(lastUpdateValues()[":secret"]).toContain("secret:");
    });

    test("createDataStore mints no IAM role", async () => {
      await handler(makeCreateEvent(createInput()));

      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
      expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
    });

    test("testDataStoreConnection reads the stored secret, never request input", async () => {
      const result = await handler(
        makeEvent("testDataStoreConnection", { dataStoreId: "ds-1" }),
      );

      const get = mockSecretsSend.mock.calls
        .map((c) => c[0])
        .find((cmd) => cmd._type === "GetSecretValue");
      expect(get.input.SecretId).toBe(
        "arn:aws:secretsmanager:us-east-1:1:secret:stored",
      );
      expect(result).toMatchObject({ success: true });
      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
    });
  },
);
