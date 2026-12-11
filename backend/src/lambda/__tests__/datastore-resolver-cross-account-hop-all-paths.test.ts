/**
 * CIT-652 (remainder of CIT-573, G64 residual): deleteDataStore and
 * disconnectDataStore take the same customer-role hop as connectDataStore for a
 * cross-account data store. When the trust guard refuses the hop,
 * disconnectDataStore is refused; deleteDataStore writes one governance-ledger
 * row (fail closed), skips only the customer-side disconnect and finishes the
 * platform-side clean-up. updateDataStore cannot change or remove
 * config.crossAccountRoleArn.
 *
 * These tests run the real PolicyManager over a recording STS stub, so they
 * assert the STS call order and parameters, not only the arguments the
 * resolver hands to PolicyManager. The trust guard is a stub that either
 * passes or refuses the way `assertCrossAccountTrust` does under strict.
 */

jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

// The governance ledger: a real LedgerWriteError, a recorded write.
const mockWriteAuditRow = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
}));

const mockDynamoSend = jest.fn();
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
  CreateSecretCommand: jest.fn(),
  GetSecretValueCommand: jest.fn(),
  DeleteSecretCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ _type: "DeleteSecret", input })),
}));

// IAM: DeleteRole must not reach the network.
const mockIamSend = jest.fn().mockResolvedValue({});
jest.mock("@aws-sdk/client-iam", () => {
  const actual = jest.requireActual("@aws-sdk/client-iam");
  return {
    ...actual,
    IAMClient: jest.fn().mockImplementation(() => ({ send: mockIamSend })),
  };
});

// STS: record every call with the client it was made on, in order.
interface StsCall {
  client: "platform" | "customer";
  name: string;
  input: Record<string, unknown>;
}
const mockStsCalls: StsCall[] = [];
jest.mock("@aws-sdk/client-sts", () => {
  class AssumeRoleCommand {
    readonly input: Record<string, unknown>;
    constructor(input: Record<string, unknown>) {
      this.input = input;
    }
  }
  class GetCallerIdentityCommand {
    readonly input: Record<string, unknown>;
    constructor(input: Record<string, unknown> = {}) {
      this.input = input;
    }
  }
  class STSClient {
    readonly opts: { credentials?: unknown } | undefined;
    readonly config = { region: async () => "us-east-1" };
    constructor(opts?: { credentials?: unknown }) {
      this.opts = opts;
    }
    async send(cmd: { input: Record<string, unknown> }) {
      const name = cmd.constructor.name;
      mockStsCalls.push({
        client: this.opts?.credentials ? "customer" : "platform",
        name,
        input: cmd.input,
      });
      if (name === "GetCallerIdentityCommand")
        return { Account: "123456789012" };
      return {
        Credentials: {
          AccessKeyId: `AK-${String(cmd.input.RoleSessionName)}`,
          SecretAccessKey: "secret",
          SessionToken: "token",
          Expiration: new Date("2030-01-01T00:00:00Z"),
        },
      };
    }
  }
  return { STSClient, AssumeRoleCommand, GetCallerIdentityCommand };
});

// The trust guard: PolicyManager loads it on first cross-account use.
const mockGuard = jest.fn();
// The organisation's enforcement mode (CIT-731): strict or not.
const mockStrict = jest.fn();
jest.mock("../../utils/cross-account-trust-guard", () => {
  const actual = jest.requireActual("../../utils/cross-account-trust-guard");
  return {
    ...actual,
    assertCrossAccountTrust: (...args: unknown[]) => mockGuard(...args),
    isStrictForOrg: (...args: unknown[]) => mockStrict(...args),
  };
});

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
  disconnect: jest.fn().mockResolvedValue(undefined),
  deprovision: jest.fn().mockResolvedValue(undefined),
};
jest.mock("../adapters/registry", () => ({
  getAdapter: jest.fn().mockReturnValue(mockAdapter),
}));

process.env.DATASTORES_TABLE = "TestDataStoresTable";
process.env.ORGANIZATIONS_TABLE = "TestOrgsTable";

