/**
 * CIT-254 C12: datastore-resolver createDataStore / connectDataStore reject
 * bad crossAccountRoleArn values via arn-safety.ts.
 *
 * Per site: two negatives (foreign account whose organisation has no issued
 * external id; non-IAM ARN) + positive. Since CIT-406 the external id is the
 * organisation's, minted by the platform; the hop-level coverage lives in
 * datastore-resolver-org-external-id.test.ts.
 */

// ---- Mock setup (same shape as sibling datastore-resolver-create.test.ts) ----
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
      .mockImplementation((input: unknown) => ({ _type: "Put", input })),
    GetCommand: jest
      .fn()
      .mockImplementation((input: unknown) => ({ _type: "Get", input })),
    UpdateCommand: jest
      .fn()
      .mockImplementation((input: unknown) => ({ _type: "Update", input })),
    DeleteCommand: jest
      .fn()
      .mockImplementation((input: unknown) => ({ _type: "Delete", input })),
    QueryCommand: jest
      .fn()
      .mockImplementation((input: unknown) => ({ _type: "Query", input })),
  };
});

const mockSecretsSend = jest.fn();
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest
    .fn()
    .mockImplementation(() => ({ send: mockSecretsSend })),
  CreateSecretCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ _type: "CreateSecret", input })),
  GetSecretValueCommand: jest.fn().mockImplementation((input: unknown) => ({
    _type: "GetSecretValue",
    input,
  })),
  DeleteSecretCommand: jest.fn().mockImplementation((input: unknown) => ({
    _type: "DeleteSecret",
    input,
  })),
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
    provision: [{ actions: ["s3:*"], resources: ["*"] }],
    connect: [{ actions: ["s3:GetObject"], resources: ["*"] }],
  }),
  provision: jest
    .fn()
    .mockResolvedValue({ resourceArn: "arn:aws:s3:::bucket" }),
  connect: jest.fn().mockResolvedValue(undefined),
  disconnect: jest.fn().mockResolvedValue(undefined),
  deprovision: jest.fn().mockResolvedValue(undefined),
  testConnection: jest.fn().mockResolvedValue({ success: true, message: "OK" }),
  getMetrics: jest.fn().mockResolvedValue({ size: "0 MB", records: 0 }),
};
jest.mock("../adapters/registry", () => ({
  getAdapter: jest.fn().mockReturnValue(mockAdapter),
}));

const PLATFORM = "123456789012";
/** Answer the organisation rows the external-id lookup reads; delegate the rest. */
function withOrgRows(
  inner: (cmd: { _type?: string }) => Promise<unknown>,
): (cmd: {
  _type?: string;
  input?: { Key?: { orgId?: string } };
}) => Promise<unknown> {
  return (cmd) => {
    const key = cmd.input?.Key?.orgId;
    if (cmd._type === "Get" && typeof key === "string") {
      if (key.startsWith("NAME#")) {
        return Promise.resolve({
          Item: { orgId: key, itemType: "name_reservation", name: "org-test" },
        });
      }
      if (key.startsWith("EXTERNAL_ID#")) {
        return Promise.resolve({
          Item: orgIdIssued
            ? { orgId: key, externalId: "org-minted-id" }
            : undefined,
        });
      }
    }
    return inner(cmd);
  };
}

const FOREIGN = "999888777666";

const mockPolicyManager = {
  getAccountContext: jest
    .fn()
    .mockResolvedValue({ accountId: PLATFORM, region: "us-east-1" }),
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

// Mock trust-path (soft gate, non-blocking)
jest.mock("../../utils/trust-path", () => ({
  computeTrustPath: jest.fn().mockResolvedValue({
    hops: [],
    notes: [],
    findings: [],
    clean: true,
  }),
}));

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("test-ds-uuid") }));

process.env.DATASTORES_TABLE = "TestDataStoresTable";
process.env.ORGANIZATIONS_TABLE = "TestOrgsTable";

let orgIdIssued = true;

import { handler } from "../datastore-resolver";
import { ValidationError } from "../adapters/errors";
import { __resetExternalIdCacheForTests } from "../../utils/external-id";

type HandlerEvent = Parameters<typeof handler>[0];

function makeCreateEvent(config: Record<string, unknown>): HandlerEvent {
  return {
    info: { fieldName: "createDataStore" },
    arguments: {
      input: {
        orgId: "org-test",
        name: "test-ds",
        type: "S3",
        category: "storage",
        provisionMode: "CREATE_NEW",
        config: JSON.stringify(config),
      },
    },
    identity: { username: "test-user", "custom:organization": "org-test" },
  } as unknown as HandlerEvent;
}

function makeConnectEvent(
  dataStoreId: string,
  _config: Record<string, unknown>,
): HandlerEvent {
  return {
    info: { fieldName: "connectDataStore" },
    arguments: { dataStoreId, orgId: "org-test" },
    identity: { username: "test-user", "custom:organization": "org-test" },
  } as unknown as HandlerEvent;
}

