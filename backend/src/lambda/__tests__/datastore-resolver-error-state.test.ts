/**
 * CIT-700: a failed create, update or connect must never delete a data store
 * row.
 *
 * Before the fix, persistErrorState sent a DeleteCommand for the row on any
 * failure. A throttled updateDataStore or a failed connectDataStore therefore
 * erased an existing store's record and left its secret (and role) with
 * nothing pointing at them, and the ERROR status was never written.
 *
 * Contract pinned here:
 * - failed create: the row ends as ERROR with a sanitised errorMessage, and
 *   everything that create made (role, secret, provisioned resource) is
 *   rolled back;
 * - failed connect: the existing row stays and is marked ERROR;
 * - failed update: the existing row is untouched;
 * - only deleteDataStore deletes a row.
 */
import * as fs from "fs";
import * as path from "path";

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

const mockAdapter = {
  category: "datastore" as const,
  spec: {
    type: "KNOWLEDGE_BASE",
    provider: "AWS",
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
type Cmd = {
  _type?: string;
  input?: Record<string, unknown>;
};

const CONNECT_POLICY = [
  { actions: ["bedrock:Retrieve"], resources: ["arn:aws:bedrock:*:*:kb/KB1"] },
];
const PROVISIONED_ARN = "arn:aws:bedrock:us-east-1:123456789012:kb/KB1";
const SECRET_ARN =
  "arn:aws:secretsmanager:us-east-1:123456789012:secret:ds-secret-abc";

const identity = {
  username: "test-user",
  "custom:organization": "org-test",
};

const makeEvent = (
  fieldName: string,
  args: Record<string, unknown>,
): HandlerEvent =>
  ({
    info: { fieldName },
    arguments: args,
    identity,
  }) as unknown as HandlerEvent;

const makeCreateEvent = (overrides: Record<string, unknown> = {}) =>
  makeEvent("createDataStore", {
    input: {
      name: "kb-one",
      type: "KNOWLEDGE_BASE",
      category: "KNOWLEDGE_BASE",
      provisionMode: "CREATE_NEW",
      orgId: "org-test",
      config: JSON.stringify({ resourceName: "kb-one" }),
      clientRequestToken: "tok-1",
      ...overrides,
    },
  });

const sentCommands = (): Cmd[] =>
  mockDynamoSend.mock.calls.map((c) => c[0] as Cmd);
const dynamoOfType = (type: string): Cmd[] =>
  sentCommands().filter((c) => c._type === type);
const secretsOfType = (type: string): Cmd[] =>
  mockSecretsSend.mock.calls
    .map((c) => c[0] as Cmd)
    .filter((c) => c._type === type);

/** The Update that wrote status ERROR, if any. */
const errorWrite = (): Cmd | undefined =>
  dynamoOfType("Update").find(
    (c) =>
      (c.input?.ExpressionAttributeValues as Record<string, unknown>)?.[
        ":status"
      ] === "ERROR",
  );

/** The :values of the ERROR write (empty object when there was none). */
const errorValues = (): Record<string, unknown> =>
  (errorWrite()?.input?.ExpressionAttributeValues as Record<string, unknown>) ??
  {};

const existingRow = {
  dataStoreId: "ds-1",
  name: "existing",
  type: "KNOWLEDGE_BASE",
  status: "CONNECTED",
  provisionMode: "CONNECT_EXISTING",
  orgId: "org-test",
  secretArn: SECRET_ARN,
  resourceArn: PROVISIONED_ARN,
  config: JSON.stringify({ collectionId: "col-1" }),
  version: 3,
};

beforeEach(() => {
  // clearAllMocks keeps the command-constructor implementations set in the
  // factories above; the mocks this file owns are reset one by one.
  jest.clearAllMocks();
  for (const m of [
    ...Object.values(mockAdapter),
    ...Object.values(mockPolicyManager),
    mockDynamoSend,
    mockSecretsSend,
  ]) {
    if (jest.isMockFunction(m)) m.mockReset();
  }
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);

  mockAdapter.requiredPolicies.mockReturnValue({
    provision: [],
    connect: CONNECT_POLICY,
  });
  mockAdapter.preflight.mockResolvedValue(undefined);
  mockAdapter.provision.mockResolvedValue({ resourceArn: PROVISIONED_ARN });
  mockAdapter.connect.mockResolvedValue(undefined);
  mockAdapter.disconnect.mockResolvedValue(undefined);
  mockAdapter.deprovision.mockResolvedValue(undefined);
  mockAdapter.getMetrics.mockResolvedValue({ size: "0 MB", records: 0 });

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

  mockSecretsSend.mockImplementation((cmd: Cmd) =>
    Promise.resolve(cmd._type === "CreateSecret" ? { ARN: SECRET_ARN } : {}),
  );

  mockDynamoSend.mockImplementation((cmd: Cmd) => {
    if (cmd._type === "Query") return Promise.resolve({ Items: [] });
    if (cmd._type === "Get") return Promise.resolve({ Item: existingRow });
    if (cmd._type === "Update") return Promise.resolve({ Attributes: {} });
    return Promise.resolve({});
  });
});

describe("CIT-700 createDataStore failure", () => {
  test("a failure after provisioning leaves an ERROR row and never deletes the row", async () => {
    mockPolicyManager.assumeScopedRole.mockRejectedValue(
      new Error("sts throttled"),
    );

    await expect(handler(makeCreateEvent())).rejects.toThrow("sts throttled");

    expect(dynamoOfType("Delete")).toHaveLength(0);
    const write = errorWrite();
    expect(write).toBeDefined();
    expect(write!.input!.Key).toEqual({ dataStoreId: "test-uuid" });
    expect(write!.input!.ConditionExpression).toBe(
      "attribute_exists(dataStoreId)",
    );
    const values = write!.input!.ExpressionAttributeValues as Record<
      string,
      unknown
    >;
    expect(values[":errorMessage"]).toContain("sts throttled");
  });

  test("rolls back the resource, role and secret this create made", async () => {
    mockPolicyManager.assumeScopedRole.mockRejectedValue(
      new Error("sts throttled"),
    );

    await expect(
      handler(makeCreateEvent({ credentials: JSON.stringify({ k: "v" }) })),
    ).rejects.toThrow("sts throttled");

    expect(mockPolicyManager.deleteRole).toHaveBeenCalledWith(
      "test-uuid",
      "datastore",
    );
    expect(mockAdapter.deprovision).toHaveBeenCalledTimes(1);
    expect(mockAdapter.deprovision.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        dataStoreId: "test-uuid",
        orgId: "org-test",
        recordedResourceArn: PROVISIONED_ARN,
      }),
    );
    const deletedSecrets = secretsOfType("DeleteSecret");
    expect(deletedSecrets).toHaveLength(1);
    expect(deletedSecrets[0].input).toEqual({
      SecretId: SECRET_ARN,
      ForceDeleteWithoutRecovery: true,
    });
  });

  test("a failed provision has no resource to roll back and still leaves an ERROR row", async () => {
    mockAdapter.provision.mockRejectedValue(new Error("quota exceeded"));

    await expect(handler(makeCreateEvent())).rejects.toThrow("quota exceeded");

    expect(mockAdapter.deprovision).not.toHaveBeenCalled();
    expect(mockPolicyManager.deleteRole).not.toHaveBeenCalled();
    expect(dynamoOfType("Delete")).toHaveLength(0);
    expect(errorWrite()).toBeDefined();
  });

  test("a failed connect-existing create does not deprovision a resource it did not make", async () => {
    mockAdapter.connect.mockRejectedValue(new Error("no such bucket"));

    await expect(
      handler(
        makeCreateEvent({
          provisionMode: "CONNECT_EXISTING",
          config: JSON.stringify({ collectionId: "col-1" }),
        }),
      ),
    ).rejects.toThrow("no such bucket");

    expect(mockAdapter.deprovision).not.toHaveBeenCalled();
    expect(dynamoOfType("Delete")).toHaveLength(0);
    expect(errorWrite()).toBeDefined();
  });

  test("the stored errorMessage is redacted and bounded", async () => {
    mockPolicyManager.assumeScopedRole.mockRejectedValue(
      new Error(
        `denied for account 123456789012 password=hunter2hunter2 ${"x".repeat(2000)}`,
      ),
    );

    await expect(handler(makeCreateEvent())).rejects.toThrow();

    const values = errorWrite()!.input!.ExpressionAttributeValues as Record<
      string,
      unknown
    >;
    const message = values[":errorMessage"] as string;
    expect(message).not.toContain("123456789012");
    expect(message).not.toContain("hunter2hunter2");
    expect(message.length).toBeLessThanOrEqual(300);
  });

  test("an ERROR write that itself fails does not mask the original error", async () => {
    mockPolicyManager.assumeScopedRole.mockRejectedValue(
      new Error("sts throttled"),
    );
    mockDynamoSend.mockImplementation((cmd: Cmd) => {
      if (cmd._type === "Query") return Promise.resolve({ Items: [] });
      if (
        cmd._type === "Update" &&
        (cmd.input?.ExpressionAttributeValues as Record<string, unknown>)?.[
          ":status"
        ] === "ERROR"
      ) {
        return Promise.reject(new Error("ddb down"));
      }
      return Promise.resolve({});
    });

    await expect(handler(makeCreateEvent())).rejects.toThrow("sts throttled");
    expect(dynamoOfType("Delete")).toHaveLength(0);
  });

  test("a retry with the same clientRequestToken does not return the earlier ERROR row", async () => {
    mockDynamoSend.mockImplementation((cmd: Cmd) => {
      if (cmd._type === "Query")
        return Promise.resolve({
          Items: [
            {
              dataStoreId: "failed-earlier",
              status: "ERROR",
              clientRequestToken: "tok-1",
            },
          ],
        });
      if (cmd._type === "Update")
        return Promise.resolve({
          Attributes: { dataStoreId: "test-uuid", status: "CONNECTED" },
        });
      return Promise.resolve({});
    });

    const result = (await handler(makeCreateEvent())) as {
      dataStoreId: string;
    };

    expect(result.dataStoreId).toBe("test-uuid");
    expect(dynamoOfType("Put")).toHaveLength(1);
  });

  test("a retry with the same clientRequestToken still returns a live row", async () => {
    mockDynamoSend.mockImplementation((cmd: Cmd) => {
      if (cmd._type === "Query")
        return Promise.resolve({
          Items: [{ dataStoreId: "live", status: "CONNECTED" }],
        });
      return Promise.resolve({});
    });

    const result = (await handler(makeCreateEvent())) as {
      dataStoreId: string;
    };

    expect(result.dataStoreId).toBe("live");
    expect(dynamoOfType("Put")).toHaveLength(0);
  });
});

