/**
 * Org-minted external id on the datastore hops: createDataStore rejects a
 * client-supplied external id, and every cross-account hop (trust policy of
 * citadel-ds-*, customer-role assume) uses the organisation's id. Records
 * created before this are refused by default; a future legacy cutoff is an
 * opt-in grace period during which they keep their stored id.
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

const ORG_ID = "ORG-MINTED-ID-0000000000000000001";
let orgIdRow: { externalId: string } | undefined;
let liveOrg = true;
const metricLines: string[] = [];

function datastoreRow(config: Record<string, unknown>) {
  return {
    dataStoreId: "existing-ds",
    type: "S3",
    config: JSON.stringify(config),
    version: 1,
    status: "DISCONNECTED",
    orgId: "org-test",
  };
}

function installDynamo(storedConfig: Record<string, unknown>) {
  mockDynamoSend.mockImplementation(
    (cmd: { _type?: string; input?: { Key?: { orgId?: string } } }) => {
      if (cmd._type === "Get") {
        const key = cmd.input?.Key?.orgId;
        if (typeof key === "string" && key.startsWith("NAME#")) {
          return Promise.resolve({
            Item: liveOrg
              ? { orgId: key, itemType: "name_reservation", name: "org-test" }
              : undefined,
          });
        }
        if (typeof key === "string" && key.startsWith("EXTERNAL_ID#")) {
          return Promise.resolve({ Item: orgIdRow });
        }
        return Promise.resolve({ Item: datastoreRow(storedConfig) });
      }
      if (cmd._type === "Query") return Promise.resolve({ Items: [] });
      if (cmd._type === "Update")
        return Promise.resolve({
          Attributes: {
            dataStoreId: "existing-ds",
            status: "CONNECTED",
            version: 2,
          },
        });
      return Promise.resolve({});
    },
  );
}

function makeUpdateEvent(config: Record<string, unknown>): HandlerEvent {
  return {
    info: { fieldName: "updateDataStore" },
    arguments: {
      input: {
        dataStoreId: "existing-ds",
        version: 1,
        config: JSON.stringify(config),
      },
    },
    identity: { username: "test-user", "custom:organization": "org-test" },
  } as unknown as HandlerEvent;
}

function makeTestEvent(): HandlerEvent {
  return {
    info: { fieldName: "testDataStoreConnection" },
    arguments: { dataStoreId: "existing-ds", orgId: "org-test" },
    identity: { username: "test-user", "custom:organization": "org-test" },
  } as unknown as HandlerEvent;
}

const FOREIGN_ROLE = `arn:aws:iam::${FOREIGN}:role/CustomerRole`;

describe("CIT-406 datastore hops use the organisation's external id", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetExternalIdCacheForTests();
    orgIdRow = { externalId: ORG_ID };
    liveOrg = true;
    metricLines.length = 0;
    delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
    installDynamo({ bucketName: "b", crossAccountRoleArn: FOREIGN_ROLE });
    jest.spyOn(console, "log").mockImplementation((l: unknown) => {
      metricLines.push(String(l));
    });
  });
  afterEach(() => jest.restoreAllMocks());

  describe("createDataStore (new records)", () => {
    it("rejects a client-supplied external id with the platform-minted message", async () => {
      const event = makeCreateEvent({
        bucketName: "b",
        crossAccountRoleArn: FOREIGN_ROLE,
        externalId: "tenant-chosen",
      });
      await expect(handler(event)).rejects.toThrow(
        "external id is minted by the platform",
      );
      await expect(handler(event)).rejects.toBeInstanceOf(ValidationError);
      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
      expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
    });

    it("rejects a client-supplied external id even without a cross-account role", async () => {
      const event = makeCreateEvent({
        bucketName: "b",
        externalId: "tenant-chosen",
      });
      await expect(handler(event)).rejects.toThrow(
        "external id is minted by the platform",
      );
    });

    it("uses the org id in the citadel-ds trust policy and the customer-role assume", async () => {
      const event = makeCreateEvent({
        bucketName: "b",
        crossAccountRoleArn: FOREIGN_ROLE,
      });
      await handler(event);

      expect(mockPolicyManager.ensureRole).toHaveBeenCalledWith(
        "test-ds-uuid",
        expect.any(Array),
        PLATFORM,
        "datastore",
        FOREIGN_ROLE,
        expect.any(Array),
        ORG_ID,
        expect.any(Object),
      );
      expect(mockPolicyManager.assumeScopedRole).toHaveBeenCalledWith(
        "test-ds-uuid",
        PLATFORM,
        "datastore",
        FOREIGN_ROLE,
        ORG_ID,
        expect.objectContaining({ hop: "datastore", org: "org-test" }),
      );
    });

    it("does not persist an external id on the new record", async () => {
      await handler(
        makeCreateEvent({ bucketName: "b", crossAccountRoleArn: FOREIGN_ROLE }),
      );
      const puts = mockDynamoSend.mock.calls
        .map(
          (c) =>
            c[0] as { _type?: string; input?: { Item?: { config?: string } } },
        )
        .filter((c) => c._type === "Put");
      for (const p of puts) {
        expect(JSON.stringify(p.input)).not.toContain(ORG_ID);
      }
    });

    it("fails closed when the organisation has no usable id (no role created)", async () => {
      liveOrg = false;
      orgIdRow = undefined;
      await expect(
        handler(
          makeCreateEvent({
            bucketName: "b",
            crossAccountRoleArn: FOREIGN_ROLE,
          }),
        ),
      ).rejects.toThrow(ValidationError);
      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    });

    it("fails closed when the id was never issued", async () => {
      orgIdRow = undefined;
      await expect(
        handler(
          makeCreateEvent({
            bucketName: "b",
            crossAccountRoleArn: FOREIGN_ROLE,
          }),
        ),
      ).rejects.toThrow(/has not been issued/);
      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    });

    it("still rejects a non-IAM role ARN", async () => {
      await expect(
        handler(
          makeCreateEvent({
            bucketName: "b",
            crossAccountRoleArn: "arn:aws:s3:::evil-bucket",
          }),
        ),
      ).rejects.toThrow(ValidationError);
      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    });
  });

  describe("connectDataStore (existing records)", () => {
    beforeEach(() => {
      // connect waits 5 s for IAM propagation; run the timer callbacks at once
      jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => {
        fn();
        return 0 as unknown as NodeJS.Timeout;
      }) as unknown as typeof setTimeout);
    });

    it("uses the org id for a record with no stored id", async () => {
      await handler(makeConnectEvent("existing-ds", {}));
      expect(mockPolicyManager.ensureRole).toHaveBeenCalledWith(
        "existing-ds",
        expect.any(Array),
        PLATFORM,
        "datastore",
        FOREIGN_ROLE,
        expect.any(Array),
        ORG_ID,
        expect.any(Object),
      );
      expect(mockPolicyManager.assumeScopedRole).toHaveBeenCalledWith(
        "existing-ds",
        PLATFORM,
        "datastore",
        FOREIGN_ROLE,
        ORG_ID,
        expect.objectContaining({ hop: "datastore", org: "org-test" }),
      );
    });

    it("legacy record with no cutoff configured: refused by default with a re-attestation message", async () => {
      installDynamo({
        bucketName: "b",
        crossAccountRoleArn: FOREIGN_ROLE,
        externalId: "legacy-ext",
      });
      await expect(
        handler(makeConnectEvent("existing-ds", {})),
      ).rejects.toThrow(/re-attest/i);
      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
      expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
      expect(
        metricLines.filter((l) => l.includes("ExternalIdLegacyUsed")),
      ).toHaveLength(0);
    });

    it("legacy record during a grace period (future cutoff): uses the stored id and emits ExternalIdLegacyUsed", async () => {
      process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2999-01-01T00:00:00Z";
      installDynamo({
        bucketName: "b",
        crossAccountRoleArn: FOREIGN_ROLE,
        externalId: "legacy-ext",
      });
      await handler(makeConnectEvent("existing-ds", {}));
      expect(mockPolicyManager.ensureRole).toHaveBeenCalledWith(
        "existing-ds",
        expect.any(Array),
        PLATFORM,
        "datastore",
        FOREIGN_ROLE,
        expect.any(Array),
        "legacy-ext",
        expect.any(Object),
      );
      const emf = metricLines.filter((l) => l.includes("ExternalIdLegacyUsed"));
      expect(emf.length).toBeGreaterThan(0);
      expect(emf[0]).toContain('"Hop":"datastore"');
      expect(emf[0]).not.toContain("legacy-ext");
    });

    it("legacy record after the cutoff: refused with a re-attestation message", async () => {
      process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2000-01-01T00:00:00Z";
      installDynamo({
        bucketName: "b",
        crossAccountRoleArn: FOREIGN_ROLE,
        externalId: "legacy-ext",
      });
      await expect(
        handler(makeConnectEvent("existing-ds", {})),
      ).rejects.toThrow(/re-attest/i);
      expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    });
  });

  describe("updateDataStore", () => {
    it("rejects introducing an external id on a record that has none", async () => {
      await expect(
        handler(
          makeUpdateEvent({
            bucketName: "b",
            crossAccountRoleArn: FOREIGN_ROLE,
            externalId: "tenant-chosen",
          }),
        ),
      ).rejects.toThrow("external id is minted by the platform");
    });

    it("rejects changing a legacy record's stored id", async () => {
      installDynamo({
        bucketName: "b",
        crossAccountRoleArn: FOREIGN_ROLE,
        externalId: "legacy-ext",
      });
      await expect(
        handler(
          makeUpdateEvent({
            bucketName: "b",
            crossAccountRoleArn: FOREIGN_ROLE,
            externalId: "another",
          }),
        ),
      ).rejects.toThrow("external id is minted by the platform");
    });

    it("accepts a legacy record re-sending its unchanged stored id", async () => {
      installDynamo({
        bucketName: "b",
        crossAccountRoleArn: FOREIGN_ROLE,
        externalId: "legacy-ext",
      });
      await expect(
        handler(
          makeUpdateEvent({
            bucketName: "b",
            crossAccountRoleArn: FOREIGN_ROLE,
            externalId: "legacy-ext",
          }),
        ),
      ).resolves.toBeDefined();
    });
  });

  describe("testDataStoreConnection", () => {
    it("assumes the customer role with the org id", async () => {
      await handler(makeTestEvent());
      expect(mockPolicyManager.assumeScopedRole).toHaveBeenCalledWith(
        "existing-ds",
        PLATFORM,
        "datastore",
        FOREIGN_ROLE,
        ORG_ID,
        expect.objectContaining({ hop: "datastore", org: "org-test" }),
      );
    });
  });
});
