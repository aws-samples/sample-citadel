/**
 * Cross-org item-level authz tests for datastore-resolver.ts (finding
 * ca76d041, datastore half; CRE item 2).
 *
 * Before this fix: getDataStore, updateDataStore, deleteDataStore,
 * connectDataStore, disconnectDataStore, and testDataStoreConnection all
 * acted on a client-supplied dataStoreId with NO reconciliation against the
 * caller's org — a cross-tenant IDOR. deleteDataStore is the worst case:
 * it deprovisions infrastructure, force-deletes the Secrets Manager secret,
 * and deletes the citadel-ds IAM role for the TARGET row's org, regardless
 * of who the caller is. createDataStore additionally trusted a
 * client-supplied input.orgId with no server-side derivation.
 *
 * Fix: fetch-then-verify via the shared `assertRowOrg` helper
 * (backend/src/utils/auth-event.ts) — load the row, reconcile its orgId
 * against the caller's server-derived org (extractOrgFromEvent), and refuse
 * BEFORE any mutation, secret deletion, IAM change, or adapter/provider
 * call. Admins bypass for EXISTING-ROW ops (getDataStore/updateDataStore/
 * deleteDataStore/connectDataStore/disconnectDataStore/
 * testDataStoreConnection), mirroring the read-path admin bypass already
 * used by listDataStores/getDataStoreStats/listAvailableDataSources.
 *
 * createDataStore is the ONE exception (decision b5d463f2, owner-ratified):
 * it does NOT honour the admin bypass. Previously a non-admin's mismatched
 * input.orgId was rejected but an admin's was not, so an admin could write
 * an arbitrary orgId into the record AND the Secrets Manager path
 * (/citadel/datastores/{orgId}/...). The mismatch is now rejected for
 * EVERYONE, admins included, before any DynamoDB write, Secrets Manager
 * call, or IAM change. If platform operators genuinely need to provision on
 * a tenant's behalf, that requires an EXPLICIT separate operator path —
 * intentionally not built here; this fix only removes the implicit bypass.
 */

// ---- Mock setup ----
const mockDynamoSend = jest.fn();
// The role gate has its own suite (datastore-resolver-role-gate.test.ts);
// these tests exercise the handler's own behaviour with the gate allowing.
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: jest.fn().mockResolvedValue(undefined),
}));

// assertRowOrg stages the platform-admin write confinement by the role-gate
// mode (CIT-657 PR 4); the mode is stubbed so each test names it.
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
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
  spec: { authentication: { method: "IAM_ROLE" } },
  requiredPolicies: jest.fn().mockReturnValue({ provision: [], connect: [] }),
  provision: jest
    .fn()
    .mockResolvedValue({ resourceArn: "arn:aws:s3:::victim-bucket" }),
  connect: jest.fn().mockResolvedValue(undefined),
  disconnect: jest.fn().mockResolvedValue(undefined),
  deprovision: jest.fn().mockResolvedValue(undefined),
  testConnection: jest.fn().mockResolvedValue({ success: true, message: "OK" }),
  getMetrics: jest.fn().mockResolvedValue({ size: "0 MB", records: 0 }),
};
jest.mock("../adapters/registry", () => ({
  getAdapter: jest.fn().mockReturnValue(mockAdapter),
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

import { handler } from "../datastore-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

/** The victim row: belongs to org-victim, has a secretArn and is CREATE_NEW
 * (so deleteDataStore's worst-case path — deprovision + secret delete + IAM
 * role delete — would fire if the guard did not block it). */
const VICTIM_ROW = {
  dataStoreId: "ds-victim",
  name: "Victim Store",
  type: "S3",
  category: "S3_STORAGE",
  status: "CONNECTED",
  provisionMode: "CREATE_NEW",
  orgId: "org-victim",
  config: JSON.stringify({ bucketName: "victim-bucket" }),
  secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:victim",
  version: 1,
};

/**
 * Builds an event whose caller org resolves via the real
 * extractOrgFromEvent/isAdminFromEvent (auth-event.ts is NOT mocked in this
 * file — assertRowOrg's internal calls to those functions must observe the
 * same identity the test sets, which only works end-to-end through the real
 * claim-reading path, not through a jest.mock spy on the sibling exports).
 */
function makeEvent(
  fieldName: string,
  args: Record<string, unknown>,
  identity: Record<string, unknown> = {
    sub: "attacker-1",
    "custom:organization": "org-attacker",
  },
): HandlerEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity,
  } as unknown as HandlerEvent;
}

const ATTACKER_IDENTITY = {
  sub: "attacker-1",
  "custom:organization": "org-attacker",
};
const SAME_ORG_IDENTITY = {
  sub: "victim-user",
  "custom:organization": "org-victim",
};
const ADMIN_IDENTITY = {
  sub: "admin-1",
  "custom:role": "admin",
  "cognito:groups": ["admin"],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockRoleGateMode.mockResolvedValue("shadow");
  // GetCommand always returns the victim row; everything else is a no-op
  // success unless a test overrides it — if the guard fails to block, every
  // one of these would otherwise "succeed".
  mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
    if (cmd._type === "Get")
      return Promise.resolve({ Item: { ...VICTIM_ROW } });
    if (cmd._type === "Update")
      return Promise.resolve({ Attributes: { ...VICTIM_ROW } });
    return Promise.resolve({});
  });
  mockSecretsSend.mockResolvedValue({});
});

