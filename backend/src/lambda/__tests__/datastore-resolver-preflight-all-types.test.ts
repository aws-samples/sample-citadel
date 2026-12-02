/**
 * CIT-456: the resolver runs the adapter ownership preflight on create,
 * connect, test and update, with the platform's own account and region, and a
 * refusal stops the request before any role is minted or any data is touched.
 * Reads of the record (getDataStore / listDataStores) never run it, so an
 * existing datastore stays visible.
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

const GRANT = [{ actions: ["rds:DescribeDBClusters"], resources: ["arn:x"] }];
const mockAdapter = {
  category: "datastore" as const,
  spec: {
    type: "AURORA_POSTGRESQL",
    provider: "Amazon Web Services",
    category: "datastore" as const,
    authentication: { method: "IAM_ROLE", fields: [], secretStructure: {} },
    configuration: { required: [], optional: [], ssmParameters: [] },
  },
  requiredPolicies: jest.fn(),
  preflight: jest.fn(),
  provision: jest.fn(),
  connect: jest.fn(),
  disconnect: jest.fn(),
  deprovision: jest.fn(),
  testConnection: jest.fn(),
  getMetrics: jest.fn(),
};
jest.mock("../adapters/registry", () => ({
  getAdapter: jest.fn().mockReturnValue(mockAdapter),
}));

const mockPolicyManager = {
  getAccountContext: jest.fn(),
  ensureRole: jest.fn(),
  assumeScopedRole: jest.fn(),
  deleteRole: jest.fn(),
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

function row(overrides: Record<string, unknown> = {}) {
  return {
    Item: {
      dataStoreId: "ds-mine",
      type: "AURORA_POSTGRESQL",
      status: "CONNECTED",
      provisionMode: "CONNECT_EXISTING",
      orgId: "org-test",
      config: JSON.stringify({ dbClusterIdentifier: "tenant-aurora" }),
      version: 1,
      ...overrides,
    },
  };
}

const refusal = () => {
  const e = new Error("Resource ownership verification failed (resource)");
  e.name = "ResourceOwnershipError";
  return e;
};

function calls(type: string) {
  return mockDynamoSend.mock.calls.filter(
    ([cmd]: [{ _type?: string }]) => cmd._type === type,
  );
}

beforeEach(() => {
  // Reset only this file's own mocks: resetAllMocks would also wipe the SDK
  // command mocks created inside the jest.mock factories above.
  [
    ...Object.values(mockAdapter),
    ...Object.values(mockPolicyManager),
    mockDynamoSend,
    mockSecretsSend,
  ]
    .filter((fn): fn is jest.Mock => typeof fn === "function")
    .forEach((fn) => fn.mockReset());
  mockPolicyManager.getAccountContext.mockResolvedValue({
    accountId: "123456789012",
    region: "us-east-1",
  });
  mockPolicyManager.ensureRole.mockResolvedValue(undefined);
  mockPolicyManager.assumeScopedRole.mockResolvedValue({
    accessKeyId: "AKID",
    secretAccessKey: "SECRET",
    sessionToken: "TOKEN",
  });
  mockPolicyManager.deleteRole.mockResolvedValue(undefined);
  mockAdapter.requiredPolicies.mockReturnValue({
    provision: [],
    connect: [],
  });
  mockAdapter.preflight.mockResolvedValue(undefined);
  mockAdapter.provision.mockResolvedValue({ resourceArn: "arn:aws:x:::y" });
  mockAdapter.connect.mockResolvedValue(undefined);
  mockAdapter.disconnect.mockResolvedValue(undefined);
  mockAdapter.testConnection.mockResolvedValue({
    success: true,
    message: "OK",
  });
  mockAdapter.getMetrics.mockResolvedValue({ size: "0 MB", records: 0 });
  mockSecretsSend.mockResolvedValue({});
  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Query") return Promise.resolve({ Items: [] });
    if (cmd._type === "Get") return Promise.resolve(row());
    if (cmd._type === "Update")
      return Promise.resolve({ Attributes: { dataStoreId: "ds-mine" } });
    return Promise.resolve({});
  });
});

describe("createDataStore", () => {
  const create = (mode: string) =>
    handler(
      makeEvent("createDataStore", {
        input: {
          name: "tenant-aurora-store",
          type: "AURORA_POSTGRESQL",
          category: "DATABASE",
          provisionMode: mode,
          orgId: "org-test",
          config: JSON.stringify({ dbClusterIdentifier: "tenant-aurora" }),
          clientRequestToken: "tok-1",
        },
      }),
    );

  test("runs the preflight with the platform account and region before connecting", async () => {
    await create("CONNECT_EXISTING");
    expect(mockAdapter.preflight).toHaveBeenCalledTimes(1);
    const [config, ctx] = mockAdapter.preflight.mock.calls[0];
    expect(config).toMatchObject({
      dbClusterIdentifier: "tenant-aurora",
      dataStoreId: "test-uuid",
      orgId: "org-test",
    });
    expect(ctx).toEqual({
      dataStoreId: "test-uuid",
      orgId: "org-test",
      provisionMode: "CONNECT_EXISTING",
      accountId: "123456789012",
      region: "us-east-1",
    });
    expect(mockAdapter.preflight.mock.invocationCallOrder[0]).toBeLessThan(
      mockAdapter.connect.mock.invocationCallOrder[0],
    );
  });

  test("a preflight refusal mints no role and connects nothing", async () => {
    mockAdapter.requiredPolicies.mockReturnValue({
      provision: [],
      connect: GRANT,
    });
    mockAdapter.preflight.mockRejectedValue(refusal());
    await expect(create("CONNECT_EXISTING")).rejects.toThrow(/ownership/i);
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
    expect(mockAdapter.provision).not.toHaveBeenCalled();
    expect(mockAdapter.connect).not.toHaveBeenCalled();
  });

  test("a preflight refusal on CREATE_NEW provisions nothing", async () => {
    mockAdapter.preflight.mockRejectedValue(refusal());
    await expect(create("CREATE_NEW")).rejects.toThrow(/ownership/i);
    expect(mockAdapter.provision).not.toHaveBeenCalled();
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
  });
});

describe("connectDataStore", () => {
  test("runs the preflight with the platform account and region", async () => {
    await handler(makeEvent("connectDataStore", { dataStoreId: "ds-mine" }));
    const [config, ctx] = mockAdapter.preflight.mock.calls[0];
    expect(config).toMatchObject({
      dbClusterIdentifier: "tenant-aurora",
      dataStoreId: "ds-mine",
      orgId: "org-test",
    });
    expect(ctx).toEqual({
      dataStoreId: "ds-mine",
      orgId: "org-test",
      provisionMode: "CONNECT_EXISTING",
      accountId: "123456789012",
      region: "us-east-1",
    });
  });

  test("derives the grant only after the preflight (it may resolve identifiers)", async () => {
    await handler(makeEvent("connectDataStore", { dataStoreId: "ds-mine" }));
    expect(mockAdapter.preflight.mock.invocationCallOrder[0]).toBeLessThan(
      mockAdapter.requiredPolicies.mock.invocationCallOrder[0],
    );
  });

  test("a refusal mints no role, assumes none and never connects", async () => {
    mockAdapter.requiredPolicies.mockReturnValue({
      provision: [],
      connect: GRANT,
    });
    mockAdapter.preflight.mockRejectedValue(refusal());
    await expect(
      handler(makeEvent("connectDataStore", { dataStoreId: "ds-mine" })),
    ).rejects.toThrow(/ownership/i);
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
    expect(mockAdapter.connect).not.toHaveBeenCalled();
  });
});

describe("testDataStoreConnection", () => {
  const test_ = () =>
    handler(makeEvent("testDataStoreConnection", { dataStoreId: "ds-mine" }));

  test("runs the preflight before assuming the scoped role, then tests", async () => {
    mockAdapter.requiredPolicies.mockReturnValue({
      provision: [],
      connect: GRANT,
    });
    const result = (await test_()) as { success: boolean };
    expect(result.success).toBe(true);
    const [, ctx] = mockAdapter.preflight.mock.calls[0];
    expect(ctx).toEqual({
      dataStoreId: "ds-mine",
      orgId: "org-test",
      provisionMode: "CONNECT_EXISTING",
      accountId: "123456789012",
      region: "us-east-1",
    });
    expect(mockAdapter.preflight.mock.invocationCallOrder[0]).toBeLessThan(
      mockPolicyManager.assumeScopedRole.mock.invocationCallOrder[0],
    );
    expect(mockAdapter.preflight.mock.invocationCallOrder[0]).toBeLessThan(
      mockAdapter.requiredPolicies.mock.invocationCallOrder[0],
    );
  });

  test("checks a platform-provisioned (CREATE_NEW) record as CONNECT_EXISTING, never as a create", async () => {
    // A CREATE_NEW preflight refuses the generated `citadel-*` identifier the
    // platform stored. Testing is a connect-time check of a resource that
    // exists, so the tags (not the provision mode) decide.
    mockDynamoSend.mockImplementation((cmd: { _type?: string }) =>
      Promise.resolve(
        cmd._type === "Get" ? row({ provisionMode: "CREATE_NEW" }) : {},
      ),
    );
    await test_();
    expect(mockAdapter.preflight.mock.calls[0][1].provisionMode).toBe(
      "CONNECT_EXISTING",
    );
  });

  test("a refusal is reported as a failed test, without assuming a role or probing the resource", async () => {
    mockAdapter.requiredPolicies.mockReturnValue({
      provision: [],
      connect: GRANT,
    });
    mockAdapter.preflight.mockRejectedValue(refusal());
    const result = (await test_()) as {
      success: boolean;
      message: string;
      details: unknown;
    };
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/ownership/i);
    expect(result.details).toBeNull();
    expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
    expect(mockAdapter.testConnection).not.toHaveBeenCalled();
  });

  test("the preflight sees the identifiers the stored record names, not caller input", async () => {
    mockDynamoSend.mockImplementation((cmd: { _type?: string }) =>
      Promise.resolve(
        cmd._type === "Get"
          ? row({
              config: JSON.stringify({
                dbClusterIdentifier: "tenant-aurora",
                orgId: "org-forged",
                dataStoreId: "ds-forged",
              }),
            })
          : {},
      ),
    );
    await test_();
    expect(mockAdapter.preflight.mock.calls[0][0]).toMatchObject({
      orgId: "org-test",
      dataStoreId: "ds-mine",
    });
  });
});

describe("updateDataStore", () => {
  const update = (input: Record<string, unknown>) =>
    handler(
      makeEvent("updateDataStore", {
        input: { dataStoreId: "ds-mine", version: 1, ...input },
      }),
    );

  test("a config update runs the preflight against the config about to be stored", async () => {
    await update({
      config: JSON.stringify({
        dbClusterIdentifier: "tenant-aurora",
        port: 5432,
      }),
    });
    expect(mockAdapter.preflight).toHaveBeenCalledTimes(1);
    const [config, ctx] = mockAdapter.preflight.mock.calls[0];
    expect(config).toMatchObject({
      dbClusterIdentifier: "tenant-aurora",
      port: 5432,
      dataStoreId: "ds-mine",
      orgId: "org-test",
    });
    expect(ctx).toEqual({
      dataStoreId: "ds-mine",
      orgId: "org-test",
      provisionMode: "CONNECT_EXISTING",
      accountId: "123456789012",
      region: "us-east-1",
    });
    expect(calls("Update")).toHaveLength(1);
  });

  test("checks a platform-provisioned (CREATE_NEW) record as CONNECT_EXISTING, never as a create", async () => {
    mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
      if (cmd._type === "Get")
        return Promise.resolve(row({ provisionMode: "CREATE_NEW" }));
      if (cmd._type === "Update")
        return Promise.resolve({ Attributes: { dataStoreId: "ds-mine" } });
      return Promise.resolve({});
    });
    await update({
      config: JSON.stringify({ dbClusterIdentifier: "tenant-aurora" }),
    });
    expect(mockAdapter.preflight.mock.calls[0][1].provisionMode).toBe(
      "CONNECT_EXISTING",
    );
  });

  test("the injected ids are not written to the stored config", async () => {
    await update({
      config: JSON.stringify({ dbClusterIdentifier: "tenant-aurora" }),
    });
    const written = JSON.parse(
      calls("Update")[0][0].input.ExpressionAttributeValues[":config"],
    );
    expect(written).toEqual({ dbClusterIdentifier: "tenant-aurora" });
  });

  test("a refusal writes nothing", async () => {
    mockAdapter.preflight.mockRejectedValue(refusal());
    await expect(
      update({
        config: JSON.stringify({ dbClusterIdentifier: "tenant-aurora" }),
      }),
    ).rejects.toThrow(/ownership/i);
    expect(calls("Update")).toHaveLength(0);
  });

  test("a rename or description change runs no preflight", async () => {
    await update({ name: "renamed", description: "d" });
    expect(mockAdapter.preflight).not.toHaveBeenCalled();
    expect(calls("Update")).toHaveLength(1);
  });

  test.each([
    ["dbClusterIdentifier", "victim-cluster"],
    ["clusterIdentifier", "victim-cluster"],
    ["cacheClusterId", "victim-cache"],
    ["databaseName", "victim-db"],
    ["keyspaceName", "victim_ks"],
    ["collectionName", "victim-coll"],
    ["collectionId", "victim123456"],
    ["featureGroupName", "victim-fg"],
    ["tableBucketARN", "arn:aws:s3tables:us-east-1:123456789012:bucket/victim"],
  ])(
    "re-pointing %s at another resource is rejected before any check or write",
    async (key, value) => {
      mockDynamoSend.mockImplementation((cmd: { _type?: string }) =>
        Promise.resolve(
          cmd._type === "Get"
            ? row({ config: JSON.stringify({ [key]: "mine" }) })
            : {},
        ),
      );
      await expect(
        update({ config: JSON.stringify({ [key]: value }) }),
      ).rejects.toThrow(/cannot be changed/i);
      expect(mockAdapter.preflight).not.toHaveBeenCalled();
      expect(calls("Update")).toHaveLength(0);
    },
  );
});

describe("reads of an existing datastore", () => {
  test("getDataStore and listDataStores never run the preflight", async () => {
    mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
      if (cmd._type === "Get") return Promise.resolve(row());
      if (cmd._type === "Query")
        return Promise.resolve({ Items: [row().Item] });
      return Promise.resolve({});
    });
    await handler(makeEvent("getDataStore", { dataStoreId: "ds-mine" }));
    await handler(makeEvent("listDataStores", { orgId: "org-test" }));
    expect(mockAdapter.preflight).not.toHaveBeenCalled();
    expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
  });
});