import { handler } from "../datastore-resolver";
import { CrossAccountTrustError } from "../../utils/cross-account-trust-guard";
import { LedgerWriteError } from "../../utils/governance-ledger-writer";
import { __resetExternalIdCacheForTests } from "../../utils/external-id";

type HandlerEvent = Parameters<typeof handler>[0];

const PLATFORM = "123456789012";
const FOREIGN = "999888777666";
const ORG_EXTERNAL_ID = "ORG-MINTED-ID-0000000000000000001";
const FOREIGN_ROLE = `arn:aws:iam::${FOREIGN}:role/CustomerRole`;
const FOREIGN_ANALYSIS = `arn:aws:iam::${FOREIGN}:role/CitadelAnalysis`;
const DS_ROLE = `arn:aws:iam::${PLATFORM}:role/citadel-ds-ds-1`;

function event(
  fieldName: string,
  args: Record<string, unknown> = { dataStoreId: "ds-1" },
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: { username: "test-user", "custom:organization": "org-test" },
  } as unknown as HandlerEvent;
}

function installDynamo(
  config: Record<string, unknown>,
  externalIdRow: { externalId: string } | null = {
    externalId: ORG_EXTERNAL_ID,
  },
  extraRow: Record<string, unknown> = {},
) {
  mockDynamoSend.mockImplementation(
    (cmd: { _type?: string; input?: { Key?: { orgId?: string } } }) => {
      if (cmd._type === "Get") {
        const key = cmd.input?.Key?.orgId;
        if (typeof key === "string" && key.startsWith("NAME#")) {
          return Promise.resolve({
            Item: {
              orgId: key,
              itemType: "name_reservation",
              name: "org-test",
            },
          });
        }
        if (typeof key === "string" && key.startsWith("EXTERNAL_ID#")) {
          return Promise.resolve({ Item: externalIdRow ?? undefined });
        }
        return Promise.resolve({
          Item: {
            dataStoreId: "ds-1",
            type: "S3",
            status: "CONNECTED",
            provisionMode: "CONNECT_EXISTING",
            orgId: "org-test",
            config: JSON.stringify(config),
            version: 1,
            ...extraRow,
          },
        });
      }
      if (cmd._type === "Update") {
        return Promise.resolve({
          Attributes: {
            dataStoreId: "ds-1",
            status: "DISCONNECTED",
            version: 2,
          },
        });
      }
      return Promise.resolve({});
    },
  );
}

const assumeCalls = () =>
  mockStsCalls.filter((c) => c.name === "AssumeRoleCommand");
const dynamoTypes = () =>
  mockDynamoSend.mock.calls.map((c) => (c[0] as { _type?: string })._type);

const CROSS_CONFIG = {
  bucketName: "b",
  crossAccountRoleArn: FOREIGN_ROLE,
  analysisRoleArn: FOREIGN_ANALYSIS,
};

