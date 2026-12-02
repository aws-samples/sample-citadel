/**
 * CIT-456: end to end through the resolver with the REAL adapters. A resource
 * that is missing, untagged or tagged for another organisation is refused
 * before any tenant-assumable role is minted; an owned resource gets a grant
 * that names exactly that resource.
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

import { mockClient } from "aws-sdk-client-mock";
import {
  RDSClient,
  ListTagsForResourceCommand,
  DescribeDBClustersCommand,
  DescribeDBInstancesCommand,
} from "@aws-sdk/client-rds";
import {
  OpenSearchServerlessClient,
  BatchGetCollectionCommand,
  ListTagsForResourceCommand as AossListTags,
} from "@aws-sdk/client-opensearchserverless";
import { RedshiftClient } from "@aws-sdk/client-redshift";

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
import { markScopedCredentials } from "../adapters/credential-guard";

type HandlerEvent = Parameters<typeof handler>[0];

const rds = mockClient(RDSClient);
const aoss = mockClient(OpenSearchServerlessClient);
const redshift = mockClient(RedshiftClient);

const A = "123456789012";
const R = "us-east-1";

function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      username: "test-user",
      "custom:organization": "org-test",
    },
  } as unknown as HandlerEvent;
}

function stored(
  type: string,
  config: Record<string, unknown>,
  provisionMode = "CONNECT_EXISTING",
) {
  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Get")
      return Promise.resolve({
        Item: {
          dataStoreId: "ds-mine",
          type,
          status: "CONNECTED",
          provisionMode,
          orgId: "org-test",
          config: JSON.stringify(config),
          version: 1,
        },
      });
    if (cmd._type === "Update")
      return Promise.resolve({ Attributes: { dataStoreId: "ds-mine" } });
    return Promise.resolve({});
  });
}

const tags = (m: Record<string, string>) =>
  Object.entries(m).map(([Key, Value]) => ({ Key, Value }));

const connect = () =>
  handler(makeEvent("connectDataStore", { dataStoreId: "ds-mine" }));
const update = (config: Record<string, unknown>) =>
  handler(
    makeEvent("updateDataStore", {
      input: {
        dataStoreId: "ds-mine",
        version: 1,
        config: JSON.stringify(config),
      },
    }),
  );
const testConn = () =>
  handler(makeEvent("testDataStoreConnection", { dataStoreId: "ds-mine" }));

beforeEach(() => {
  [rds, aoss, redshift].forEach((m) => m.reset());
  mockDynamoSend.mockReset();
  mockSecretsSend.mockReset();
  Object.values(mockPolicyManager).forEach((f) => f.mockReset());
  mockPolicyManager.getAccountContext.mockResolvedValue({
    accountId: A,
    region: R,
  });
  mockPolicyManager.ensureRole.mockResolvedValue(undefined);
  mockPolicyManager.deleteRole.mockResolvedValue(undefined);
  mockPolicyManager.assumeScopedRole.mockImplementation(async () =>
    markScopedCredentials({
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
      sessionToken: "TOKEN",
    }),
  );
  // Skip the 5 s IAM propagation wait after ensureRole.
  jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => {
    fn();
    return 0 as unknown as NodeJS.Timeout;
  }) as unknown as typeof setTimeout);
});

afterEach(() => jest.restoreAllMocks());

describe("Aurora through the resolver", () => {
  const cluster = { dbClusterIdentifier: "tenant-aurora" };

  function auroraTags(m: Record<string, string>) {
    rds.on(ListTagsForResourceCommand).resolves({ TagList: tags(m) });
    rds.on(DescribeDBClustersCommand).resolves({
      DBClusters: [{ Status: "available" }],
    });
  }

  test("connect mints a role that names only the preflighted cluster", async () => {
    stored("AURORA_POSTGRESQL", cluster);
    auroraTags({ "citadel:orgId": "org-test" });
    await connect();
    expect(mockPolicyManager.ensureRole).toHaveBeenCalledTimes(1);
    const policies = mockPolicyManager.ensureRole.mock.calls[0][1];
    expect(policies).toEqual([
      {
        actions: ["rds:DescribeDBClusters"],
        resources: [`arn:aws:rds:${R}:${A}:cluster:tenant-aurora`],
      },
    ]);
    expect(JSON.stringify(policies)).not.toContain('"*"');
  });

  test("connect refuses another organisation's cluster before any role exists", async () => {
    stored("AURORA_POSTGRESQL", cluster);
    auroraTags({ "citadel:orgId": "org-other" });
    await expect(connect()).rejects.toThrow(/ownership/i);
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
  });

  test("connect refuses a record with no identifier instead of granting dbcluster:*", async () => {
    stored("AURORA_POSTGRESQL", {});
    await expect(connect()).rejects.toThrow(/ownership/i);
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    expect(rds.calls()).toHaveLength(0);
  });

  test("test reports a refusal as a failed test and assumes no role", async () => {
    stored("AURORA_POSTGRESQL", cluster);
    auroraTags({});
    const result = (await testConn()) as { success: boolean; message: string };
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/ownership/i);
    expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
  });

  test("test of an owned cluster still succeeds", async () => {
    stored("AURORA_POSTGRESQL", cluster);
    auroraTags({ "citadel:orgId": "org-test" });
    const result = (await testConn()) as { success: boolean };
    expect(result.success).toBe(true);
  });
});

describe("OpenSearch through the resolver", () => {
  const arn = `arn:aws:aoss:${R}:${A}:collection/abc123def456`;

  test("a collection named by name is granted by its resolved id, with no data-plane action", async () => {
    stored("OPENSEARCH", { collectionName: "tenant-coll" });
    aoss.on(BatchGetCollectionCommand).resolves({
      collectionDetails: [
        { id: "abc123def456", name: "tenant-coll", arn, status: "ACTIVE" },
      ],
    });
    aoss
      .on(AossListTags)
      .resolves({ tags: [{ key: "citadel:orgId", value: "org-test" }] });
    await connect();
    expect(mockPolicyManager.ensureRole.mock.calls[0][1]).toEqual([
      { actions: ["aoss:BatchGetCollection"], resources: [arn] },
    ]);
  });

  test("a foreign collection is refused before any role exists", async () => {
    stored("OPENSEARCH", { collectionName: "tenant-coll" });
    aoss.on(BatchGetCollectionCommand).resolves({
      collectionDetails: [
        { id: "abc123def456", name: "tenant-coll", arn, status: "ACTIVE" },
      ],
    });
    aoss
      .on(AossListTags)
      .resolves({ tags: [{ key: "citadel:orgId", value: "org-other" }] });
    await expect(connect()).rejects.toThrow(/ownership/i);
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
  });
});

describe("Redshift through the resolver", () => {
  test("a record with no identifier is refused, never widened to cluster:*", async () => {
    stored("REDSHIFT", {});
    await expect(connect()).rejects.toThrow(/ownership/i);
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    expect(redshift.calls()).toHaveLength(0);
  });
});

/**
 * A platform-provisioned (CREATE_NEW) datastore stores the `citadel-*`
 * identifier the adapter generated. Test and update re-check it as an existing
 * resource: the tags naming THIS datastore and organisation prove it is the
 * platform's own resource for this record; nothing else is accepted.
 */
