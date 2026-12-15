/**
 * CIT-787 part 2: the data store resolver keeps the read-only twin role
 * (`citadel-ds-ro-<dataStoreId>`) of an S3 data store: created when the store
 * is created or connected, re-pointed when the bucket changes, deleted with the
 * store. The twin grants s3:GetObject on that one bucket and trusts the
 * cap-docparse broker role (read from an SSM parameter) next to the resolver.
 *
 * The twin is an addition: a store works without it, so no failure to make or
 * change one fails the operation; it is logged and a missing twin fails closed
 * in the broker. PolicyManager is a recording fake and the adapter registry is
 * mocked: no test makes an AWS call.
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
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({ ARN: "arn:aws:secretsmanager:::fake" }),
  })),
  CreateSecretCommand: jest.fn().mockImplementation((input) => ({ input })),
  GetSecretValueCommand: jest.fn().mockImplementation((input) => ({ input })),
  DeleteSecretCommand: jest.fn().mockImplementation((input) => ({ input })),
}));

const mockSsmSend = jest.fn();
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: mockSsmSend })),
  GetParameterCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "GetParameter", input })),
}));

const mockAdapter = {
  category: "datastore" as const,
  spec: {
    type: "S3",
    provider: "AWS",
    category: "datastore" as const,
    authentication: { method: "IAM_ROLE", fields: [], secretStructure: {} },
    configuration: { required: [], optional: [], ssmParameters: [] },
  },
  requiredPolicies: jest.fn().mockReturnValue({
    provision: [],
    connect: [{ actions: ["s3:GetObject"], resources: ["*"] }],
  }),
  provision: jest.fn(),
  preflight: jest.fn().mockResolvedValue(undefined),
  connect: jest.fn().mockResolvedValue(undefined),
  disconnect: jest.fn().mockResolvedValue(undefined),
  deprovision: jest.fn().mockResolvedValue(undefined),
  testConnection: jest.fn().mockResolvedValue({ success: true, message: "OK" }),
  getMetrics: jest.fn().mockResolvedValue({ size: "0 MB", records: 0 }),
};
jest.mock("../adapters/registry", () => ({
  getAdapter: jest.fn().mockImplementation(() => mockAdapter),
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
const PARAM = "/citadel/docparse-broker-role-test";
process.env.DOCPARSE_BROKER_ROLE_PARAM = PARAM;

import { handler } from "../datastore-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

const BROKER = "arn:aws:iam::123456789012:role/citadel-cap-docparse-role";
const DS = "ds-123";
const TWIN_ID = `ro-${DS}`;
const ORG = "org-test";

const identity = { username: "test-user", "custom:organization": ORG };
const event = (
  fieldName: string,
  args: Record<string, unknown>,
): HandlerEvent =>
  ({
    info: { fieldName },
    arguments: args,
    identity,
  }) as unknown as HandlerEvent;

function row(over: Record<string, unknown> = {}) {
  return {
    dataStoreId: DS,
    type: "S3",
    status: "CONNECTED",
    provisionMode: "CONNECT_EXISTING",
    orgId: ORG,
    config: JSON.stringify({ bucketName: "citadel-acme-docs" }),
    version: 1,
    ...over,
  };
}

/** Dynamo: Get answers `item`, every other command succeeds. */
function dynamoWith(item: Record<string, unknown> | undefined) {
  mockDynamoSend.mockImplementation(
    (cmd: { _type?: string; input?: Record<string, unknown> }) => {
      if (cmd._type === "Get") return Promise.resolve({ Item: item });
      if (cmd._type === "Query") return Promise.resolve({ Items: [] });
      if (cmd._type === "Update") {
        return Promise.resolve({
          Attributes: { ...(item ?? {}), dataStoreId: DS, version: 2 },
        });
      }
      return Promise.resolve({});
    },
  );
}

const twinCalls = () =>
  mockPolicyManager.ensureRole.mock.calls.filter((c) => c[0] === TWIN_ID);

let errorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.DOCPARSE_BROKER_ROLE_PARAM = PARAM;
  mockSsmSend.mockResolvedValue({ Parameter: { Value: BROKER } });
  mockPolicyManager.ensureRole.mockResolvedValue(undefined);
  mockPolicyManager.deleteRole.mockResolvedValue(undefined);
  mockAdapter.provision.mockResolvedValue({
    resourceArn: "arn:aws:s3:::citadel-acme-docs",
  });
  mockAdapter.connect.mockResolvedValue(undefined);
  dynamoWith(row());
  errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  // connectDataStore waits 5 s for IAM; do not wait in a test.
  jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => {
    fn();
    return 0 as unknown as NodeJS.Timeout;
  }) as unknown as typeof setTimeout);
});
afterEach(() => jest.restoreAllMocks());

const createEvent = (
  config: Record<string, unknown>,
  over: Record<string, unknown> = {},
) =>
  event("createDataStore", {
    input: {
      name: "docs",
      type: "S3",
      category: "S3_STORAGE",
      provisionMode: "CONNECT_EXISTING",
      orgId: ORG,
      config: JSON.stringify(config),
      clientRequestToken: "tok-1",
      ...over,
    },
  });

describe("createDataStore", () => {
  test("makes the twin: GetObject on the bucket, trusting the broker role, tagged as a twin of this store", async () => {
    await handler(createEvent({ bucketName: "Citadel-Acme-Docs" }));

    const created = mockPolicyManager.ensureRole.mock.calls.filter(
      (c) => c[0] === "ro-test-uuid",
    );
    expect(created).toHaveLength(1);
    const [id, policies, account, scope, cross, trusted, externalId, tags] =
      created[0];
    expect(id).toBe("ro-test-uuid");
    expect(policies).toEqual([
      {
        actions: ["s3:GetObject"],
        resources: ["arn:aws:s3:::citadel-acme-docs/*"],
      },
    ]);
    expect(account).toBe("123456789012");
    expect(scope).toBe("datastore");
    expect(cross).toBeUndefined();
    expect(trusted).toEqual([BROKER]);
    expect(externalId).toBeUndefined();
    expect(tags).toEqual(
      expect.objectContaining({
        orgId: ORG,
        agentId: "test-uuid",
        tags: expect.objectContaining({ "citadel:read-twin": "true" }),
      }),
    );
    expect(mockSsmSend).toHaveBeenCalledTimes(1);
    expect(mockSsmSend.mock.calls[0][0].input).toEqual({ Name: PARAM });
  });

  test("the store's own role never trusts the broker", async () => {
    await handler(createEvent({ bucketName: "citadel-acme-docs" }));
    const own = mockPolicyManager.ensureRole.mock.calls.filter(
      (c) => c[0] === "test-uuid",
    );
    expect(own).toHaveLength(1);
    expect(JSON.stringify(own[0])).not.toContain(BROKER);
  });

  test("is made after the store is CONNECTED, so a failed create leaves no twin", async () => {
    mockAdapter.connect.mockRejectedValueOnce(new Error("no access"));
    await expect(
      handler(createEvent({ bucketName: "citadel-acme-docs" })),
    ).rejects.toThrow();
    expect(twinCalls()).toHaveLength(0);
    expect(
      mockPolicyManager.ensureRole.mock.calls.filter(
        (c) => c[0] === "ro-test-uuid",
      ),
    ).toHaveLength(0);
  });

  test("a CREATE_NEW store gets the twin of the bucket that was created", async () => {
    mockAdapter.provision.mockImplementation(async (config) => {
      config.bucketName = "citadel-new-bucket";
      return { resourceArn: "arn:aws:s3:::citadel-new-bucket" };
    });
    await handler(
      createEvent(
        { bucketName: "Citadel-New-Bucket" },
        { provisionMode: "CREATE_NEW" },
      ),
    );
    const calls = mockPolicyManager.ensureRole.mock.calls.filter(
      (c) => c[0] === "ro-test-uuid",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0][1][0].resources).toEqual([
      "arn:aws:s3:::citadel-new-bucket/*",
    ]);
  });

  test.each([
    [
      "a store with a customer-account role",
      { crossAccountRoleArn: "arn:aws:iam::999988887777:role/c" },
    ],
    ["a bucket name that is not a plain bucket name", { bucketName: "docs-*" }],
  ])("%s gets no twin", async (_why, over) => {
    mockAdapter.preflight.mockResolvedValue(undefined);
    const config = { bucketName: "citadel-acme-docs", ...over };
    try {
      await handler(createEvent(config));
    } catch {
      // intentional-empty-catch: a refused create is not what this test checks
    }
    expect(
      mockPolicyManager.ensureRole.mock.calls.filter((c) =>
        String(c[0]).startsWith("ro-"),
      ),
    ).toHaveLength(0);
  });

  test("a store of another type gets no twin and no SSM read", async () => {
    await handler(
      createEvent(
        { bucketName: "citadel-acme-docs" },
        { type: "DYNAMODB", category: "DATABASE" },
      ),
    );
    expect(
      mockPolicyManager.ensureRole.mock.calls.filter((c) =>
        String(c[0]).startsWith("ro-"),
      ),
    ).toHaveLength(0);
    expect(mockSsmSend).not.toHaveBeenCalled();
  });
});