describe("cross-org caller is refused before any mutation/side-effect", () => {
  test("getDataStore: cross-org caller is denied", async () => {
    await expect(
      handler(
        makeEvent(
          "getDataStore",
          { dataStoreId: "ds-victim" },
          ATTACKER_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/access denied/i);
  });

  test("updateDataStore: cross-org caller is denied and zero DynamoDB writes occur", async () => {
    await expect(
      handler(
        makeEvent(
          "updateDataStore",
          { input: { dataStoreId: "ds-victim", version: 1, name: "pwned" } },
          ATTACKER_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/access denied/i);

    const updateCalls = mockDynamoSend.mock.calls.filter(
      ([cmd]: [{ _type?: string }]) => cmd._type === "Update",
    );
    expect(updateCalls).toHaveLength(0);
  });

  test("deleteDataStore: cross-org caller is denied; zero deprovision/secret-delete/IAM-delete/DynamoDB-delete calls", async () => {
    await expect(
      handler(
        makeEvent(
          "deleteDataStore",
          { dataStoreId: "ds-victim" },
          ATTACKER_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/access denied/i);

    expect(mockAdapter.disconnect).not.toHaveBeenCalled();
    expect(mockAdapter.deprovision).not.toHaveBeenCalled();
    expect(mockSecretsSend).not.toHaveBeenCalled();
    expect(mockPolicyManager.deleteRole).not.toHaveBeenCalled();
    const deleteCalls = mockDynamoSend.mock.calls.filter(
      ([cmd]: [{ _type?: string }]) => cmd._type === "Delete",
    );
    expect(deleteCalls).toHaveLength(0);
  });

  test("connectDataStore: cross-org caller is denied; zero adapter.connect / DynamoDB update calls", async () => {
    await expect(
      handler(
        makeEvent(
          "connectDataStore",
          { dataStoreId: "ds-victim" },
          ATTACKER_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/access denied/i);

    expect(mockAdapter.connect).not.toHaveBeenCalled();
    const updateCalls = mockDynamoSend.mock.calls.filter(
      ([cmd]: [{ _type?: string }]) => cmd._type === "Update",
    );
    expect(updateCalls).toHaveLength(0);
  });

  test("disconnectDataStore: cross-org caller is denied; zero adapter.disconnect / DynamoDB update calls", async () => {
    await expect(
      handler(
        makeEvent(
          "disconnectDataStore",
          { dataStoreId: "ds-victim" },
          ATTACKER_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/access denied/i);

    expect(mockAdapter.disconnect).not.toHaveBeenCalled();
    const updateCalls = mockDynamoSend.mock.calls.filter(
      ([cmd]: [{ _type?: string }]) => cmd._type === "Update",
    );
    expect(updateCalls).toHaveLength(0);
  });

  test("testDataStoreConnection: cross-org caller is denied; zero secret reads / adapter.testConnection calls", async () => {
    await expect(
      handler(
        makeEvent(
          "testDataStoreConnection",
          { dataStoreId: "ds-victim" },
          ATTACKER_IDENTITY,
        ),
      ),
    ).rejects.toThrow(/access denied/i);

    expect(mockAdapter.testConnection).not.toHaveBeenCalled();
    expect(mockSecretsSend).not.toHaveBeenCalled();
  });
});

describe("legitimate same-org callers still succeed", () => {
  test("getDataStore: same-org caller succeeds", async () => {
    const result = (await handler(
      makeEvent(
        "getDataStore",
        { dataStoreId: "ds-victim" },
        SAME_ORG_IDENTITY,
      ),
    )) as { dataStoreId: string };

    expect(result.dataStoreId).toBe("ds-victim");
  });

  test("deleteDataStore: same-org caller succeeds and performs cleanup", async () => {
    const result = (await handler(
      makeEvent(
        "deleteDataStore",
        { dataStoreId: "ds-victim" },
        SAME_ORG_IDENTITY,
      ),
    )) as { success: boolean };

    expect(result.success).toBe(true);
    expect(mockAdapter.deprovision).toHaveBeenCalledTimes(1);
    expect(mockSecretsSend).toHaveBeenCalled();
    // The store's own role, and the read-only twin of an S3 store (CIT-787).
    expect(mockPolicyManager.deleteRole.mock.calls).toEqual([
      ["ds-victim", "datastore"],
      ["ro-ds-victim", "datastore"],
    ]);
  });

  test("admin caller may READ cross-org for existing-row ops (bypass preserved, audited)", async () => {
    const result = (await handler(
      makeEvent("getDataStore", { dataStoreId: "ds-victim" }, ADMIN_IDENTITY),
    )) as { dataStoreId: string };

    expect(result.dataStoreId).toBe("ds-victim");
  });
});

describe("createDataStore — server-derived org supersedes client-supplied orgId (Wave-3B design item 4)", () => {
  // SUPERSEDED: decision b5d463f2's equality-rejection branch has been
  // removed. createDataStore now derives callerOrgId server-side and uses
  // it for every write (record orgId, OrgIndex idempotency query, Secrets
  // Manager path), ignoring input.orgId outright rather than comparing
  // against it. See datastore-resolver-create-server-derived-org.test.ts
  // for the dedicated suite. These three cases are kept here (renamed) so
  // this file's full createDataStore coverage stays in one place and the
  // superseded behavior is visible in history rather than silently
  // deleted.
  beforeEach(() => {
    mockDynamoSend.mockImplementation(
      (cmd: { _type?: string; input?: { Item?: Record<string, unknown> } }) => {
        if (cmd._type === "Query") return Promise.resolve({ Items: [] });
        if (cmd._type === "Put") return Promise.resolve({});
        if (cmd._type === "Update") {
          return Promise.resolve({
            Attributes: { orgId: "org-real", status: "CONNECTED" },
          });
        }
        return Promise.resolve({});
      },
    );
  });

  test("a mismatched input.orgId no longer causes rejection — the record is written under the server-derived caller org, not input.orgId", async () => {
    const result = (await handler(
      makeEvent(
        "createDataStore",
        {
          input: {
            name: "sneaky",
            type: "S3",
            category: "S3_STORAGE",
            provisionMode: "CONNECT_EXISTING",
            orgId: "org-foreign",
            config: JSON.stringify({ bucketName: "b" }),
            clientRequestToken: "tok-reject-1",
          },
        },
        { sub: "user-real", "custom:organization": "org-real" },
      ),
    )) as { orgId: string };

    expect(result.orgId).toBe("org-real");
  });

  test("accepts when input.orgId matches the server-derived caller org (unaffected control case)", async () => {
    mockDynamoSend.mockImplementation((cmd: { _type?: string }) => {
      if (cmd._type === "Query") return Promise.resolve({ Items: [] });
      if (cmd._type === "Put") return Promise.resolve({});
      if (cmd._type === "Update") {
        return Promise.resolve({
          Attributes: {
            dataStoreId: "test-uuid",
            status: "CONNECTED",
            version: 1,
          },
        });
      }
      return Promise.resolve({});
    });

    const result = (await handler(
      makeEvent(
        "createDataStore",
        {
          input: {
            name: "legit",
            type: "S3",
            category: "S3_STORAGE",
            provisionMode: "CONNECT_EXISTING",
            orgId: "org-real",
            config: JSON.stringify({ bucketName: "b" }),
            clientRequestToken: "tok-accept-1",
          },
        },
        { sub: "user-real", "custom:organization": "org-real" },
      ),
    )) as { dataStoreId: string };

    expect(result.dataStoreId).toBe("test-uuid");
  });

  test("admin caller with no organization claim still hits the provisioning-gap branch — the only remaining fail-closed case, not a mismatch check", async () => {
    await expect(
      handler(
        makeEvent(
          "createDataStore",
          {
            input: {
              name: "admin-attempted-foreign-write",
              type: "S3",
              category: "S3_STORAGE",
              provisionMode: "CONNECT_EXISTING",
              orgId: "org-any",
              config: JSON.stringify({ bucketName: "b" }),
              clientRequestToken: "tok-admin-1",
            },
          },
          ADMIN_IDENTITY,
        ),
      ),
      // ADMIN_IDENTITY carries no custom:organization claim, so
      // extractOrgFromEvent resolves null for this caller and the ONLY
      // remaining fail-closed branch (no org claim at all) fires — this is
      // the provisioning-gap case, not a security bypass being exercised.
    ).rejects.toThrow(/organization is provisioned/i);
  });
});

describe("platform-admin write confinement (CIT-657 PR 4)", () => {
  const ADMIN_OTHER_ORG = {
    sub: "admin-2",
    "cognito:groups": ["admin"],
    "custom:organization": "org-attacker",
  };
  const ADMIN_OWN_ORG = {
    sub: "admin-3",
    "cognito:groups": ["admin"],
    "custom:organization": "org-victim",
  };

  /** Every side effect a write handler could reach after the gate. */
  function sideEffects(): number {
    const mutating = mockDynamoSend.mock.calls.filter(
      ([cmd]: [{ _type?: string }]) =>
        cmd._type === "Update" || cmd._type === "Delete" || cmd._type === "Put",
    ).length;
    return (
      mutating +
      mockAdapter.connect.mock.calls.length +
      mockAdapter.disconnect.mock.calls.length +
      mockAdapter.deprovision.mock.calls.length +
      mockAdapter.testConnection.mock.calls.length +
      mockSecretsSend.mock.calls.length +
      mockPolicyManager.deleteRole.mock.calls.length +
      mockPolicyManager.assumeScopedRole.mock.calls.length
    );
  }

  const writes: [string, Record<string, unknown>][] = [
    [
      "updateDataStore",
      { input: { dataStoreId: "ds-victim", version: 1, name: "renamed" } },
    ],
    ["deleteDataStore", { dataStoreId: "ds-victim" }],
    ["connectDataStore", { dataStoreId: "ds-victim" }],
    ["disconnectDataStore", { dataStoreId: "ds-victim" }],
    ["testDataStoreConnection", { dataStoreId: "ds-victim" }],
  ];

  test.each(writes)(
    "%s: strict refuses an admin of another org before any side effect",
    async (field, args) => {
      mockRoleGateMode.mockResolvedValue("strict");
      await expect(
        handler(makeEvent(field, args, ADMIN_OTHER_ORG)),
      ).rejects.toThrow(/access denied/i);
      expect(sideEffects()).toBe(0);
    },
  );

  test.each(writes)(
    "%s: strict refuses an admin with no organisation claim before any side effect",
    async (field, args) => {
      mockRoleGateMode.mockResolvedValue("strict");
      await expect(
        handler(makeEvent(field, args, ADMIN_IDENTITY)),
      ).rejects.toThrow(/access denied/i);
      expect(sideEffects()).toBe(0);
    },
  );

  test.each(writes)(
    "%s: shadow lets an admin of another org through and counts one would-block",
    async (field, args) => {
      mockRoleGateMode.mockResolvedValue("shadow");
      const log = jest
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      jest.spyOn(console, "warn").mockImplementation(() => undefined);
      await handler(makeEvent(field, args, ADMIN_OTHER_ORG));
      const wouldBlock = log.mock.calls.filter((c) =>
        String(c[0]).includes("PlatformAdminWriteWouldBlock"),
      );
      expect(wouldBlock).toHaveLength(1);
      expect(sideEffects()).toBeGreaterThan(0);
      jest.restoreAllMocks();
    },
  );

  test("deleteDataStore: strict passes an admin of the row's own org", async () => {
    mockRoleGateMode.mockResolvedValue("strict");
    const result = (await handler(
      makeEvent("deleteDataStore", { dataStoreId: "ds-victim" }, ADMIN_OWN_ORG),
    )) as { success: boolean };
    expect(result.success).toBe(true);
    expect(mockAdapter.deprovision).toHaveBeenCalledTimes(1);
  });

  test("getDataStore: strict still lets an admin of another org read", async () => {
    mockRoleGateMode.mockResolvedValue("strict");
    const result = (await handler(
      makeEvent("getDataStore", { dataStoreId: "ds-victim" }, ADMIN_OTHER_ORG),
    )) as { dataStoreId: string };
    expect(result.dataStoreId).toBe("ds-victim");
  });
});
