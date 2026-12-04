/**
 * CIT-573 slice 1 on the datastore hop: every cross-account assume names the
 * organisation and the optional read-only analysis role (config.analysisRoleArn)
 * the trust guard inspects the target role through, and a malformed analysis
 * role is refused before anything is created.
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

function makeTestEvent(): HandlerEvent {
  return {
    info: { fieldName: "testDataStoreConnection" },
    arguments: { dataStoreId: "existing-ds", orgId: "org-test" },
    identity: { username: "test-user", "custom:organization": "org-test" },
  } as unknown as HandlerEvent;
}

const FOREIGN_ROLE = `arn:aws:iam::${FOREIGN}:role/CustomerRole`;
const FOREIGN_ANALYSIS = `arn:aws:iam::${FOREIGN}:role/CitadelAnalysis`;

describe("CIT-573 datastore hop passes the trust-guard context", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetExternalIdCacheForTests();
    orgIdRow = { externalId: ORG_ID };
    liveOrg = true;
    metricLines.length = 0;
    delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
    installDynamo({
      bucketName: "b",
      crossAccountRoleArn: FOREIGN_ROLE,
      analysisRoleArn: FOREIGN_ANALYSIS,
    });
    jest.spyOn(console, "log").mockImplementation((l: unknown) => {
      metricLines.push(String(l));
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it("create: assumeScopedRole gets the hop, the caller org and the analysis role", async () => {
    await handler(
      makeCreateEvent({
        bucketName: "b",
        crossAccountRoleArn: FOREIGN_ROLE,
        analysisRoleArn: FOREIGN_ANALYSIS,
      }),
    );
    expect(mockPolicyManager.assumeScopedRole).toHaveBeenCalledWith(
      "test-ds-uuid",
      PLATFORM,
      "datastore",
      FOREIGN_ROLE,
      ORG_ID,
      { hop: "datastore", org: "org-test", analysisRoleArn: FOREIGN_ANALYSIS },
    );
  });

  it("create: no analysis role leaves it undefined (the guard decides by mode)", async () => {
    await handler(
      makeCreateEvent({ bucketName: "b", crossAccountRoleArn: FOREIGN_ROLE }),
    );
    expect(mockPolicyManager.assumeScopedRole).toHaveBeenCalledWith(
      "test-ds-uuid",
      PLATFORM,
      "datastore",
      FOREIGN_ROLE,
      ORG_ID,
      { hop: "datastore", org: "org-test", analysisRoleArn: undefined },
    );
  });

  it("connect: the stored record's organisation and analysis role are passed", async () => {
    // connect waits 5 s for IAM propagation; run the timer callbacks at once
    jest.spyOn(global, "setTimeout").mockImplementation(((fn: () => void) => {
      fn();
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout);
    await handler(makeConnectEvent("existing-ds", {}));
    expect(mockPolicyManager.assumeScopedRole).toHaveBeenCalledWith(
      "existing-ds",
      PLATFORM,
      "datastore",
      FOREIGN_ROLE,
      ORG_ID,
      { hop: "datastore", org: "org-test", analysisRoleArn: FOREIGN_ANALYSIS },
    );
  });

  it("test: the stored record's organisation and analysis role are passed", async () => {
    await handler(makeTestEvent());
    expect(mockPolicyManager.assumeScopedRole).toHaveBeenCalledWith(
      "existing-ds",
      PLATFORM,
      "datastore",
      FOREIGN_ROLE,
      ORG_ID,
      { hop: "datastore", org: "org-test", analysisRoleArn: FOREIGN_ANALYSIS },
    );
  });

  it("create: refuses an analysis role in another account than the target role", async () => {
    await expect(
      handler(
        makeCreateEvent({
          bucketName: "b",
          crossAccountRoleArn: FOREIGN_ROLE,
          analysisRoleArn: `arn:aws:iam::${PLATFORM}:role/CitadelAnalysis`,
        }),
      ),
    ).rejects.toThrow(
      /analysisRoleArn must be an IAM role in the same account/,
    );
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
    expect(mockPolicyManager.assumeScopedRole).not.toHaveBeenCalled();
  });

  it.each([
    ["not an ARN", "citadel-analysis"],
    ["not a role", `arn:aws:s3:::${FOREIGN}-bucket`],
    ["a number", 42],
  ])("create: refuses an analysis role that is %s", async (_label, value) => {
    await expect(
      handler(
        makeCreateEvent({
          bucketName: "b",
          crossAccountRoleArn: FOREIGN_ROLE,
          analysisRoleArn: value,
        }),
      ),
    ).rejects.toThrow(ValidationError);
    expect(mockPolicyManager.ensureRole).not.toHaveBeenCalled();
  });

  it("create: ignores an analysis role when the store is same-account", async () => {
    await handler(
      makeCreateEvent({
        bucketName: "b",
        analysisRoleArn: "not-validated-without-a-cross-account-role",
      }),
    );
    expect(mockPolicyManager.ensureRole).toHaveBeenCalled();
  });
});