describe.each([["deleteDataStore"], ["disconnectDataStore"]])(
  "CIT-652 %s takes the customer-role hop",
  (fieldName) => {
    beforeEach(() => {
      jest.clearAllMocks();
      mockStsCalls.length = 0;
      __resetExternalIdCacheForTests();
      delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
      mockGuard.mockImplementation(async () => {
        mockStsCalls.push({ client: "platform", name: "Guard", input: {} });
      });
      mockAdapter.disconnect.mockResolvedValue(undefined);
      mockWriteAuditRow.mockResolvedValue("finding-1");
      jest.spyOn(console, "log").mockImplementation(() => undefined);
      jest.spyOn(console, "warn").mockImplementation(() => undefined);
      jest.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it("cross-account: assumes the customer role with the organisation's external id, then the scoped role", async () => {
      installDynamo(CROSS_CONFIG);
      await handler(event(fieldName));

      expect(assumeCalls().map((c) => [c.client, c.input])).toEqual([
        [
          "platform",
          {
            RoleArn: FOREIGN_ROLE,
            RoleSessionName: "citadel-cross-ds-1",
            ExternalId: ORG_EXTERNAL_ID,
          },
        ],
        [
          "customer",
          {
            RoleArn: DS_ROLE,
            RoleSessionName: "citadel-datastore-ds-1",
            ExternalId: ORG_EXTERNAL_ID,
          },
        ],
      ]);
    });

    it("cross-account: the trust guard runs first, with the hop, the store's organisation and the analysis role", async () => {
      installDynamo(CROSS_CONFIG);
      await handler(event(fieldName));

      expect(mockGuard).toHaveBeenCalledWith(
        {
          hop: "datastore",
          org: "org-test",
          analysisRoleArn: FOREIGN_ANALYSIS,
        },
        FOREIGN_ROLE,
        ORG_EXTERNAL_ID,
      );
      expect(
        mockStsCalls
          .map((c) => c.name)
          .filter((n) => n === "Guard" || n === "AssumeRoleCommand"),
      ).toEqual(["Guard", "AssumeRoleCommand", "AssumeRoleCommand"]);
    });

    it("cross-account: the adapter disconnects with the credentials the hop produced", async () => {
      installDynamo(CROSS_CONFIG);
      await handler(event(fieldName));

      expect(mockAdapter.disconnect).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          accessKeyId: "AK-citadel-datastore-ds-1",
        }),
      );
    });

    it("same-account: makes the call it made before (no customer role, no external id, no guard)", async () => {
      installDynamo({ bucketName: "b" });
      await handler(event(fieldName));

      expect(assumeCalls().map((c) => [c.client, c.input])).toEqual([
        [
          "platform",
          { RoleArn: DS_ROLE, RoleSessionName: "citadel-datastore-ds-1" },
        ],
      ]);
      expect(mockGuard).not.toHaveBeenCalled();
    });

    it("same-account with a same-account crossAccountRoleArn: still the single direct assume", async () => {
      installDynamo({
        bucketName: "b",
        crossAccountRoleArn: `arn:aws:iam::${PLATFORM}:role/SameAccountRole`,
      });
      await handler(event(fieldName));

      expect(assumeCalls().map((c) => c.input.RoleArn)).toEqual([DS_ROLE]);
      expect(mockGuard).not.toHaveBeenCalled();
    });

    it("cross-account: an organisation without an external id vends no credentials and does not assume the scoped role directly", async () => {
      installDynamo(CROSS_CONFIG, null);

      await handler(event(fieldName));

      expect(assumeCalls()).toEqual([]);
      expect(mockAdapter.disconnect).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
      );
    });
  },
);

function refuseGuard(findings: string[] = ["no-externalid-condition"]) {
  mockGuard.mockRejectedValue(
    new CrossAccountTrustError(FOREIGN_ROLE, findings),
  );
}

describe("CIT-652 disconnectDataStore under strict", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStsCalls.length = 0;
    __resetExternalIdCacheForTests();
    delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
    mockWriteAuditRow.mockResolvedValue("finding-1");
    mockGuard.mockReset().mockResolvedValue(undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("is refused when the trust guard refuses: nothing is assumed, nothing disconnected, no status change", async () => {
    installDynamo(CROSS_CONFIG);
    refuseGuard();

    await expect(handler(event("disconnectDataStore"))).rejects.toThrow(
      CrossAccountTrustError,
    );
    expect(assumeCalls()).toEqual([]);
    expect(mockAdapter.disconnect).not.toHaveBeenCalled();
    expect(dynamoTypes()).not.toContain("Update");
    expect(dynamoTypes()).not.toContain("Delete");
  });

  it("writes no ledger row (only delete does)", async () => {
    installDynamo(CROSS_CONFIG);
    refuseGuard();

    await expect(handler(event("disconnectDataStore"))).rejects.toThrow();
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });
});

