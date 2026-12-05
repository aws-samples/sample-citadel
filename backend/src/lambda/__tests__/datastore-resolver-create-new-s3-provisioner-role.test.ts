/**
 * CIT-585: an S3 CREATE_NEW datastore needs s3:CreateBucket (and the other
 * `provision` policies) to create its bucket. That policy must live on a
 * transient PROVISIONER role that only the platform Lambda can assume, never on
 * the tenant-assumable `citadel-ds-<id>` datastore role, whose trust policy
 * names the tenant's own cross-account role (and any additional principal).
 *
 * The provisioner reuses PolicyManager (scope "datastore", so it carries the
 * datastore permissions boundary from CIT-557 and sits under the existing
 * `citadel-ds-*` IAM grants) under the resource id `prov-<dataStoreId>`; its
 * trust is the platform Lambda role only, because no cross-account role and no
 * additional principal are passed. It is deleted as soon as provisioning ends,
 * on success and on failure.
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

jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({ ARN: "arn:aws:secretsmanager:::fake" }),
  })),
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

// Mock the S3 SDK client so S3Adapter.provision's internal calls resolve
// without hitting AWS, but keep S3Adapter's own code (and credential-guard)
// real, so the credential check in makeClient actually runs.
const mockS3Send = jest.fn();
let lastS3ClientCredentials: unknown;
// Maps the SDK command name (e.g. "CreateBucketCommand") to the credentials
// object the S3Client that issued it was constructed with — recorded only
// on the FIRST client to issue that command, since makeClient constructs a
// fresh S3Client per adapter method call.
let createBucketClientCredentials: Record<string, unknown>;
jest.mock("@aws-sdk/client-s3", () => {
  const actual = jest.requireActual("@aws-sdk/client-s3");
  return {
    ...actual,
    S3Client: jest.fn().mockImplementation((cfg: { credentials?: unknown }) => {
      lastS3ClientCredentials = cfg?.credentials;
      const creds = cfg?.credentials;
      return {
        send: (cmd: { constructor: { name: string } }) => {
          createBucketClientCredentials[cmd.constructor.name] =
            createBucketClientCredentials[cmd.constructor.name] ?? creds;
          return mockS3Send(cmd);
        },
      };
    }),
  };
});

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("test-uuid") }));

const mockPolicyManager = {
  getAccountContext: jest
    .fn()
    .mockResolvedValue({ accountId: "123456789012", region: "us-east-1" }),
  ensureRole: jest.fn().mockResolvedValue(undefined),
  assumeScopedRole: jest.fn(),
  deleteRole: jest.fn().mockResolvedValue(undefined),
};
jest.mock("../../utils/policy-manager", () => ({
  PolicyManager: jest.fn().mockImplementation(() => mockPolicyManager),
}));

process.env.DATASTORES_TABLE = "TestDataStoresTable";

import { handler } from "../datastore-resolver";
import { markScopedCredentials } from "../adapters/credential-guard";

type HandlerEvent = Parameters<typeof handler>[0];

const DS_ID = "test-uuid";
const PROVISIONER_ID = `prov-${DS_ID}`;
const TENANT_ROLE = "arn:aws:iam::123456789012:role/tenant-owned-role";

type EnsureRoleCall = unknown[];

function policiesOf(call: EnsureRoleCall): { actions: string[] }[] {
  return call[1] as { actions: string[] }[];
}

describe("createDataStore - CREATE_NEW S3 provision policy stays off the tenant-assumable role (CIT-585)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    lastS3ClientCredentials = undefined;
    createBucketClientCredentials = {};

    mockPolicyManager.assumeScopedRole.mockImplementation(
      async (resourceId: string) =>
        markScopedCredentials({
          accessKeyId: resourceId === PROVISIONER_ID ? "PROV-AKID" : "DS-AKID",
          secretAccessKey: "SECRET",
          sessionToken: "TOKEN",
        }),
    );

    mockDynamoSend.mockImplementation(
      (cmd: { _type?: string; input?: Record<string, unknown> }) => {
        if (cmd._type === "Query") return Promise.resolve({ Items: [] });
        if (cmd._type === "Update") {
          const values = (cmd.input?.ExpressionAttributeValues ?? {}) as Record<
            string,
            unknown
          >;
          return Promise.resolve({
            Attributes: {
              dataStoreId: DS_ID,
              status: values[":status"] ?? "CONNECTED",
              version: 1,
            },
          });
        }
        return Promise.resolve({});
      },
    );

    mockS3Send.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === "HeadBucketCommand") {
        const err = new Error("Not Found") as Error & { name: string };
        err.name = "NotFound";
        return Promise.reject(err);
      }
      if (cmd.constructor.name === "ListObjectsV2Command") {
        return Promise.resolve({ Contents: [], KeyCount: 0 });
      }
      return Promise.resolve({});
    });
  });

  const makeCreateEvent = (config: Record<string, unknown>): HandlerEvent =>
    ({
      info: { fieldName: "createDataStore" },
      arguments: {
        input: {
          name: "new-bucket",
          type: "S3",
          category: "S3_STORAGE",
          provisionMode: "CREATE_NEW",
          orgId: "org-test",
          config: JSON.stringify(config),
          clientRequestToken: "tok-create-new-585",
        },
      },
      identity: { username: "test-user", "custom:organization": "org-test" },
    }) as unknown as HandlerEvent;

  const ensureRoleCallsFor = (id: string) =>
    mockPolicyManager.ensureRole.mock.calls.filter((c) => c[0] === id);

  test("the datastore role is never given s3:CreateBucket", async () => {
    await handler(makeCreateEvent({ bucketName: "citadel-new-bucket" }));

    const dsCalls = ensureRoleCallsFor(DS_ID);
    expect(dsCalls).toHaveLength(1);
    const dsActions = policiesOf(dsCalls[0]).flatMap((p) => p.actions);
    expect(dsActions).not.toContain("s3:CreateBucket");
    expect(dsActions).not.toContain("s3:DeleteBucket");
  });

  test("s3:CreateBucket goes to the provisioner role, which only the platform can assume", async () => {
    await handler(
      makeCreateEvent({
        bucketName: "citadel-new-bucket",
        crossAccountRoleArn: TENANT_ROLE,
      }),
    );

    const provCalls = ensureRoleCallsFor(PROVISIONER_ID);
    expect(provCalls).toHaveLength(1);
    const call = provCalls[0];
    expect(policiesOf(call).flatMap((p) => p.actions)).toContain(
      "s3:CreateBucket",
    );
    // (resourceId, policies, accountId, scope, crossAccountRoleArn,
    //  additionalTrustedPrincipals, externalId, tags)
    expect(call[3]).toBe("datastore");
    expect(call[4]).toBeUndefined();
    expect(call[5] ?? []).toEqual([]);
    expect(call[6]).toBeUndefined();
  });

  test("the provisioner role is tagged citadel:transient so the orphan sweeper can recognise it (CIT-602)", async () => {
    const event = makeCreateEvent({ bucketName: "citadel-new-bucket" });
    (
      event as unknown as { arguments: { input: Record<string, unknown> } }
    ).arguments.input.tags = JSON.stringify({
      team: "data",
      "citadel:transient": "false",
    });

    await handler(event);

    const [call] = ensureRoleCallsFor(PROVISIONER_ID);
    expect(call[7]).toEqual(
      expect.objectContaining({
        tags: expect.objectContaining({
          team: "data",
          "citadel:transient": "true",
        }),
      }),
    );
  });

  test("the provisioner credentials create the bucket without the tenant cross-account hop", async () => {
    await handler(makeCreateEvent({ bucketName: "citadel-new-bucket" }));

    expect(createBucketClientCredentials["CreateBucketCommand"]).toEqual(
      expect.objectContaining({ accessKeyId: "PROV-AKID" }),
    );
    // The provisioner is assumed without the tenant's cross-account hop.
    const provAssume = mockPolicyManager.assumeScopedRole.mock.calls.find(
      (c) => c[0] === PROVISIONER_ID,
    );
    expect(provAssume?.slice(1, 5)).toEqual([
      "123456789012",
      "datastore",
      undefined,
      undefined,
    ]);
    expect(lastS3ClientCredentials).toEqual(
      expect.objectContaining({ accessKeyId: "DS-AKID" }),
    );
  });

  test("the provisioner role is deleted once provisioning succeeds", async () => {
    await handler(makeCreateEvent({ bucketName: "citadel-new-bucket" }));

    expect(mockPolicyManager.deleteRole).toHaveBeenCalledWith(
      PROVISIONER_ID,
      "datastore",
    );
  });

  test("the provisioner role is deleted when provisioning fails, and no datastore role is created", async () => {
    mockS3Send.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === "HeadBucketCommand") {
        const err = new Error("Not Found") as Error & { name: string };
        err.name = "NotFound";
        return Promise.reject(err);
      }
      if (cmd.constructor.name === "CreateBucketCommand") {
        const err = new Error("denied") as Error & { name: string };
        err.name = "AccessDenied";
        return Promise.reject(err);
      }
      return Promise.resolve({});
    });

    await expect(
      handler(makeCreateEvent({ bucketName: "citadel-new-bucket" })),
    ).rejects.toThrow();

    expect(mockPolicyManager.deleteRole).toHaveBeenCalledWith(
      PROVISIONER_ID,
      "datastore",
    );
    expect(ensureRoleCallsFor(DS_ID)).toHaveLength(0);
  });

  test("a failed provisioner role delete does not fail the create", async () => {
    mockPolicyManager.deleteRole.mockRejectedValueOnce(new Error("iam down"));

    await expect(
      handler(makeCreateEvent({ bucketName: "citadel-new-bucket" })),
    ).resolves.toBeDefined();
  });

  test("CONNECT_EXISTING never creates a provisioner role", async () => {
    mockS3Send.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === "GetBucketTaggingCommand") {
        return Promise.resolve({
          TagSet: [
            { Key: "citadel:dataStoreId", Value: DS_ID },
            { Key: "citadel:orgId", Value: "org-test" },
          ],
        });
      }
      if (cmd.constructor.name === "ListObjectsV2Command") {
        return Promise.resolve({ Contents: [], KeyCount: 0 });
      }
      return Promise.resolve({});
    });
    const event = makeCreateEvent({ bucketName: "citadel-existing-bucket" });
    (
      event as unknown as { arguments: { input: Record<string, unknown> } }
    ).arguments.input.provisionMode = "CONNECT_EXISTING";

    await handler(event);

    expect(ensureRoleCallsFor(PROVISIONER_ID)).toHaveLength(0);
    expect(mockPolicyManager.deleteRole).not.toHaveBeenCalledWith(
      PROVISIONER_ID,
      "datastore",
    );
  });
});
