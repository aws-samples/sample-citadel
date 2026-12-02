/**
 * datastore-resolver: tenant-editable config must never choose which
 * AWS resource gets deleted.
 *
 *  - updateDataStore rejects changes to resource-identifier keys
 *    (tableName, dbInstanceIdentifier) and preserves them when omitted.
 *  - deleteDataStore overwrites dataStoreId/orgId from the record and hands
 *    the adapter the ARN recorded at creation, ignoring forged values in the
 *    stored config.
 *  - an ownership refusal from the adapter does not block removing the
 *    datastore record and is logged as an error.
 */

const mockDynamoSend = jest.fn();
// The role gate has its own suite (datastore-resolver-role-gate.test.ts);
// these tests exercise the handler's own behaviour with the gate allowing.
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

const mockAdapter = {
  requiredPolicies: jest.fn().mockReturnValue({ provision: [], connect: [] }),
  provision: jest.fn(),
  connect: jest.fn().mockResolvedValue(undefined),
  disconnect: jest.fn().mockResolvedValue(undefined),
  deprovision: jest.fn().mockResolvedValue(undefined),
  testConnection: jest.fn(),
  getMetrics: jest.fn(),
};
jest.mock("../adapters/registry", () => ({
  getAdapter: jest.fn().mockReturnValue(mockAdapter),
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

type HandlerEvent = Parameters<typeof handler>[0];

const IDENTITY = {
  username: "test-user",
  "custom:organization": "org-test",
};

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: IDENTITY,
  } as unknown as HandlerEvent;
}

function dynamoRow(overrides: Record<string, unknown> = {}) {
  return {
    Item: {
      dataStoreId: "ds-mine",
      type: "DYNAMODB",
      status: "CONNECTED",
      provisionMode: "CREATE_NEW",
      orgId: "org-test",
      resourceArn: "arn:aws:dynamodb:us-east-1:000000000000:table/my-table",
      config: JSON.stringify({ tableName: "my-table" }),
      version: 1,
      ...overrides,
    },
  };
}

function updateCalls() {
  return mockDynamoSend.mock.calls.filter(
    ([cmd]: [{ _type?: string }]) => cmd._type === "Update",
  );
}

describe("updateDataStore: resource identifiers are immutable", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDynamoSend.mockResolvedValue({ Attributes: {} });
  });

  test.each([
    ["tableName", { tableName: "citadel-victim-table-prod" }],
    ["dbInstanceIdentifier", { dbInstanceIdentifier: "victim-db" }],
  ])("rejects a changed %s and writes nothing", async (_key, changed) => {
    const existingConfig =
      "tableName" in changed
        ? { tableName: "my-table" }
        : { dbInstanceIdentifier: "my-db" };
    mockDynamoSend.mockResolvedValueOnce(
      dynamoRow({ config: JSON.stringify(existingConfig) }),
    );

    await expect(
      handler(
        makeEvent("updateDataStore", {
          input: {
            dataStoreId: "ds-mine",
            version: 1,
            config: JSON.stringify(changed),
          },
        }),
      ),
    ).rejects.toThrow(/cannot be changed/i);
    expect(updateCalls()).toHaveLength(0);
  });

  test("accepts a config update that leaves the identifier unchanged", async () => {
    mockDynamoSend.mockResolvedValueOnce(dynamoRow());

    await handler(
      makeEvent("updateDataStore", {
        input: {
          dataStoreId: "ds-mine",
          version: 1,
          config: JSON.stringify({ tableName: "my-table", sortKey: "sk" }),
        },
      }),
    );

    expect(updateCalls()).toHaveLength(1);
  });

  test("keeps the recorded identifier when the new config omits it", async () => {
    mockDynamoSend.mockResolvedValueOnce(dynamoRow());

    await handler(
      makeEvent("updateDataStore", {
        input: {
          dataStoreId: "ds-mine",
          version: 1,
          config: JSON.stringify({ sortKey: "sk" }),
        },
      }),
    );

    const written = JSON.parse(
      updateCalls()[0][0].input.ExpressionAttributeValues[":config"],
    );
    expect(written).toEqual({ tableName: "my-table", sortKey: "sk" });
  });

  test("allows renaming and other non-identifier updates", async () => {
    mockDynamoSend.mockResolvedValueOnce(dynamoRow());

    await handler(
      makeEvent("updateDataStore", {
        input: { dataStoreId: "ds-mine", version: 1, name: "renamed" },
      }),
    );

    expect(updateCalls()).toHaveLength(1);
  });
});

describe("deleteDataStore: trusted ownership context for deprovision", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDynamoSend.mockResolvedValue({});
    mockSecretsSend.mockResolvedValue({});
  });

  test("overwrites forged dataStoreId/orgId/recordedResourceArn in stored config", async () => {
    mockDynamoSend.mockResolvedValueOnce(
      dynamoRow({
        config: JSON.stringify({
          tableName: "my-table",
          dataStoreId: "ds-victim",
          orgId: "org-victim",
          recordedResourceArn:
            "arn:aws:dynamodb:us-east-1:000000000000:table/victim-table",
        }),
      }),
    );

    await handler(makeEvent("deleteDataStore", { dataStoreId: "ds-mine" }));

    expect(mockAdapter.deprovision).toHaveBeenCalledTimes(1);
    const [passed] = mockAdapter.deprovision.mock.calls[0];
    expect(passed).toMatchObject({
      tableName: "my-table",
      dataStoreId: "ds-mine",
      orgId: "org-test",
      recordedResourceArn:
        "arn:aws:dynamodb:us-east-1:000000000000:table/my-table",
    });
  });

  test("passes no recorded ARN when the record has none (adapter then refuses)", async () => {
    mockDynamoSend.mockResolvedValueOnce(
      dynamoRow({
        resourceArn: undefined,
        config: JSON.stringify({
          tableName: "my-table",
          recordedResourceArn:
            "arn:aws:dynamodb:us-east-1:000000000000:table/victim-table",
        }),
      }),
    );

    await handler(makeEvent("deleteDataStore", { dataStoreId: "ds-mine" }));

    const [passed] = mockAdapter.deprovision.mock.calls[0];
    expect(passed.recordedResourceArn).toBeUndefined();
  });

  test("still removes the record and logs an error when the adapter refuses on ownership", async () => {
    const refusal = new Error("Resource ownership verification failed (table)");
    refusal.name = "ResourceOwnershipError";
    mockAdapter.deprovision.mockRejectedValueOnce(refusal);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockDynamoSend.mockResolvedValueOnce(dynamoRow());

    const result = (await handler(
      makeEvent("deleteDataStore", { dataStoreId: "ds-mine" }),
    )) as { success: boolean };

    expect(result.success).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("refused"),
      expect.anything(),
    );
    errorSpy.mockRestore();
  });
});
