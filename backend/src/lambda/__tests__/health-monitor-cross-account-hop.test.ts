/**
 * CIT-652 (remainder of CIT-573, G64 residual): the health monitor does not
 * take the customer-role hop. A store whose config.crossAccountRoleArn is in
 * another account is not probed: the monitor assumes no role, calls no trust
 * guard, reads no organisation row, leaves the stored status as it is and logs
 * the reason. A same-account store is probed as before.
 *
 * The real PolicyManager runs over a recording STS stub. The trust guard is a
 * stub that records its calls.
 */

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
    GetCommand: jest
      .fn()
      .mockImplementation((input: unknown) => ({ _type: "Get", input })),
    ScanCommand: jest.fn(),
    UpdateCommand: jest.fn(),
  };
});
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest
    .fn()
    .mockImplementation(() => ({ send: jest.fn() })),
  GetSecretValueCommand: jest.fn(),
}));
jest.mock("@aws-sdk/client-iam", () => {
  const actual = jest.requireActual("@aws-sdk/client-iam");
  return {
    ...actual,
    IAMClient: jest.fn().mockImplementation(() => ({ send: jest.fn() })),
  };
});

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

const mockGuard = jest.fn();
jest.mock("../../utils/cross-account-trust-guard", () => {
  const actual = jest.requireActual("../../utils/cross-account-trust-guard");
  return {
    ...actual,
    assertCrossAccountTrust: (...args: unknown[]) => mockGuard(...args),
  };
});

jest.mock("../adapters/registry", () => ({ getAdapter: jest.fn() }));

process.env.DATASTORES_TABLE = "TestDataStoresTable";
process.env.ORGANIZATIONS_TABLE = "TestOrgsTable";

import { processHealthChecks } from "../health-monitor";
import { __resetExternalIdCacheForTests } from "../../utils/external-id";

const PLATFORM = "123456789012";
const FOREIGN = "999888777666";
const ORG_EXTERNAL_ID = "ORG-MINTED-ID-0000000000000000001";
const FOREIGN_ROLE = `arn:aws:iam::${FOREIGN}:role/CustomerRole`;
const FOREIGN_ANALYSIS = `arn:aws:iam::${FOREIGN}:role/CitadelAnalysis`;

let orgExternalIdRow: { externalId: string } | undefined;

function store(
  id: string,
  config: Record<string, unknown>,
  status = "CONNECTED",
) {
  return {
    dataStoreId: id,
    orgId: "org-test",
    type: "S3",
    status,
    config: JSON.stringify(config),
  };
}

const crossConfig = {
  bucketName: "b",
  crossAccountRoleArn: FOREIGN_ROLE,
  analysisRoleArn: FOREIGN_ANALYSIS,
};

const testConnection = jest.fn();
const adapter = {
  spec: { authentication: { method: "IAM_ROLE" } },
  testConnection,
};
const updateStore = jest.fn();

const assumeCalls = () =>
  mockStsCalls.filter((c) => c.name === "AssumeRoleCommand");

