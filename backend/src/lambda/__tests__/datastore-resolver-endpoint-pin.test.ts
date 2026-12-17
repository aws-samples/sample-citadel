/**
 * CIT-807: updateDataStore pins the endpoint fields of a store whose adapter
 * sends the stored credential (Databricks, Snowflake, external stores).
 *
 * Before the pin a member who passed the write gate could set a colleague's
 * Databricks `host` to a server they run and call testDataStoreConnection:
 * the resolver read the stored secret and sent the token to that host. The
 * endpoint fields are fixed when the store is created; changing one means
 * deleting the store and creating it again (as CIT-652 does for
 * crossAccountRoleArn).
 *
 * Fakes only: no AWS call, no vendor SDK call that leaves the process.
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
    return { connect: mockSnowflakeConnect, destroy: jest.fn() };
  },
}));

const mockDatabricksConnect = jest.fn();
jest.mock("@databricks/sql", () => ({
  DBSQLClient: jest.fn().mockImplementation(() => ({
    connect: mockDatabricksConnect,
    close: jest.fn().mockResolvedValue(undefined),
  })),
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

const makeEvent = (
  fieldName: string,
  args: Record<string, unknown>,
): HandlerEvent =>
  ({
    info: { fieldName },
    arguments: args,
    identity: { username: "colleague", "custom:organization": "org-test" },
  }) as unknown as HandlerEvent;

const DATABRICKS_CONFIG = {
  host: "myworkspace.cloud.databricks.com",
  httpPath: "/sql/1.0/warehouses/abc123",
};
const SNOWFLAKE_CONFIG = {
  accountIdentifier: "myaccount",
  warehouse: "COMPUTE_WH",
  database: "MY_DB",
};
const EXTERNAL_POSTGRESQL_CONFIG = { host: "db.example.com", port: 5432 };
const EXTERNAL_API_CONFIG = { baseUrl: "https://api.example.com/v1" };

const ATTACKER_HOST = "attacker.example.net";
const STORED_TOKEN = "dapi-token-of-the-colleague";

let stored: { type: string; config: Record<string, unknown> };

function secretReads(): unknown[] {
  return mockSecretsSend.mock.calls
    .map((c) => c[0])
    .filter((cmd) => cmd._type === "GetSecretValue");
}

function dynamoWrites(): unknown[] {
  return mockDynamoSend.mock.calls
    .map((c) => c[0])
    .filter((cmd) => cmd._type === "Update" || cmd._type === "Put");
}

function update(config: Record<string, unknown>, extra = {}) {
  return handler(
    makeEvent("updateDataStore", {
      input: {
        dataStoreId: "ds-1",
        version: 1,
        config: JSON.stringify(config),
        ...extra,
      },
    }),
  );
}

function useStore(type: string, config: Record<string, unknown>) {
  stored = { type, config };
}

beforeEach(() => {
  jest.clearAllMocks();
  // CIT-858: the destination is validated before the driver is called.
  stubPublicDns();
  mockDatabricksConnect.mockResolvedValue(undefined);
  mockSnowflakeConnect.mockImplementation((cb: (err: null) => void) =>
    cb(null),
  );
  mockSecretsSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "GetSecretValue") {
      return Promise.resolve({
        SecretString: JSON.stringify({
          token: STORED_TOKEN,
          username: "svc-user",
          password: "pw-123",
        }),
      });
    }
    return Promise.resolve({});
  });
  mockDynamoSend.mockImplementation(
    (cmd: { _type?: string; input?: Record<string, unknown> }) => {
      if (cmd._type === "Get") {
        return Promise.resolve({
          Item: {
            dataStoreId: "ds-1",
            type: stored.type,
            orgId: "org-test",
            config: JSON.stringify(stored.config),
            secretArn: "arn:aws:secretsmanager:us-east-1:1:secret:stored",
            version: 1,
            status: "CONNECTED",
          },
        });
      }
      if (cmd._type === "Update") {
        const values = (cmd.input?.ExpressionAttributeValues ?? {}) as Record<
          string,
          unknown
        >;
        if (typeof values[":config"] === "string") {
          stored = {
            ...stored,
            config: JSON.parse(values[":config"] as string),
          };
        }
        return Promise.resolve({
          Attributes: { dataStoreId: "ds-1", version: 2 },
        });
      }
      return Promise.resolve({});
    },
  );
});

describe("CIT-807: the attack, end to end", () => {
  test("a colleague cannot send the stored Databricks token to a host they run", async () => {
    useStore("DATABRICKS", DATABRICKS_CONFIG);

    const attack = async () => {
      await update({ ...DATABRICKS_CONFIG, host: ATTACKER_HOST });
      await handler(
        makeEvent("testDataStoreConnection", { dataStoreId: "ds-1" }),
      );
    };
    await attack().catch(() => undefined);

    const connectArgs = mockDatabricksConnect.mock.calls.map((c) => c[0]);
    expect(connectArgs.some((a) => a?.host === ATTACKER_HOST)).toBe(false);
  });

  test("the edit itself is refused and names the delete-and-recreate route", async () => {
    useStore("DATABRICKS", DATABRICKS_CONFIG);
    await expect(
      update({ ...DATABRICKS_CONFIG, host: ATTACKER_HOST }),
    ).rejects.toThrow(/delete the data store and create it again/i);
  });
});

describe.each([
  {
    label: "Databricks host",
    type: "DATABRICKS",
    config: DATABRICKS_CONFIG,
    change: { host: ATTACKER_HOST },
  },
  {
    label: "Databricks httpPath",
    type: "DATABRICKS",
    config: DATABRICKS_CONFIG,
    change: { httpPath: "/sql/1.0/warehouses/other" },
  },
  {
    label: "Snowflake accountIdentifier",
    type: "SNOWFLAKE",
    config: SNOWFLAKE_CONFIG,
    change: { accountIdentifier: "attacker-account" },
  },
  {
    label: "Snowflake warehouse",
    type: "SNOWFLAKE",
    config: SNOWFLAKE_CONFIG,
    change: { warehouse: "OTHER_WH" },
  },
  {
    label: "Snowflake database",
    type: "SNOWFLAKE",
    config: SNOWFLAKE_CONFIG,
    change: { database: "OTHER_DB" },
  },
  {
    label: "external host",
    type: "EXTERNAL_POSTGRESQL",
    config: EXTERNAL_POSTGRESQL_CONFIG,
    change: { host: ATTACKER_HOST },
  },
  {
    label: "external port",
    type: "EXTERNAL_POSTGRESQL",
    config: EXTERNAL_POSTGRESQL_CONFIG,
    change: { port: 6543 },
  },
  {
    label: "external baseUrl",
    type: "EXTERNAL_API",
    config: EXTERNAL_API_CONFIG,
    change: { baseUrl: "https://attacker.example.net/v1" },
  },
])("CIT-807: $label is pinned", ({ type, config, change }) => {
  test("a changed value is refused, nothing is written, no secret is read", async () => {
    useStore(type, config);
    await expect(update({ ...config, ...change })).rejects.toThrow(
      /cannot be changed after the data store is created/,
    );
    expect(dynamoWrites()).toHaveLength(0);
    expect(secretReads()).toHaveLength(0);
  });

  test("an omitted key keeps the recorded value", async () => {
    useStore(type, config);
    const key = Object.keys(change)[0];
    const { [key]: _omitted, ...rest } = config as Record<string, unknown>;
    await update({ ...rest, note: "x" });
    expect(stored.config[key]).toEqual(
      (config as Record<string, unknown>)[key],
    );
  });
});

describe("CIT-807: near misses keep working", () => {
  test("the same host in another case with a trailing space is accepted and the recorded spelling is kept", async () => {
    useStore("DATABRICKS", DATABRICKS_CONFIG);
    await update({
      ...DATABRICKS_CONFIG,
      host: ` ${DATABRICKS_CONFIG.host.toUpperCase()} `,
    });
    expect(stored.config.host).toBe(DATABRICKS_CONFIG.host);
  });

  test("a trailing-dot variant of the recorded host is refused", async () => {
    useStore("DATABRICKS", DATABRICKS_CONFIG);
    await expect(
      update({ ...DATABRICKS_CONFIG, host: `${DATABRICKS_CONFIG.host}.` }),
    ).rejects.toThrow(/cannot be changed/);
  });

  test("an external port sent as a string with the same number is accepted", async () => {
    useStore("EXTERNAL_POSTGRESQL", EXTERNAL_POSTGRESQL_CONFIG);
    await update({ host: "db.example.com", port: "5432" });
    expect(stored.config.port).toBe(5432);
  });

  test("an unrelated config key changes", async () => {
    useStore("DATABRICKS", DATABRICKS_CONFIG);
    await update({ ...DATABRICKS_CONFIG, schema: "analytics" });
    expect(stored.config.schema).toBe("analytics");
  });

  test("name, description and usage change without config", async () => {
    useStore("DATABRICKS", DATABRICKS_CONFIG);
    await handler(
      makeEvent("updateDataStore", {
        input: {
          dataStoreId: "ds-1",
          version: 1,
          name: "renamed",
          description: "new text",
          usage: "KNOWLEDGE",
        },
      }),
    );
    expect(dynamoWrites()).toHaveLength(1);
  });

  test("a store recorded with a malformed host still opens for an update that repeats it", async () => {
    useStore("DATABRICKS", { host: "not a host!", httpPath: "/p" });
    await update({ host: "not a host!", httpPath: "/p", schema: "s" });
    expect(stored.config.host).toBe("not a host!");
  });

  test("an AWS-type store keeps its current behaviour for a non-resource key", async () => {
    useStore("S3", { bucketName: "citadel-bucket-org-test" });
    // The S3 adapter runs its own preflight; the pin must not add a refusal
    // for a key that is not an endpoint field of a credentialed store.
    await update({
      bucketName: "citadel-bucket-org-test",
      host: "x.example",
    }).catch((e: Error) => {
      expect(e.message).not.toMatch(
        /delete the data store and create it again/i,
      );
    });
  });
});
