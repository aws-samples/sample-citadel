/**
 * CIT-572: Snowflake and Databricks data stores connect through credentials
 * kept in Secrets Manager.
 *
 * Both specs used to declare IAM_ROLE auth with empty policies. For an
 * IAM_ROLE adapter dispatchCreds() hands the adapter only platform-vended
 * scoped credentials, and an empty policy set vends none, so the adapter got
 * `undefined` and testConnection threw for a missing username/password or
 * token. They now declare BASIC_AUTH and BEARER_TOKEN: createDataStore stores
 * the credentials bag in Secrets Manager under the org's path, and the later
 * connect/test calls read it back from the stored secretArn (never from the
 * request).
 *
 * This suite drives the real adapters (and real registry) through the
 * resolver with the vendor SDKs mocked.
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

const mockSnowflakeConnect = jest.fn();
const mockSnowflakeCreateConnection = jest.fn();
jest.mock("snowflake-sdk", () => ({
  createConnection: (...args: unknown[]) => {
    mockSnowflakeCreateConnection(...args);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("../adapters/__tests__/helpers/sdk-mock-shapes").fakeSnowflakeConnection(
      mockSnowflakeConnect,
      jest.fn(),
      args[0],
    );
  },
}));

const mockDatabricksConnect = jest.fn();
jest.mock("@databricks/sql", () => ({
  DBSQLClient: jest.fn().mockImplementation(() =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("../adapters/__tests__/helpers/sdk-mock-shapes").fakeDatabricksClient(
      mockDatabricksConnect,
      jest.fn().mockResolvedValue(undefined),
    ),
  ),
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

import { handler } from "../datastore-resolver";
import { stubPublicDns } from "../adapters/__tests__/helpers/public-dns";

type HandlerEvent = Parameters<typeof handler>[0];

const SNOWFLAKE_CONFIG = {
  accountIdentifier: "myaccount",
  warehouse: "COMPUTE_WH",
  database: "MY_DB",
};
const SNOWFLAKE_CREDENTIALS = { username: "svc-user", password: "pw-123" };
const DATABRICKS_CONFIG = {
  host: "myworkspace.cloud.databricks.com",
  httpPath: "/sql/1.0/warehouses/abc123",
};
const DATABRICKS_CREDENTIALS = { token: "dapi-token-123" };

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

describe.each([
  {
    type: "SNOWFLAKE",
    config: SNOWFLAKE_CONFIG,
    credentials: SNOWFLAKE_CREDENTIALS,
    sdkConnect: mockSnowflakeConnect,
    sdkWasGiven: () => mockSnowflakeCreateConnection.mock.calls[0]?.[0],
    expectedSdkArgs: {
      username: "svc-user",
      password: "pw-123",
      account: "myaccount",
    },
  },
  {
    type: "DATABRICKS",
    config: DATABRICKS_CONFIG,
    credentials: DATABRICKS_CREDENTIALS,
    sdkConnect: mockDatabricksConnect,
    sdkWasGiven: () => mockDatabricksConnect.mock.calls[0]?.[0],
    expectedSdkArgs: { token: "dapi-token-123", host: DATABRICKS_CONFIG.host },
  },
])(
  "datastore-resolver with $type credentials (CIT-572)",
  ({ type, config, credentials, sdkConnect, sdkWasGiven, expectedSdkArgs }) => {
    beforeEach(() => {
      jest.clearAllMocks();
      // CIT-858: the destination is validated before the SDK is called.
      stubPublicDns();
      mockSnowflakeConnect.mockImplementation((cb: (err: null) => void) =>
        cb(null),
      );
      mockDatabricksConnect.mockResolvedValue(undefined);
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

    test("createDataStore stores the credentials bag in Secrets Manager under the org path", async () => {
      await handler(
        makeCreateEvent({
          name: `my-${type.toLowerCase()}`,
          type,
          category: "DATA_WAREHOUSE",
          provisionMode: "CONNECT_EXISTING",
          orgId: "org-test",
          config: JSON.stringify(config),
          credentials: JSON.stringify(credentials),
          clientRequestToken: `tok-${type}`,
        }),
      );

      const create = mockSecretsSend.mock.calls
        .map((c) => c[0])
        .find((cmd) => cmd._type === "CreateSecret");
      expect(create).toBeDefined();
      expect(create.input.Name).toBe(
        `/citadel/datastores/org-test/${type.toLowerCase()}-test-uuid`,
      );
      expect(JSON.parse(create.input.SecretString)).toEqual(credentials);
    });

    test("createDataStore connects with those credentials and reaches CONNECTED", async () => {
      await handler(
        makeCreateEvent({
          name: `my-${type.toLowerCase()}`,
          type,
          category: "DATA_WAREHOUSE",
          provisionMode: "CONNECT_EXISTING",
          orgId: "org-test",
          config: JSON.stringify(config),
          credentials: JSON.stringify(credentials),
          clientRequestToken: `tok-${type}`,
        }),
      );

      expect(sdkConnect).toHaveBeenCalledTimes(1);
      expect(sdkWasGiven()).toMatchObject(expectedSdkArgs);
      expect(lastUpdateValues()[":status"]).toBe("CONNECTED");
    });

    test("createDataStore mints no IAM role: the adapter holds no AWS grants", async () => {
      await handler(
        makeCreateEvent({
          name: `my-${type.toLowerCase()}`,
          type,
          category: "DATA_WAREHOUSE",
          provisionMode: "CONNECT_EXISTING",
          orgId: "org-test",
          config: JSON.stringify(config),
          credentials: JSON.stringify(credentials),
          clientRequestToken: `tok-${type}`,
        }),
      );

      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
      expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
    });

    test("createDataStore records metrics as unavailable, not a fabricated 0 MB", async () => {
      await handler(
        makeCreateEvent({
          name: `my-${type.toLowerCase()}`,
          type,
          category: "DATA_WAREHOUSE",
          provisionMode: "CONNECT_EXISTING",
          orgId: "org-test",
          config: JSON.stringify(config),
          credentials: JSON.stringify(credentials),
          clientRequestToken: `tok-${type}`,
        }),
      );

      const values = lastUpdateValues();
      expect(values[":size"]).toBeNull();
      expect(values[":records"]).toBeNull();
      expect(String(values[":errorMessage"])).toMatch(/metrics unavailable/i);
    });

    test("createDataStore without credentials fails instead of connecting with none", async () => {
      await expect(
        handler(
          makeCreateEvent({
            name: `my-${type.toLowerCase()}`,
            type,
            category: "DATA_WAREHOUSE",
            provisionMode: "CONNECT_EXISTING",
            orgId: "org-test",
            config: JSON.stringify(config),
            clientRequestToken: `tok-${type}-nocreds`,
          }),
        ),
      ).rejects.toThrow(/credential/i);
      expect(sdkConnect).not.toHaveBeenCalled();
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
      expect(sdkWasGiven()).toMatchObject(expectedSdkArgs);
      expect(result).toMatchObject({ success: true });
      expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
    });
  },
);