describe("CIT-652 deleteDataStore when the trust guard refuses the customer role", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStsCalls.length = 0;
    __resetExternalIdCacheForTests();
    delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
    mockAdapter.disconnect.mockResolvedValue(undefined);
    mockAdapter.deprovision.mockResolvedValue(undefined);
    mockIamSend.mockReset().mockResolvedValue({});
    mockSecretsSend.mockReset().mockResolvedValue({});
    mockWriteAuditRow.mockResolvedValue("finding-1");
    mockGuard.mockReset().mockResolvedValue(undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("finishes the platform-side clean-up: role, record and (when present) secret are removed", async () => {
    installDynamo({ ...CROSS_CONFIG });
    refuseGuard();

    const result = await handler(event("deleteDataStore"));

    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(dynamoTypes()).toContain("Delete");
    expect(mockIamSend).toHaveBeenCalled();
  });

  it("deletes the secret when the record has one", async () => {
    installDynamo({ ...CROSS_CONFIG }, undefined, {
      secretArn: "arn:aws:secretsmanager:us-east-1:123456789012:secret:s",
    });
    refuseGuard();

    await handler(event("deleteDataStore"));

    expect(mockSecretsSend).toHaveBeenCalledWith(
      expect.objectContaining({ _type: "DeleteSecret" }),
    );
  });

  it("makes no customer-side call: no disconnect, and no assume of the customer role or the scoped role", async () => {
    installDynamo(CROSS_CONFIG);
    refuseGuard();

    await handler(event("deleteDataStore"));

    expect(mockAdapter.disconnect).not.toHaveBeenCalled();
    expect(assumeCalls()).toEqual([]);
  });

  it("writes one ledger row before anything is removed, filed under the store's organisation", async () => {
    installDynamo(CROSS_CONFIG);
    refuseGuard();
    const order: string[] = [];
    mockWriteAuditRow.mockImplementation(async () => {
      order.push("ledger");
      return "finding-1";
    });
    mockIamSend.mockImplementation(async () => {
      order.push("deleteRole");
      return {};
    });

    await handler(event("deleteDataStore"));

    expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
    expect(mockWriteAuditRow).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "datastore-delete-trust-refused",
        decision: "deny",
        orgId: "org-test",
        targetAgent: "ds-1",
        decidedBy: "test-user",
      }),
    );
    expect(order.indexOf("ledger")).toBeLessThan(order.indexOf("deleteRole"));
  });

  it("the ledger row carries no role ARN or account id", async () => {
    installDynamo(CROSS_CONFIG);
    refuseGuard([`no-externalid-condition: ${FOREIGN_ROLE}`]);

    await handler(event("deleteDataStore"));

    const row = JSON.stringify(mockWriteAuditRow.mock.calls[0][0]);
    expect(row).not.toContain(FOREIGN);
    expect(row).not.toContain("CustomerRole");
  });

  it("fails the delete when the ledger row cannot be written: nothing is removed", async () => {
    installDynamo({ ...CROSS_CONFIG }, undefined, {
      secretArn: "arn:aws:secretsmanager:us-east-1:123456789012:secret:s",
    });
    refuseGuard();
    mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

    await expect(handler(event("deleteDataStore"))).rejects.toThrow(
      LedgerWriteError,
    );
    expect(dynamoTypes()).not.toContain("Delete");
    expect(mockSecretsSend).not.toHaveBeenCalled();
    expect(mockIamSend).not.toHaveBeenCalled();
    expect(mockAdapter.deprovision).not.toHaveBeenCalled();
  });

  it("a delete that is not refused writes no ledger row and disconnects through the hop", async () => {
    installDynamo(CROSS_CONFIG);

    await handler(event("deleteDataStore"));

    expect(mockWriteAuditRow).not.toHaveBeenCalled();
    expect(mockAdapter.disconnect).toHaveBeenCalledTimes(1);
  });

  it("a same-account store never reaches the guard or the ledger", async () => {
    installDynamo({ bucketName: "b" });

    await handler(event("deleteDataStore"));

    expect(mockGuard).not.toHaveBeenCalled();
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });
});