describe("CIT-700 create rollback leaves a retryable ERROR row", () => {
  const failAfterProvision = () =>
    mockPolicyManager.assumeScopedRole.mockRejectedValue(
      new Error("sts throttled"),
    );
  const withCredentials = () =>
    makeCreateEvent({ credentials: JSON.stringify({ k: "v" }) });

  test("a rollback that succeeds writes neither resourceArn nor secretArn", async () => {
    failAfterProvision();

    await expect(handler(withCredentials())).rejects.toThrow("sts throttled");

    const values = errorValues();
    expect(values[":status"]).toBe("ERROR");
    expect(values).not.toHaveProperty(":resourceArn");
    expect(values).not.toHaveProperty(":secretArn");
    const expression = errorWrite()!.input!.UpdateExpression as string;
    expect(expression).not.toContain("resourceArn");
    expect(expression).not.toContain("secretArn");
  });

  test("a deprovision that rejects keeps the original error, still deletes the secret and writes ERROR with the resourceArn", async () => {
    failAfterProvision();
    mockAdapter.deprovision.mockRejectedValue(new Error("table in use"));

    await expect(handler(withCredentials())).rejects.toThrow("sts throttled");

    expect(secretsOfType("DeleteSecret")).toHaveLength(1);
    expect(dynamoOfType("Delete")).toHaveLength(0);
    const values = errorValues();
    expect(values[":status"]).toBe("ERROR");
    expect(values[":errorMessage"]).toContain("sts throttled");
    expect(values[":resourceArn"]).toBe(PROVISIONED_ARN);
    expect(values).not.toHaveProperty(":secretArn");
    expect(errorWrite()!.input!.UpdateExpression as string).toContain(
      "resourceArn = :resourceArn",
    );
  });

  test("a secret delete that rejects keeps the original error and writes ERROR with the secretArn", async () => {
    failAfterProvision();
    mockSecretsSend.mockImplementation((cmd: Cmd) => {
      if (cmd._type === "CreateSecret")
        return Promise.resolve({ ARN: SECRET_ARN });
      if (cmd._type === "DeleteSecret")
        return Promise.reject(new Error("secrets throttled"));
      return Promise.resolve({});
    });

    await expect(handler(withCredentials())).rejects.toThrow("sts throttled");

    expect(mockAdapter.deprovision).toHaveBeenCalledTimes(1);
    expect(dynamoOfType("Delete")).toHaveLength(0);
    const values = errorValues();
    expect(values[":status"]).toBe("ERROR");
    expect(values[":secretArn"]).toBe(SECRET_ARN);
    expect(values).not.toHaveProperty(":resourceArn");
    expect(errorWrite()!.input!.UpdateExpression as string).toContain(
      "secretArn = :secretArn",
    );
  });

  test("when both rollbacks fail the ERROR row records both ARNs", async () => {
    failAfterProvision();
    mockAdapter.deprovision.mockRejectedValue(new Error("table in use"));
    mockSecretsSend.mockImplementation((cmd: Cmd) => {
      if (cmd._type === "CreateSecret")
        return Promise.resolve({ ARN: SECRET_ARN });
      return Promise.reject(new Error("secrets throttled"));
    });

    await expect(handler(withCredentials())).rejects.toThrow("sts throttled");

    const values = errorValues();
    expect(values[":resourceArn"]).toBe(PROVISIONED_ARN);
    expect(values[":secretArn"]).toBe(SECRET_ARN);
  });

  test("a preflight refusal makes nothing: no role, no provision, no deprovision, the early secret is deleted, and the row is ERROR with the reason", async () => {
    mockAdapter.preflight.mockRejectedValue(
      new Error("bucket belongs to another tenant"),
    );

    await expect(handler(withCredentials())).rejects.toThrow(
      "bucket belongs to another tenant",
    );

    expect(mockAdapter.provision).not.toHaveBeenCalled();
    expect(mockAdapter.connect).not.toHaveBeenCalled();
    expect(mockAdapter.deprovision).not.toHaveBeenCalled();
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    expect(mockPolicyManager.deleteRole).not.toHaveBeenCalled();
    // The secret is stored before the preflight runs, so the rollback removes it.
    expect(secretsOfType("CreateSecret")).toHaveLength(1);
    expect(secretsOfType("DeleteSecret")).toHaveLength(1);
    expect(dynamoOfType("Delete")).toHaveLength(0);
    const values = errorValues();
    expect(values[":status"]).toBe("ERROR");
    expect(values[":errorMessage"]).toContain(
      "bucket belongs to another tenant",
    );
    expect(values).not.toHaveProperty(":resourceArn");
    expect(values).not.toHaveProperty(":secretArn");
  });

  test("deleteDataStore on such an ERROR row hands the recorded ARN to deprovision and deletes the recorded secret", async () => {
    const errorRow = {
      ...existingRow,
      status: "ERROR",
      provisionMode: "CREATE_NEW",
      resourceArn: PROVISIONED_ARN,
      secretArn: SECRET_ARN,
      errorMessage: "Create failed: sts throttled",
    };
    mockDynamoSend.mockImplementation((cmd: Cmd) => {
      if (cmd._type === "Get") return Promise.resolve({ Item: errorRow });
      return Promise.resolve({});
    });

    await handler(makeEvent("deleteDataStore", { dataStoreId: "ds-1" }));

    expect(mockAdapter.deprovision).toHaveBeenCalledTimes(1);
    expect(mockAdapter.deprovision.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        dataStoreId: "ds-1",
        recordedResourceArn: PROVISIONED_ARN,
      }),
    );
    const deletedSecrets = secretsOfType("DeleteSecret");
    expect(deletedSecrets).toHaveLength(1);
    expect(deletedSecrets[0].input).toEqual({
      SecretId: SECRET_ARN,
      ForceDeleteWithoutRecovery: true,
    });
    expect(dynamoOfType("Delete")).toHaveLength(1);
  });
});

