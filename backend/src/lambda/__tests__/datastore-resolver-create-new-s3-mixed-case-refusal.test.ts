/**
 * CIT-624 (Continuum 01a2484c4bf6): a mixed-case spelling of an existing
 * foreign bucket must be refused by createDataStore BEFORE any IAM role is
 * minted and before any bucket call that could change tags. The preflight
 * normalises the name once, so HeadBucket/GetBucketTagging see the real
 * (lowercase) bucket, find a foreign TagSet and refuse.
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

type HandlerEvent = Parameters<typeof handler>[0];

const REAL_BUCKET = "citadel-code-prod-123456789012-us-east-1";

describe("createDataStore - mixed-case spelling of an existing foreign bucket (CIT-624)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    createBucketClientCredentials = {};

    mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
      if (cmd._type === "Query") return Promise.resolve({ Items: [] });
      return Promise.resolve({});
    });

    // S3 bucket names are case sensitive: only the lowercase name exists.
    mockS3Send.mockImplementation(
      (cmd: { constructor: { name: string }; input: { Bucket: string } }) => {
        if (cmd.input?.Bucket !== REAL_BUCKET) {
          const err = new Error("Not Found") as Error & { name: string };
          err.name = "NotFound";
          return Promise.reject(err);
        }
        if (cmd.constructor.name === "GetBucketTaggingCommand") {
          return Promise.resolve({
            TagSet: [{ Key: "Project", Value: "citadel" }],
          });
        }
        return Promise.resolve({});
      },
    );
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
          clientRequestToken: "tok-create-new-624",
        },
      },
      identity: { username: "test-user", "custom:organization": "org-test" },
    }) as unknown as HandlerEvent;

  const s3Commands = () =>
    mockS3Send.mock.calls.map((c) => c[0].constructor.name as string);

  test("is refused before any role is minted or assumed", async () => {
    await expect(
      handler(
        makeCreateEvent({ bucketName: REAL_BUCKET.replace("code", "CODE") }),
      ),
    ).rejects.toThrow("Bucket ownership verification failed");

    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
  });

  test("never creates or tags a bucket, and the HeadBucket probe used the lowercase name", async () => {
    await expect(
      handler(
        makeCreateEvent({
          bucketName: "Citadel-Code-PROD-123456789012-US-East-1",
        }),
      ),
    ).rejects.toThrow();

    const commands = s3Commands();
    expect(commands).not.toContain("CreateBucketCommand");
    expect(commands).not.toContain("PutBucketTaggingCommand");
    const head = mockS3Send.mock.calls
      .map((c) => c[0])
      .find((c) => c.constructor.name === "HeadBucketCommand");
    expect(head.input.Bucket).toBe(REAL_BUCKET);
  });

  test("keeps the row as ERROR (CIT-700): it is never deleted and never marked CONNECTED", async () => {
    await expect(
      handler(makeCreateEvent({ bucketName: REAL_BUCKET.toUpperCase() })),
    ).rejects.toThrow();

    const sent = mockDynamoSend.mock.calls.map((c) => c[0]);
    expect(sent.some((c) => c._type === "Delete")).toBe(false);
    expect(
      sent.some(
        (c) =>
          c._type === "Update" &&
          c.input?.ExpressionAttributeValues?.[":status"] === "ERROR",
      ),
    ).toBe(true);
    expect(
      sent.some(
        (c) =>
          c._type === "Update" &&
          c.input?.ExpressionAttributeValues?.[":status"] === "CONNECTED",
      ),
    ).toBe(false);
    expect(mockPolicyManager.deleteRole).not.toHaveBeenCalled();
  });
});
