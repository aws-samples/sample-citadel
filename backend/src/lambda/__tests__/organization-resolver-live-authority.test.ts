/**
 * Live authority check on the admin operations of organization-resolver
 * (CIT-463). A token keeps its role and organisation claims for its whole
 * life, so an admin who was demoted or signed out is still an admin to
 * requireAdmin until the token expires. Every admin-gated operation therefore
 * also runs assertLiveAuthority, which reads the caller's membership row and
 * applies the mode of the live-membership parameter (shadow logs, strict
 * refuses).
 *
 * The real assertLiveAuthority and checkLiveAuthority run here; only the SSM
 * mode read, the metrics emitter and the AWS clients are mocked.
 */
process.env.ORGANIZATIONS_TABLE = "test-orgs";
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";
process.env.GOVERNANCE_LEDGER_TABLE = "test-ledger";
process.env.CROSS_ACCOUNT_HOPS_PARAMETER_PATH = "/citadel/test/hops";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);
const ssmMock = mockClient(SSMClient);

const modeMock = jest.fn();
jest.mock("../../utils/live-membership-mode", () => ({
  getLiveMembershipMode: () => modeMock(),
}));

const emitMetricsMock = jest.fn();
jest.mock("../../utils/emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
  // setOrganizationEnforcementMode commits its row with the update (CIT-698).
  commitWithAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("org-uuid-123") }));

import { commitWithAuditRow } from "../../utils/governance-ledger-writer";
import { handler } from "../organization-resolver";

const MEMBERSHIP_TABLE = "test-user-org-membership";
const ORG = "11111111-1111-4111-8111-111111111111";
const IAT = 1_800_000_000;

const adminIdentity = (overrides: Record<string, unknown> = {}) => ({
  sub: "admin-1",
  "custom:role": "admin",
  "cognito:groups": ["admin"],
  "custom:organization": "acme",
  claims: { iat: IAT, sub: "admin-1" },
  ...overrides,
});

const nonAdminIdentity = {
  sub: "user-1",
  "cognito:groups": ["architect"],
  "custom:organization": "acme",
  claims: { iat: IAT, sub: "user-1" },
};

/** One entry per admin-gated dispatch case, with arguments a delegate accepts. */
const ADMIN_OPS: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["createOrganization", { input: { name: "New Org", description: "" } }],
  ["deleteOrganization", { orgId: ORG }],
  ["updateTagPolicy", { input: { orgId: ORG, requiredKeys: ["Owner"] } }],
  ["setOrganizationEnforcementMode", { orgId: ORG, mode: "strict" }],
  [
    "setOrganizationTrustedAccounts",
    { orgId: ORG, accountIds: ["222222222222"] },
  ],
  [
    "setOrganizationTrustedRoleArns",
    { orgId: ORG, roleArns: ["arn:aws:iam::222222222222:role/x"] },
  ],
  ["organizationExternalId", { orgId: ORG }],
  ["organizationTrustPolicy", { orgId: ORG }],
  ["externalId", {}],
];

function eventFor(
  fieldName: string,
  args: Record<string, unknown>,
  identity: Record<string, unknown>,
) {
  return {
    info: { fieldName },
    arguments: args,
    source: { orgId: ORG },
    identity,
  };
}

function membershipReads() {
  return dynamoMock
    .commandCalls(GetCommand)
    .filter((c) => c.args[0].input.TableName === MEMBERSHIP_TABLE);
}

/** Every AWS call except the membership GetItem: the delegate's own work. */
function delegateCalls(): number {
  return (
    dynamoMock.calls().length -
    membershipReads().length +
    cognitoMock.calls().length +
    ssmMock.calls().length
  );
}

function rowWith(row: Record<string, unknown> | undefined) {
  dynamoMock
    .on(GetCommand, { TableName: MEMBERSHIP_TABLE })
    .resolves({ Item: row });
}

/** The organisation row setOrganizationEnforcementMode reads before it writes. */
function organizationRow() {
  dynamoMock
    .on(GetCommand, { TableName: "test-orgs" })
    .resolves({ Item: { orgId: ORG, name: "acme", description: "" } });
}

const AGREEING_ROW = { sub: "admin-1", orgName: "acme" };
const MOVED_ROW = { sub: "admin-1", orgName: "other-org" };
const REVOKED_ROW = {
  sub: "admin-1",
  orgName: "acme",
  revokedBefore: IAT + 1,
};