describe("CIT-652 updateDataStore pins config.crossAccountRoleArn", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStsCalls.length = 0;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const update = (config: Record<string, unknown>) =>
    handler(
      event("updateDataStore", {
        input: { dataStoreId: "ds-1", version: 1, config },
      }),
    );
  const wrote = () => dynamoTypes().includes("Update");

  it("refuses a different crossAccountRoleArn and says how to change it", async () => {
    installDynamo(CROSS_CONFIG);
    await expect(
      update({
        ...CROSS_CONFIG,
        crossAccountRoleArn: `arn:aws:iam::${FOREIGN}:role/OtherRole`,
      }),
    ).rejects.toThrow(/crossAccountRoleArn.*delete.*create/is);
    expect(wrote()).toBe(false);
  });

  it("refuses removing crossAccountRoleArn from the config", async () => {
    installDynamo(CROSS_CONFIG);
    await expect(update({ bucketName: "b" })).rejects.toThrow(
      /crossAccountRoleArn/,
    );
    expect(wrote()).toBe(false);
  });

  it("refuses setting it to an empty value", async () => {
    installDynamo(CROSS_CONFIG);
    await expect(
      update({ ...CROSS_CONFIG, crossAccountRoleArn: "" }),
    ).rejects.toThrow(/crossAccountRoleArn/);
  });

  it("refuses adding one to a store that was created without it", async () => {
    installDynamo({ bucketName: "b" });
    await expect(update({ ...CROSS_CONFIG })).rejects.toThrow(
      /crossAccountRoleArn/,
    );
    expect(wrote()).toBe(false);
  });

  it("accepts the same value and writes the update", async () => {
    installDynamo(CROSS_CONFIG);
    await update({ ...CROSS_CONFIG, bucketName: "b2" });
    expect(wrote()).toBe(true);
  });

  it("accepts an update of a store that never had one", async () => {
    installDynamo({ bucketName: "b" });
    await update({ bucketName: "b2" });
    expect(wrote()).toBe(true);
  });
});

const THIRD = "111122223333";
const THIRD_ANALYSIS = `arn:aws:iam::${THIRD}:role/CitadelAnalysis`;