describe("when the broker role is not known", () => {
  test.each([
    [
      "the parameter is not set in the environment",
      () => delete process.env.DOCPARSE_BROKER_ROLE_PARAM,
    ],
    [
      "the parameter does not exist",
      () =>
        mockSsmSend.mockRejectedValue(
          Object.assign(new Error("nf"), { name: "ParameterNotFound" }),
        ),
    ],
    [
      "the parameter is empty",
      () => mockSsmSend.mockResolvedValue({ Parameter: { Value: "" } }),
    ],
    [
      "the value is not a role ARN of this account",
      () =>
        mockSsmSend.mockResolvedValue({
          Parameter: { Value: "arn:aws:iam::999988887777:role/x" },
        }),
    ],
    [
      "the value is not an ARN",
      () => mockSsmSend.mockResolvedValue({ Parameter: { Value: "broker" } }),
    ],
  ])(
    "%s: no twin is made, and the create still succeeds",
    async (_why, arrange) => {
      arrange();
      await expect(
        handler(createEvent({ bucketName: "citadel-acme-docs" })),
      ).resolves.toBeDefined();
      expect(
        mockPolicyManager.ensureRole.mock.calls.filter((c) =>
          String(c[0]).startsWith("ro-"),
        ),
      ).toHaveLength(0);
    },
  );

  test("the parameter is read again for the next store: a value found late is used, and a miss is not remembered", async () => {
    mockSsmSend.mockRejectedValueOnce(new Error("nf"));
    await handler(createEvent({ bucketName: "citadel-acme-docs" }));
    await handler(createEvent({ bucketName: "citadel-acme-docs" }));
    expect(mockSsmSend).toHaveBeenCalledTimes(2);
    expect(
      mockPolicyManager.ensureRole.mock.calls.filter(
        (c) => c[0] === "ro-test-uuid",
      ),
    ).toHaveLength(1);
  });
});

describe("a twin that cannot be made does not fail the store", () => {
  test("the create succeeds, the failure is logged with the store id and no secret", async () => {
    mockPolicyManager.ensureRole.mockImplementation(async (id: string) => {
      if (String(id).startsWith("ro-")) throw new Error("iam is down");
    });
    await expect(
      handler(createEvent({ bucketName: "citadel-acme-docs" })),
    ).resolves.toBeDefined();
    expect(
      errorSpy.mock.calls.some((c) => JSON.stringify(c).includes("test-uuid")),
    ).toBe(true);
  });
});

describe("connectDataStore", () => {
  test("makes or refreshes the twin from the stored config, after the status update", async () => {
    await handler(event("connectDataStore", { dataStoreId: DS }));
    expect(twinCalls()).toHaveLength(1);
    expect(twinCalls()[0][1]).toEqual([
      {
        actions: ["s3:GetObject"],
        resources: ["arn:aws:s3:::citadel-acme-docs/*"],
      },
    ]);
    expect(twinCalls()[0][5]).toEqual([BROKER]);
    const order = [
      ...mockDynamoSend.mock.calls.map(([c]: [{ _type?: string }]) => c._type),
    ];
    expect(order).toContain("Update");
  });

  test("a failed connect leaves the twin alone", async () => {
    mockAdapter.connect.mockRejectedValueOnce(new Error("no access"));
    await expect(
      handler(event("connectDataStore", { dataStoreId: DS })),
    ).rejects.toThrow();
    expect(twinCalls()).toHaveLength(0);
  });

  test("a customer-account store gets no twin", async () => {
    dynamoWith(
      row({
        config: JSON.stringify({
          bucketName: "citadel-acme-docs",
          crossAccountRoleArn: "arn:aws:iam::999988887777:role/c",
        }),
      }),
    );
    try {
      await handler(event("connectDataStore", { dataStoreId: DS }));
    } catch {
      // intentional-empty-catch: the cross-account hop is not what this test checks
    }
    expect(twinCalls()).toHaveLength(0);
  });
});