describe("CIT-700 updateDataStore failure", () => {
  const updateEvent = () =>
    makeEvent("updateDataStore", {
      input: { dataStoreId: "ds-1", version: 3, name: "renamed" },
    });

  test("a throttled update leaves the existing row alone", async () => {
    mockDynamoSend.mockImplementation((cmd: Cmd) => {
      if (cmd._type === "Get") return Promise.resolve({ Item: existingRow });
      if (cmd._type === "Update") {
        const err = new Error("Rate exceeded");
        err.name = "ProvisionedThroughputExceededException";
        return Promise.reject(err);
      }
      return Promise.resolve({});
    });

    await expect(handler(updateEvent())).rejects.toThrow("Rate exceeded");

    expect(dynamoOfType("Delete")).toHaveLength(0);
    expect(errorWrite()).toBeUndefined();
    // Only the update itself was attempted: no second write of any kind.
    expect(dynamoOfType("Update")).toHaveLength(1);
  });

  test("a version conflict still surfaces as a conflict and writes nothing else", async () => {
    mockDynamoSend.mockImplementation((cmd: Cmd) => {
      if (cmd._type === "Get") return Promise.resolve({ Item: existingRow });
      if (cmd._type === "Update") {
        const err = new Error("conflict");
        err.name = "ConditionalCheckFailedException";
        return Promise.reject(err);
      }
      return Promise.resolve({});
    });

    await expect(handler(updateEvent())).rejects.toThrow(/Version conflict/);
    expect(dynamoOfType("Delete")).toHaveLength(0);
    expect(dynamoOfType("Update")).toHaveLength(1);
  });
});