describe("CIT-731 updateDataStore validates config.analysisRoleArn", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStsCalls.length = 0;
    __resetExternalIdCacheForTests();
    delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const update = (config: Record<string, unknown>) =>
    handler(
      event("updateDataStore", {
        input: { dataStoreId: "ds-1", version: 1, config },
      }),
    );
  const wrote = () => dynamoTypes().includes("Update");
  const storedConfig = () => {
    const call = mockDynamoSend.mock.calls
      .map(
        (c) =>
          c[0] as {
            _type?: string;
            input?: { ExpressionAttributeValues?: Record<string, string> };
          },
      )
      .find((c) => c._type === "Update");
    return JSON.parse(
      call?.input?.ExpressionAttributeValues?.[":config"] ?? "",
    );
  };

  it.each([
    ["an analysis role in a third account", THIRD_ANALYSIS],
    ["a malformed ARN", "not-an-arn"],
    ["an IAM user ARN", `arn:aws:iam::${FOREIGN}:user/someone`],
    ["a role of the platform account", DS_ROLE],
    ["a number", 12345],
    ["an object", { arn: FOREIGN_ANALYSIS }],
    ["an ARN with a leading space", ` ${FOREIGN_ANALYSIS}`],
  ])("refuses %s and writes nothing", async (_label, value) => {
    installDynamo(CROSS_CONFIG);
    await expect(
      update({ ...CROSS_CONFIG, analysisRoleArn: value }),
    ).rejects.toThrow(/analysisRoleArn|Invalid resource reference/);
    expect(wrote()).toBe(false);
  });

  it("refuses adding an analysis role to a store with no cross-account role", async () => {
    installDynamo({ bucketName: "b" });
    await expect(
      update({ bucketName: "b", analysisRoleArn: FOREIGN_ANALYSIS }),
    ).rejects.toThrow(/analysisRoleArn/);
    expect(wrote()).toBe(false);
  });

  it("refuses an analysis role on a store whose role is in the platform account", async () => {
    const same = `arn:aws:iam::${PLATFORM}:role/SameAccountRole`;
    installDynamo({ bucketName: "b", crossAccountRoleArn: same });
    await expect(
      update({
        bucketName: "b",
        crossAccountRoleArn: same,
        analysisRoleArn: FOREIGN_ANALYSIS,
      }),
    ).rejects.toThrow(/analysisRoleArn/);
    expect(wrote()).toBe(false);
  });

  it("refuses a new analysis role when the organisation has no external id", async () => {
    installDynamo(CROSS_CONFIG, null);
    await expect(
      update({
        ...CROSS_CONFIG,
        analysisRoleArn: `arn:aws:iam::${FOREIGN}:role/Other`,
      }),
    ).rejects.toThrow();
    expect(wrote()).toBe(false);
  });

  it("accepts an analysis role in the customer role's account and stores it", async () => {
    installDynamo(CROSS_CONFIG);
    const other = `arn:aws:iam::${FOREIGN}:role/OtherAnalysis`;
    await update({ ...CROSS_CONFIG, analysisRoleArn: other });
    expect(storedConfig().analysisRoleArn).toBe(other);
  });

  it("accepts removing the analysis role", async () => {
    installDynamo(CROSS_CONFIG);
    const { analysisRoleArn: _drop, ...without } = CROSS_CONFIG;
    await update(without);
    expect(wrote()).toBe(true);
    expect(storedConfig().analysisRoleArn).toBeUndefined();
  });

  it("accepts an empty analysis role", async () => {
    installDynamo(CROSS_CONFIG);
    await update({ ...CROSS_CONFIG, analysisRoleArn: "" });
    expect(wrote()).toBe(true);
  });

  it("a store with no analysis role updates as before", async () => {
    installDynamo({ bucketName: "b" });
    await update({ bucketName: "b2" });
    expect(wrote()).toBe(true);
  });

  it("a legacy same-account row may send back the value it already holds", async () => {
    const legacy = { bucketName: "b", analysisRoleArn: "legacy-value" };
    installDynamo(legacy);
    await update({ ...legacy, bucketName: "b2" });
    expect(wrote()).toBe(true);
  });
});