beforeEach(() => {
  jest.clearAllMocks();
  mockStsCalls.length = 0;
  __resetExternalIdCacheForTests();
  delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
  orgExternalIdRow = { externalId: ORG_EXTERNAL_ID };
  mockDynamoSend.mockImplementation(
    (cmd: { _type?: string; input?: { Key?: { orgId?: string } } }) => {
      const key = cmd.input?.Key?.orgId;
      if (cmd._type === "Get" && typeof key === "string") {
        if (key.startsWith("NAME#")) {
          return Promise.resolve({
            Item: {
              orgId: key,
              itemType: "name_reservation",
              name: "org-test",
            },
          });
        }
        if (key.startsWith("EXTERNAL_ID#")) {
          return Promise.resolve({ Item: orgExternalIdRow });
        }
      }
      return Promise.resolve({});
    },
  );
  mockGuard.mockImplementation(async () => {
    mockStsCalls.push({ client: "platform", name: "Guard", input: {} });
  });
  testConnection.mockResolvedValue({ success: true, message: "OK" });
  updateStore.mockResolvedValue(undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const run = (stores: ReturnType<typeof store>[], platformAccountId?: string) =>
  processHealthChecks(
    stores,
    () => adapter,
    updateStore,
    10,
    undefined,
    platformAccountId,
  );

const logged = () =>
  (console.log as jest.Mock).mock.calls
    .map((c) => {
      try {
        return JSON.parse(String(c[0]));
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);

describe("CIT-652 health monitor and a cross-account store", () => {
  it("takes no hop: no STS call at all when the platform account is known, and no trust guard", async () => {
    await run([store("ds-1", crossConfig)], PLATFORM);

    expect(mockStsCalls).toEqual([]);
    expect(mockGuard).not.toHaveBeenCalled();
  });

  it("without a known platform account it looks the account up but still assumes no role and calls no guard", async () => {
    const results = await run([store("ds-1", crossConfig)]);

    expect(mockStsCalls.map((c) => c.name)).toEqual([
      "GetCallerIdentityCommand",
    ]);
    expect(assumeCalls()).toEqual([]);
    expect(mockGuard).not.toHaveBeenCalled();
    expect(results[0].newStatus).toBe("CONNECTED");
  });

  it("reads no organisation row (no external id lookup)", async () => {
    await run([store("ds-1", crossConfig)], PLATFORM);

    expect(mockDynamoSend).not.toHaveBeenCalled();
  });

  it.each([["CONNECTED"], ["ERROR"]])(
    "leaves a %s store as it is: no probe, no status write",
    async (status) => {
      const results = await run([store("ds-1", crossConfig, status)], PLATFORM);

      expect(testConnection).not.toHaveBeenCalled();
      expect(updateStore).not.toHaveBeenCalled();
      expect(results).toEqual([
        expect.objectContaining({
          dataStoreId: "ds-1",
          previousStatus: status,
          newStatus: status,
          notProbedReason: "not probed (cross-account)",
        }),
      ]);
    },
  );

  it("records the reason in the monitor's log line for that store", async () => {
    await run([store("ds-1", crossConfig)], PLATFORM);

    expect(logged()).toContainEqual(
      expect.objectContaining({
        component: "HealthMonitor",
        dataStoreId: "ds-1",
        newStatus: "CONNECTED",
        notProbedReason: "not probed (cross-account)",
      }),
    );
  });

  it("does not put the customer role ARN or account in the log", async () => {
    await run([store("ds-1", crossConfig)], PLATFORM);

    const text = (console.log as jest.Mock).mock.calls
      .map((c) => String(c[0]))
      .join("\n");
    expect(text).not.toContain(FOREIGN);
  });

  it("a malformed role ARN is not probed either (it is not a same-account role)", async () => {
    const results = await run(
      [store("ds-1", { bucketName: "b", crossAccountRoleArn: "not-an-arn" })],
      PLATFORM,
    );

    expect(mockStsCalls).toEqual([]);
    expect(testConnection).not.toHaveBeenCalled();
    expect(results[0].newStatus).toBe("CONNECTED");
  });

  it("the other stores of the run are still probed", async () => {
    const results = await run(
      [
        store("ds-cross", crossConfig, "ERROR"),
        store("ds-same", { bucketName: "b2" }, "ERROR"),
      ],
      PLATFORM,
    );

    expect(results.map((r) => [r.dataStoreId, r.newStatus])).toEqual([
      ["ds-cross", "ERROR"],
      ["ds-same", "CONNECTED"],
    ]);
    expect(updateStore).toHaveBeenCalledTimes(1);
    expect(updateStore).toHaveBeenCalledWith("ds-same", "CONNECTED", null);
  });
});

describe("CIT-652 health monitor and a same-account store", () => {
  it("makes the call it made before: one direct assume, no external id, no guard", async () => {
    await run([store("ds-1", { bucketName: "b" })], PLATFORM);

    expect(assumeCalls().map((c) => [c.client, c.input])).toEqual([
      [
        "platform",
        {
          RoleArn: `arn:aws:iam::${PLATFORM}:role/citadel-ds-ds-1`,
          RoleSessionName: "citadel-datastore-ds-1",
        },
      ],
    ]);
    expect(mockGuard).not.toHaveBeenCalled();
    expect(testConnection).toHaveBeenCalledTimes(1);
  });

  it("a same-account crossAccountRoleArn is probed with the same single direct assume", async () => {
    await run(
      [
        store("ds-1", {
          bucketName: "b",
          crossAccountRoleArn: `arn:aws:iam::${PLATFORM}:role/SameAccountRole`,
        }),
      ],
      PLATFORM,
    );

    expect(assumeCalls().map((c) => c.input.RoleArn)).toEqual([
      `arn:aws:iam::${PLATFORM}:role/citadel-ds-ds-1`,
    ]);
    expect(mockGuard).not.toHaveBeenCalled();
    expect(testConnection).toHaveBeenCalledTimes(1);
  });

  it("a healthy probe still writes CONNECTED", async () => {
    const results = await run(
      [store("ds-1", { bucketName: "b" }, "ERROR")],
      PLATFORM,
    );

    expect(updateStore).toHaveBeenCalledWith("ds-1", "CONNECTED", null);
    expect(results[0].newStatus).toBe("CONNECTED");
    expect(results[0]).not.toHaveProperty("notProbedReason");
  });
});