describe("CIT-700 connectDataStore failure", () => {
  const connectEvent = () =>
    makeEvent("connectDataStore", { dataStoreId: "ds-1" });

  beforeEach(() => {
    // No connect policies: skips the 5 s IAM propagation wait.
    mockAdapter.requiredPolicies.mockReturnValue({
      provision: [],
      connect: [],
    });
    mockSecretsSend.mockResolvedValue({ SecretString: "{}" });
  });

  test("a failed connect keeps the existing row and marks it ERROR", async () => {
    mockAdapter.connect.mockRejectedValue(new Error("connection refused"));

    await expect(handler(connectEvent())).rejects.toThrow("connection refused");

    expect(dynamoOfType("Delete")).toHaveLength(0);
    const write = errorWrite();
    expect(write).toBeDefined();
    expect(write!.input!.Key).toEqual({ dataStoreId: "ds-1" });
    expect(write!.input!.ConditionExpression).toBe(
      "attribute_exists(dataStoreId)",
    );
    const values = write!.input!.ExpressionAttributeValues as Record<
      string,
      unknown
    >;
    expect(values[":errorMessage"]).toContain("connection refused");
  });

  test("a failed connect leaves the stored secret in place", async () => {
    mockAdapter.connect.mockRejectedValue(new Error("connection refused"));

    await expect(handler(connectEvent())).rejects.toThrow();

    expect(secretsOfType("DeleteSecret")).toHaveLength(0);
    expect(mockAdapter.deprovision).not.toHaveBeenCalled();
  });

  test("a failed ERROR write on connect still throws the connect error", async () => {
    mockAdapter.connect.mockRejectedValue(new Error("connection refused"));
    mockDynamoSend.mockImplementation((cmd: Cmd) => {
      if (cmd._type === "Get") return Promise.resolve({ Item: existingRow });
      if (cmd._type === "Update") return Promise.reject(new Error("ddb down"));
      return Promise.resolve({});
    });

    await expect(handler(connectEvent())).rejects.toThrow("connection refused");
    expect(dynamoOfType("Delete")).toHaveLength(0);
  });
});

describe("CIT-700 only deleteDataStore deletes a row", () => {
  test("the resolver sends a DeleteCommand from exactly one function, deleteDataStore", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "..", "datastore-resolver.ts"),
      "utf8",
    );
    const sites = [...source.matchAll(/new DeleteCommand\(/g)].map(
      (m) => m.index as number,
    );
    expect(sites).toHaveLength(1);

    const start = source.indexOf("async function deleteDataStore(");
    const rest = source.slice(start + 1);
    const next = rest.search(/\n(?:export )?async function /);
    const end = next === -1 ? source.length : start + 1 + next;
    expect(sites[0]).toBeGreaterThan(start);
    expect(sites[0]).toBeLessThan(end);
  });
});