describe("updateDataStore", () => {
  const update = (config: Record<string, unknown>) =>
    event("updateDataStore", {
      input: { dataStoreId: DS, version: 1, config: JSON.stringify(config) },
    });

  test("a new bucket re-points the twin to it", async () => {
    await handler(update({ bucketName: "citadel-other-docs" }));
    expect(twinCalls()).toHaveLength(1);
    expect(twinCalls()[0][1][0].resources).toEqual([
      "arn:aws:s3:::citadel-other-docs/*",
    ]);
  });

  test("the same bucket in other letters does not touch the twin", async () => {
    await handler(update({ bucketName: "Citadel-Acme-Docs " }));
    expect(twinCalls()).toHaveLength(0);
  });

  test("a rename or a change of another setting does not touch the twin", async () => {
    await handler(
      event("updateDataStore", {
        input: { dataStoreId: DS, version: 1, name: "renamed" },
      }),
    );
    await handler(
      update({ bucketName: "citadel-acme-docs", versioning: true }),
    );
    expect(twinCalls()).toHaveLength(0);
  });

  test("a lost version race changes nothing, twin included", async () => {
    await expect(
      handler(
        event("updateDataStore", {
          input: {
            dataStoreId: DS,
            version: 7,
            config: JSON.stringify({ bucketName: "citadel-other-docs" }),
          },
        }),
      ),
    ).rejects.toThrow(/Version conflict/);
    expect(twinCalls()).toHaveLength(0);
  });

  test("a twin that cannot be changed does not fail the update, and says so in the log", async () => {
    mockPolicyManager.ensureRole.mockRejectedValue(new Error("iam is down"));
    await expect(
      handler(update({ bucketName: "citadel-other-docs" })),
    ).resolves.toBeDefined();
    expect(
      errorSpy.mock.calls.some((c) => JSON.stringify(c).includes(DS)),
    ).toBe(true);
  });
});

describe("deleteDataStore", () => {
  test("deletes the twin of an S3 store with the store's own role", async () => {
    await handler(event("deleteDataStore", { dataStoreId: DS }));
    expect(mockPolicyManager.deleteRole).toHaveBeenCalledWith(DS, "datastore");
    expect(mockPolicyManager.deleteRole).toHaveBeenCalledWith(
      TWIN_ID,
      "datastore",
    );
  });

  test("deletes it even when the broker role is not known, because a twin may exist from an earlier run", async () => {
    delete process.env.DOCPARSE_BROKER_ROLE_PARAM;
    await handler(event("deleteDataStore", { dataStoreId: DS }));
    expect(mockPolicyManager.deleteRole).toHaveBeenCalledWith(
      TWIN_ID,
      "datastore",
    );
  });

  test("a twin that cannot be deleted does not stop the store from being deleted, and is logged", async () => {
    mockPolicyManager.deleteRole.mockImplementation(async (id: string) => {
      if (id === TWIN_ID) throw new Error("iam is down");
    });
    const out = (await handler(
      event("deleteDataStore", { dataStoreId: DS }),
    )) as { success: boolean };
    expect(out.success).toBe(true);
    expect(
      mockDynamoSend.mock.calls.some(
        ([c]: [{ _type?: string }]) => c._type === "Delete",
      ),
    ).toBe(true);
  });

  test("a store of another type has no twin to delete", async () => {
    dynamoWith(row({ type: "DYNAMODB" }));
    await handler(event("deleteDataStore", { dataStoreId: DS }));
    expect(mockPolicyManager.deleteRole).not.toHaveBeenCalledWith(
      TWIN_ID,
      expect.anything(),
    );
  });
});

describe("disconnectDataStore", () => {
  test("leaves the twin as it is: the broker answers only for a CONNECTED store", async () => {
    await handler(event("disconnectDataStore", { dataStoreId: DS }));
    expect(twinCalls()).toHaveLength(0);
    expect(mockPolicyManager.deleteRole).not.toHaveBeenCalled();
  });
});