beforeEach(() => {
  jest.mocked(commitWithAuditRow).mockClear();
  dynamoMock.reset();
  cognitoMock.reset();
  ssmMock.reset();
  dynamoMock.on(GetCommand).resolves({ Item: undefined });
  dynamoMock.on(PutCommand).resolves({});
  dynamoMock.on(UpdateCommand).resolves({ Attributes: {} });
  modeMock.mockReset();
  emitMetricsMock.mockReset();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "info").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const STALE_ROWS: ReadonlyArray<[string, Record<string, unknown> | undefined]> =
  [
    ["demoted out of the organisation (membership_moved)", MOVED_ROW],
    ["signed out after the token was issued (session_revoked)", REVOKED_ROW],
    ["removed from the membership table (membership_missing)", undefined],
  ];

function deniedLogs(): Array<Record<string, unknown>> {
  return (console.warn as jest.Mock).mock.calls
    .map((c) => {
      try {
        return JSON.parse(String(c[0])) as Record<string, unknown>;
      } catch {
        return {};
      }
    })
    .filter((l) => l.event === "live_authz_denied");
}

describe.each(ADMIN_OPS)("%s", (fieldName, args) => {
  describe.each(STALE_ROWS)("a token for an admin %s", (_label, row) => {
    test("strict: is refused before the delegate does any work", async () => {
      modeMock.mockResolvedValue("strict");
      rowWith(row);
      await expect(
        handler(eventFor(fieldName, args, adminIdentity()) as never),
      ).rejects.toThrow(/session is out of date/);
      expect(membershipReads()).toHaveLength(1);
      expect(delegateCalls()).toBe(0);
    });

    test("shadow: logs the denial and does not refuse", async () => {
      modeMock.mockResolvedValue("shadow");
      rowWith(row);
      const outcome = await handler(
        eventFor(fieldName, args, adminIdentity()) as never,
      ).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(outcome?.message ?? "").not.toMatch(/session is out of date/);
      expect(deniedLogs()).toHaveLength(1);
      expect(deniedLogs()[0]).toMatchObject({
        field: fieldName,
        sub: "admin-1",
        mode: "shadow",
      });
      expect(emitMetricsMock).toHaveBeenCalledTimes(1);
    });
  });

  test("strict: a failed membership read refuses the call (fails closed)", async () => {
    modeMock.mockResolvedValue("strict");
    dynamoMock
      .on(GetCommand, { TableName: MEMBERSHIP_TABLE })
      .rejects(new Error("ddb down"));
    await expect(
      handler(eventFor(fieldName, args, adminIdentity()) as never),
    ).rejects.toThrow(/session is out of date/);
    expect(delegateCalls()).toBe(0);
  });

  test("shadow: a failed membership read is logged and does not refuse", async () => {
    modeMock.mockResolvedValue("shadow");
    dynamoMock
      .on(GetCommand, { TableName: MEMBERSHIP_TABLE })
      .rejects(new Error("ddb down"));
    const outcome = await handler(
      eventFor(fieldName, args, adminIdentity()) as never,
    ).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(outcome?.message ?? "").not.toMatch(/session is out of date/);
    expect(deniedLogs()[0]).toMatchObject({
      reason: "liveauthz_lookup_failed",
    });
  });

  test.each(["strict", "shadow"])(
    "%s: a token that agrees with the live membership is not refused and logs nothing",
    async (mode) => {
      modeMock.mockResolvedValue(mode);
      rowWith(AGREEING_ROW);
      const outcome = await handler(
        eventFor(fieldName, args, adminIdentity()) as never,
      ).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(outcome?.message ?? "").not.toMatch(/session is out of date/);
      expect(membershipReads()).toHaveLength(1);
      expect(membershipReads()[0].args[0].input).toMatchObject({
        Key: { sub: "admin-1" },
        ConsistentRead: true,
      });
      expect(deniedLogs()).toHaveLength(0);
    },
  );

  test("permissive: does not read the membership row", async () => {
    modeMock.mockResolvedValue("permissive");
    rowWith(MOVED_ROW);
    await handler(eventFor(fieldName, args, adminIdentity()) as never).catch(
      () => undefined,
    );
    expect(membershipReads()).toHaveLength(0);
  });

  test("a non-admin is refused by requireAdmin without a membership read", async () => {
    modeMock.mockResolvedValue("strict");
    rowWith(AGREEING_ROW);
    await expect(
      handler(eventFor(fieldName, args, nonAdminIdentity) as never),
    ).rejects.toThrow(/UnauthorizedError/);
    expect(membershipReads()).toHaveLength(0);
    expect(modeMock).not.toHaveBeenCalled();
  });
});

describe("setOrganizationEnforcementMode end to end", () => {
  test("strict: a live admin still changes the mode", async () => {
    modeMock.mockResolvedValue("strict");
    rowWith(AGREEING_ROW);
    organizationRow();
    await expect(
      handler(
        eventFor(
          "setOrganizationEnforcementMode",
          { orgId: ORG, mode: "strict" },
          adminIdentity(),
        ) as never,
      ),
    ).resolves.toMatchObject({ orgId: ORG });
    expect(commitWithAuditRow).toHaveBeenCalledTimes(1);
  });

  test("strict: a stale admin writes nothing", async () => {
    modeMock.mockResolvedValue("strict");
    rowWith(REVOKED_ROW);
    await expect(
      handler(
        eventFor(
          "setOrganizationEnforcementMode",
          { orgId: ORG, mode: "strict" },
          adminIdentity(),
        ) as never,
      ),
    ).rejects.toThrow(/session is out of date/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("shadow: a stale admin still changes the mode, and the denial is logged", async () => {
    modeMock.mockResolvedValue("shadow");
    rowWith(REVOKED_ROW);
    organizationRow();
    await handler(
      eventFor(
        "setOrganizationEnforcementMode",
        { orgId: ORG, mode: "strict" },
        adminIdentity(),
      ) as never,
    );
    expect(commitWithAuditRow).toHaveBeenCalledTimes(1);
    expect(deniedLogs()[0]).toMatchObject({
      field: "setOrganizationEnforcementMode",
      reason: "session_revoked",
    });
  });
});

describe("getTagPolicy (member-gated read)", () => {
  test("stays claim-based: no live membership read", async () => {
    modeMock.mockResolvedValue("strict");
    rowWith(MOVED_ROW);
    await handler(
      eventFor("getTagPolicy", { orgId: ORG }, adminIdentity()) as never,
    ).catch(() => undefined);
    expect(membershipReads()).toHaveLength(0);
  });
});