describe("CIT-254 C12 — datastore-resolver ARN binding", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
    __resetExternalIdCacheForTests();
    orgIdIssued = true;
    mockDynamoSend.mockImplementation(
      withOrgRows((cmd: { _type?: string }) => {
        if (cmd._type === "Query") return Promise.resolve({ Items: [] });
        if (cmd._type === "Put") return Promise.resolve({});
        if (cmd._type === "Update")
          return Promise.resolve({
            Attributes: {
              dataStoreId: "test-ds-uuid",
              status: "CONNECTED",
              version: 1,
            },
          });
        if (cmd._type === "Get")
          return Promise.resolve({
            Item: {
              dataStoreId: "existing-ds",
              type: "S3",
              config: JSON.stringify({
                bucketName: "b",
                crossAccountRoleArn: `arn:aws:iam::${FOREIGN}:role/CustomerRole`,
              }),
              version: 1,
              status: "DISCONNECTED",
              orgId: "org-test",
            },
          });
        return Promise.resolve({});
      }),
    );
  });

  describe("createDataStore", () => {
    // --- Negative: cross-account while the org has no issued external id ---
    it("rejects crossAccountRoleArn in a foreign account when the org id was not issued", async () => {
      orgIdIssued = false;
      const event = makeCreateEvent({
        bucketName: "b",
        crossAccountRoleArn: `arn:aws:iam::${FOREIGN}:role/CustomerRole`,
      });

      await expect(handler(event)).rejects.toThrow(ValidationError);
      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    });

    // --- Negative: non-IAM ARN ---
    it("rejects a non-IAM ARN (arn:aws:s3:::bucket)", async () => {
      const event = makeCreateEvent({
        bucketName: "b",
        crossAccountRoleArn: "arn:aws:s3:::evil-bucket",
      });

      await expect(handler(event)).rejects.toThrow(ValidationError);
      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    });

    // --- Positive: valid cross-account role with externalId ---
    it("accepts a valid cross-account IAM role and uses the org's external id", async () => {
      const event = makeCreateEvent({
        bucketName: "b",
        crossAccountRoleArn: `arn:aws:iam::${FOREIGN}:role/CustomerRole`,
      });

      const result = await handler(event);
      expect(result).toBeDefined();
      // ensureRole was called with the externalId
      expect(mockPolicyManager.ensureRole).toHaveBeenCalledWith(
        "test-ds-uuid",
        expect.any(Array),
        PLATFORM,
        "datastore",
        `arn:aws:iam::${FOREIGN}:role/CustomerRole`,
        expect.any(Array),
        "org-minted-id",
        expect.any(Object),
      );
    });
  });

  describe("connectDataStore", () => {
    // --- Negative: cross-account while the org has no issued external id ---
    it("rejects a stored crossAccountRoleArn when the org id was not issued", async () => {
      orgIdIssued = false;
      const event = makeConnectEvent("existing-ds", {});

      await expect(handler(event)).rejects.toThrow(ValidationError);
      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    });

    // --- Positive: stored config with externalId ---
    it("accepts a stored crossAccountRoleArn when a legacy record carries its own externalId (grace period)", async () => {
      // A stored legacy id is refused by default; a future cutoff opts in.
      process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2999-01-01T00:00:00Z";
      jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => {
        fn();
        return 0 as unknown as NodeJS.Timeout;
      }) as unknown as typeof setTimeout);
      mockDynamoSend.mockImplementation(
        withOrgRows((cmd: { _type?: string }) => {
          if (cmd._type === "Get")
            return Promise.resolve({
              Item: {
                dataStoreId: "existing-ds",
                type: "S3",
                config: JSON.stringify({
                  bucketName: "b",
                  crossAccountRoleArn: `arn:aws:iam::${FOREIGN}:role/CustomerRole`,
                  externalId: "ext-xyz",
                }),
                version: 1,
                status: "DISCONNECTED",
                orgId: "org-test",
              },
            });
          if (cmd._type === "Update")
            return Promise.resolve({
              Attributes: {
                dataStoreId: "existing-ds",
                status: "CONNECTED",
                version: 2,
              },
            });
          return Promise.resolve({ Items: [] });
        }),
      );

      const event = makeConnectEvent("existing-ds", {});
      const result = await handler(event);
      expect(result).toBeDefined();
      expect(mockPolicyManager.ensureRole).toHaveBeenCalledWith(
        "existing-ds",
        expect.any(Array),
        PLATFORM,
        "datastore",
        `arn:aws:iam::${FOREIGN}:role/CustomerRole`,
        expect.any(Array),
        "ext-xyz",
        expect.any(Object),
      );
    });
  });
});