describe("platform-provisioned (CREATE_NEW) records keep working", () => {
  const ownTags = {
    "citadel:orgId": "org-test",
    "citadel:dataStoreId": "ds-mine",
  };

  describe("Aurora with a generated citadel-* identifier", () => {
    const generated = { dbClusterIdentifier: "citadel-aurora-postgres-1700" };
    const auroraTags = (m: Record<string, string>) => {
      rds.on(ListTagsForResourceCommand).resolves({ TagList: tags(m) });
      rds.on(DescribeDBClustersCommand).resolves({
        DBClusters: [{ Status: "available" }],
      });
    };

    test("test succeeds when the tags name this datastore and organisation", async () => {
      stored("AURORA_POSTGRESQL", generated, "CREATE_NEW");
      auroraTags(ownTags);
      const result = (await testConn()) as { success: boolean };
      expect(result.success).toBe(true);
    });

    test("update of the config succeeds and is written", async () => {
      stored("AURORA_POSTGRESQL", generated, "CREATE_NEW");
      auroraTags(ownTags);
      await expect(update({ ...generated, port: 5432 })).resolves.toBeDefined();
      const writes = mockDynamoSend.mock.calls.filter(
        ([cmd]: [{ _type?: string }]) => cmd._type === "Update",
      );
      expect(writes).toHaveLength(1);
    });

    test("test refuses a citadel-* cluster whose tags name only the organisation", async () => {
      stored("AURORA_POSTGRESQL", generated, "CREATE_NEW");
      auroraTags({ "citadel:orgId": "org-test" });
      const result = (await testConn()) as { success: boolean };
      expect(result.success).toBe(false);
      expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
    });

    test("test refuses a citadel-* cluster provisioned for another datastore", async () => {
      stored("AURORA_POSTGRESQL", generated, "CREATE_NEW");
      auroraTags({ ...ownTags, "citadel:dataStoreId": "ds-other" });
      const result = (await testConn()) as { success: boolean };
      expect(result.success).toBe(false);
    });

    test("update refuses a citadel-* cluster with no ownership tags and writes nothing", async () => {
      stored("AURORA_POSTGRESQL", generated, "CREATE_NEW");
      auroraTags({});
      await expect(update(generated)).rejects.toThrow(/ownership/i);
      const writes = mockDynamoSend.mock.calls.filter(
        ([cmd]: [{ _type?: string }]) => cmd._type === "Update",
      );
      expect(writes).toHaveLength(0);
    });
  });

  describe("RDS with a generated citadel-* identifier", () => {
    const generated = { dbInstanceIdentifier: "citadel-postgres-1700" };
    const instance = (m: Record<string, string>) =>
      rds.on(DescribeDBInstancesCommand).resolves({
        DBInstances: [
          {
            DBInstanceIdentifier: "citadel-postgres-1700",
            DBInstanceStatus: "available",
            TagList: tags(m),
          },
        ],
      });

    test("test succeeds when the tags name this datastore and organisation", async () => {
      stored("RDS_POSTGRESQL", generated, "CREATE_NEW");
      instance(ownTags);
      const result = (await testConn()) as { success: boolean };
      expect(result.success).toBe(true);
    });

    test("update of the config succeeds when the tags name this datastore", async () => {
      stored("RDS_POSTGRESQL", generated, "CREATE_NEW");
      instance(ownTags);
      await expect(update({ ...generated, port: 5432 })).resolves.toBeDefined();
    });

    test("a citadel-* instance tagged only with the organisation is refused", async () => {
      stored("RDS_POSTGRESQL", generated, "CREATE_NEW");
      instance({ "citadel:orgId": "org-test" });
      const result = (await testConn()) as { success: boolean };
      expect(result.success).toBe(false);
    });

    test("a citadel-* instance provisioned for another datastore is refused", async () => {
      stored("RDS_POSTGRESQL", generated, "CREATE_NEW");
      instance({ ...ownTags, "citadel:dataStoreId": "ds-other" });
      await expect(update(generated)).rejects.toThrow(/ownership/i);
    });

    test("an organisation-tagged tenant-named instance still works", async () => {
      stored(
        "RDS_POSTGRESQL",
        { dbInstanceIdentifier: "tenant-db" },
        "CONNECT_EXISTING",
      );
      rds.on(DescribeDBInstancesCommand).resolves({
        DBInstances: [
          {
            DBInstanceIdentifier: "tenant-db",
            DBInstanceStatus: "available",
            TagList: tags({ "citadel:orgId": "org-test" }),
          },
        ],
      });
      const result = (await testConn()) as { success: boolean };
      expect(result.success).toBe(true);
    });
  });
});