describe("CIT-731 a stored cross-account configuration that fails validation, under strict", () => {
  const INVALID_CONFIGS: Array<[string, Record<string, unknown>]> = [
    [
      "an analysis role in a third account",
      { ...CROSS_CONFIG, analysisRoleArn: THIRD_ANALYSIS },
    ],
    ["a malformed analysis role", { ...CROSS_CONFIG, analysisRoleArn: "x" }],
    [
      "a non-string analysis role",
      { ...CROSS_CONFIG, analysisRoleArn: { a: 1 } },
    ],
    [
      "a malformed customer role",
      { bucketName: "b", crossAccountRoleArn: "not-an-arn" },
    ],
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    mockStsCalls.length = 0;
    __resetExternalIdCacheForTests();
    delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
    mockAdapter.disconnect.mockResolvedValue(undefined);
    mockAdapter.deprovision.mockResolvedValue(undefined);
    mockIamSend.mockReset().mockResolvedValue({});
    mockSecretsSend.mockReset().mockResolvedValue({});
    mockWriteAuditRow.mockReset().mockResolvedValue("finding-1");
    mockGuard.mockReset().mockResolvedValue(undefined);
    mockStrict.mockReset().mockResolvedValue(true);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe.each(INVALID_CONFIGS)("%s", (_label, config) => {
    it("delete writes one ledger row before any clean-up, then finishes the platform-side clean-up", async () => {
      installDynamo(config, undefined, {
        secretArn: "arn:aws:secretsmanager:us-east-1:123456789012:secret:s",
      });
      const order: string[] = [];
      mockWriteAuditRow.mockImplementation(async () => {
        order.push("ledger");
        return "finding-1";
      });
      mockSecretsSend.mockImplementation(async () => {
        order.push("secret");
        return {};
      });
      mockIamSend.mockImplementation(async () => {
        order.push("deleteRole");
        return {};
      });

      const result = await handler(event("deleteDataStore"));

      expect(result).toEqual(expect.objectContaining({ success: true }));
      expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
      expect(mockWriteAuditRow).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: "datastore-delete-trust-refused",
          decision: "deny",
          orgId: "org-test",
          targetAgent: "ds-1",
        }),
      );
      expect(order[0]).toBe("ledger");
      expect(order.filter((o) => o === "ledger")).toHaveLength(1);
      expect(order).toContain("secret");
      expect(order).toContain("deleteRole");
      expect(dynamoTypes()).toContain("Delete");
      expect(mockAdapter.disconnect).not.toHaveBeenCalled();
      expect(assumeCalls()).toEqual([]);
    });

    it("delete fails and removes nothing when the ledger row cannot be written", async () => {
      installDynamo(config, undefined, {
        secretArn: "arn:aws:secretsmanager:us-east-1:123456789012:secret:s",
      });
      mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));

      await expect(handler(event("deleteDataStore"))).rejects.toThrow(
        LedgerWriteError,
      );
      expect(dynamoTypes()).not.toContain("Delete");
      expect(mockSecretsSend).not.toHaveBeenCalled();
      expect(mockIamSend).not.toHaveBeenCalled();
      expect(mockAdapter.deprovision).not.toHaveBeenCalled();
      expect(mockAdapter.disconnect).not.toHaveBeenCalled();
    });

    it("the ledger row carries no role ARN or account id", async () => {
      installDynamo(config);
      await handler(event("deleteDataStore"));
      const row = JSON.stringify(mockWriteAuditRow.mock.calls[0][0]);
      expect(row).not.toContain(FOREIGN);
      expect(row).not.toContain(THIRD);
    });

    it("disconnect is refused: nothing assumed, nothing disconnected, no status change", async () => {
      installDynamo(config);

      await expect(handler(event("disconnectDataStore"))).rejects.toThrow(
        /analysisRoleArn|Invalid resource reference/,
      );
      expect(assumeCalls()).toEqual([]);
      expect(mockAdapter.disconnect).not.toHaveBeenCalled();
      expect(dynamoTypes()).not.toContain("Update");
    });
  });

  describe("under any other mode the failure stays a warning", () => {
    const bad = { ...CROSS_CONFIG, analysisRoleArn: THIRD_ANALYSIS };

    it("delete writes no ledger row and disconnects without credentials", async () => {
      mockStrict.mockResolvedValue(false);
      installDynamo(bad);

      await handler(event("deleteDataStore"));

      expect(mockWriteAuditRow).not.toHaveBeenCalled();
      expect(mockAdapter.disconnect).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
      );
      expect(dynamoTypes()).toContain("Delete");
    });

    it("disconnect succeeds", async () => {
      mockStrict.mockResolvedValue(false);
      installDynamo(bad);

      await handler(event("disconnectDataStore"));

      expect(dynamoTypes()).toContain("Update");
    });
  });

  describe("what is not a configuration failure is unchanged", () => {
    it("an organisation without an external id stays a warning under strict", async () => {
      installDynamo(CROSS_CONFIG, null);

      await handler(event("deleteDataStore"));

      expect(mockWriteAuditRow).not.toHaveBeenCalled();
      expect(mockAdapter.disconnect).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
      );
    });

    it("a valid cross-account store takes the hop and writes no ledger row", async () => {
      installDynamo(CROSS_CONFIG);

      await handler(event("deleteDataStore"));
      await handler(event("disconnectDataStore"));

      expect(mockWriteAuditRow).not.toHaveBeenCalled();
      expect(mockAdapter.disconnect).toHaveBeenCalledTimes(2);
    });

    it("a same-account store never consults the mode", async () => {
      installDynamo({ bucketName: "b", analysisRoleArn: "legacy-value" });

      await handler(event("deleteDataStore"));
      await handler(event("disconnectDataStore"));

      expect(mockStrict).not.toHaveBeenCalled();
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });
  });
});
