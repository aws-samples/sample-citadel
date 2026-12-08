/**
 * user-management-resolver-revocation-watermark.test.ts — CIT-463.
 *
 * Every path that signs a user out (assignUserRole, removeUserRole,
 * adminResetUserPassword) must first raise the target's `revokedBefore`
 * watermark on the UserOrgMembership row, so an unexpired token minted
 * before the change is refused by the live membership check. The privileged
 * mutations also run assertLiveAuthority on the CALLER before any write.
 */
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.ORGANISATION_TABLE = "test-orgs";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  // CIT-568: assignUserRole audits before it writes; the ledger is not under
  // test here.
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

jest.mock("../../utils/org-name", () => ({
  ...jest.requireActual("../../utils/org-name"),
  assertOrgNameExists: jest.fn().mockResolvedValue(undefined),
}));

const assertLiveAuthorityMock = jest.fn();
jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: (...args: unknown[]) => assertLiveAuthorityMock(...args),
}));

const invalidateUserSubscriptionsMock = jest.fn();
jest.mock("../../utils/appsync-publish", () => ({
  invalidateUserSubscriptions: (...args: unknown[]) =>
    invalidateUserSubscriptionsMock(...args),
}));

import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminUpdateUserAttributesCommand,
  AdminUserGlobalSignOutCommand,
  AdminListGroupsForUserCommand,
  AdminAddUserToGroupCommand,
  AdminRemoveUserFromGroupCommand,
  AdminSetUserPasswordCommand,
  ListGroupsCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const cognitoMock = mockClient(CognitoIdentityProviderClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);

import { handler } from "../user-management-resolver";

type ResolverEvent = Parameters<typeof handler>[0];

const TARGET_SUB = "11111111-2222-3333-4444-555555555555";
// 2027-01-15T08:00:00.500Z -> whole second 1_800_000_000, watermark +1.
const NOW_MS = 1_800_000_000_500;
const WATERMARK = 1_800_000_001;

const ADMIN_IDENTITY = {
  username: "admin-user",
  claims: { "cognito:groups": ["admin"] },
};

function buildEvent(
  fieldName: string,
  args: Partial<ResolverEvent["arguments"]> = {},
): ResolverEvent {
  return {
    info: { fieldName },
    identity: ADMIN_IDENTITY,
    arguments: args as ResolverEvent["arguments"],
  };
}

function withTarget(opts: { sub?: string; previousOrg?: string } = {}) {
  const sub = "sub" in opts ? opts.sub : TARGET_SUB;
  const attrs: { Name: string; Value: string }[] = [];
  if (sub) attrs.push({ Name: "sub", Value: sub });
  if (opts.previousOrg)
    attrs.push({ Name: "custom:organization", Value: opts.previousOrg });
  cognitoMock
    .on(AdminGetUserCommand, { Username: "target-user" })
    .resolves({ Username: "target-user", UserAttributes: attrs });
}

let order: string[];

beforeEach(() => {
  cognitoMock.reset();
  cognitoMock.on(ListGroupsCommand).resolves({
    Groups: ["admin", "developer", "architect", "viewer"].map((GroupName) => ({
      GroupName,
    })),
  });
  dynamoMock.reset();
  assertLiveAuthorityMock.mockReset().mockResolvedValue(undefined);
  invalidateUserSubscriptionsMock.mockReset().mockResolvedValue(undefined);
  order = [];
  jest.spyOn(Date, "now").mockReturnValue(NOW_MS);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  cognitoMock
    .on(AdminListGroupsForUserCommand, { Username: "target-user" })
    .resolves({ Groups: [{ GroupName: "viewer" }] });
  cognitoMock.on(AdminAddUserToGroupCommand).callsFake(() => {
    order.push("add-group");
    return {};
  });
  cognitoMock.on(AdminRemoveUserFromGroupCommand).callsFake(() => {
    order.push("remove-group");
    return {};
  });
  cognitoMock.on(AdminUpdateUserAttributesCommand).resolves({});
  cognitoMock.on(AdminSetUserPasswordCommand).resolves({});
  cognitoMock.on(AdminUserGlobalSignOutCommand).callsFake(() => {
    order.push("global-signout");
    return {};
  });
  invalidateUserSubscriptionsMock.mockImplementation(() => {
    order.push("invalidate-subscriptions");
    return Promise.resolve();
  });
  dynamoMock.on(PutCommand).resolves({});
  // The role stamp (CIT-551) is also an UpdateItem; tell the two apart.
  dynamoMock.on(UpdateCommand).callsFake((input) => {
    order.push(
      /revokedBefore/.test(String(input.UpdateExpression))
        ? "watermark"
        : "role-stamp",
    );
    return {};
  });
});

afterEach(() => jest.restoreAllMocks());

function watermarkCalls() {
  return dynamoMock
    .commandCalls(UpdateCommand)
    .filter((c) =>
      /revokedBefore/.test(String(c.args[0].input.UpdateExpression)),
    );
}

describe("assignUserRole", () => {
  const assign = (organization?: string) =>
    buildEvent("assignUserRole", {
      input: {
        userId: "target-user",
        role: "developer",
        ...(organization ? { organization } : {}),
      },
    });

  test("role-only change writes the watermark for the target's sub, before the sign-out", async () => {
    withTarget({ previousOrg: "Acme" });
    await handler(assign());
    expect(watermarkCalls()).toHaveLength(1);
    const input = watermarkCalls()[0].args[0].input;
    expect(input.TableName).toBe("test-user-org-membership");
    expect(input.Key).toEqual({ sub: TARGET_SUB });
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":rb": WATERMARK,
    });
    expect(order.indexOf("watermark")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("watermark")).toBeLessThan(
      order.indexOf("global-signout"),
    );
  });

  test("organisation change stores the watermark in the membership row it replaces", async () => {
    withTarget({ previousOrg: "Old Org" });
    await handler(assign("New Org"));
    const puts = dynamoMock.commandCalls(PutCommand);
    expect(puts).toHaveLength(1);
    expect(puts[0].args[0].input.Item).toMatchObject({
      sub: TARGET_SUB,
      orgName: "New Org",
      revokedBefore: WATERMARK,
    });
  });

  test("organisation change still writes the watermark before the sign-out", async () => {
    withTarget({ previousOrg: "Old Org" });
    await handler(assign("New Org"));
    expect(order).toContain("watermark");
    expect(order.indexOf("watermark")).toBeLessThan(
      order.indexOf("global-signout"),
    );
  });

  test("resolves the target's sub BEFORE changing any group", async () => {
    withTarget({ sub: undefined });
    await expect(handler(assign())).rejects.toThrow(/sub/);
    expect(order).toEqual([]);
    expect(watermarkCalls()).toHaveLength(0);
  });

  test("a failed watermark write still attempts the sign-out, then surfaces the error", async () => {
    withTarget({ previousOrg: "Acme" });
    // Only the watermark UpdateItem fails: the role stamp that precedes the
    // group change (CIT-568) must succeed for the revoke to be reached.
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (/revokedBefore/.test(String(input.UpdateExpression))) {
        throw new Error("throttled");
      }
      return {};
    });
    await expect(handler(assign())).rejects.toThrow("throttled");
    expect(order).toContain("global-signout");
  });
});

describe("removeUserRole", () => {
  const remove = () =>
    buildEvent("removeUserRole", { userId: "target-user", role: "viewer" });

  test("writes the watermark for the target's sub before the sign-out", async () => {
    withTarget();
    await handler(remove());
    expect(watermarkCalls()).toHaveLength(1);
    expect(watermarkCalls()[0].args[0].input.Key).toEqual({ sub: TARGET_SUB });
    expect(order).toEqual([
      "remove-group",
      "role-stamp",
      "watermark",
      "global-signout",
      "invalidate-subscriptions",
    ]);
  });

  test("a failed watermark write still attempts the sign-out, then surfaces the error", async () => {
    withTarget();
    dynamoMock.on(UpdateCommand).rejects(new Error("throttled"));
    await expect(handler(remove())).rejects.toThrow("throttled");
    expect(order).toContain("global-signout");
  });

  test("makes no change when the target's sub cannot be resolved", async () => {
    withTarget({ sub: undefined });
    await expect(handler(remove())).rejects.toThrow(/sub/);
    expect(order).toEqual([]);
  });
});

describe("adminResetUserPassword", () => {
  const reset = () =>
    buildEvent("adminResetUserPassword", { userId: "target-user" });

  test("writes the watermark before the sign-out", async () => {
    withTarget();
    const result = (await handler(reset())) as { success: boolean };
    expect(result.success).toBe(true);
    expect(watermarkCalls()[0].args[0].input.Key).toEqual({ sub: TARGET_SUB });
    expect(order).toEqual([
      "watermark",
      "global-signout",
      "invalidate-subscriptions",
    ]);
  });

  test("a failed watermark write still signs the user out and reports failure", async () => {
    withTarget();
    dynamoMock.on(UpdateCommand).rejects(new Error("throttled"));
    const result = (await handler(reset())) as { success: boolean };
    expect(result.success).toBe(false);
    expect(order).toContain("global-signout");
  });
});

// CIT-726: the watermark is the next whole second after the LAST change. A
// token the target refreshes between an early watermark second and the end of
// the group change or password reset carries the old claims with an iat at or
// above that early value, so the value must be taken after the change.
describe("watermark is taken after the last change (CIT-726)", () => {
  let clock: number;
  // Each Cognito change takes 1.5 s of wall clock, so it crosses a second.
  const SLOW_MS = 1500;
  const watermarkValues = () =>
    watermarkCalls().map(
      (c) =>
        (c.args[0].input.ExpressionAttributeValues as Record<string, number>)[
          ":rb"
        ],
    );
  const safeAfter = () => Math.floor(clock / 1000) + 1;

  beforeEach(() => {
    clock = NOW_MS;
    jest.spyOn(Date, "now").mockImplementation(() => clock);
    cognitoMock.on(AdminRemoveUserFromGroupCommand).callsFake(() => {
      clock += SLOW_MS;
      order.push("remove-group");
      return {};
    });
    cognitoMock.on(AdminAddUserToGroupCommand).callsFake(() => {
      clock += SLOW_MS;
      order.push("add-group");
      return {};
    });
    cognitoMock.on(AdminSetUserPasswordCommand).callsFake(() => {
      clock += SLOW_MS;
      return {};
    });
  });

  test("assignUserRole: the stored watermark is not before the end of the group change", async () => {
    withTarget({ previousOrg: "Acme" });
    await handler(
      buildEvent("assignUserRole", {
        input: { userId: "target-user", role: "developer" },
      }),
    );
    expect(watermarkValues()).toHaveLength(1);
    expect(watermarkValues()[0]).toBeGreaterThanOrEqual(safeAfter());
  });

  test("removeUserRole: the stored watermark is not before the end of the removal", async () => {
    withTarget();
    await handler(
      buildEvent("removeUserRole", { userId: "target-user", role: "viewer" }),
    );
    expect(watermarkValues()).toHaveLength(1);
    expect(watermarkValues()[0]).toBeGreaterThanOrEqual(safeAfter());
  });

  test("adminResetUserPassword: the stored watermark is not before the end of the reset", async () => {
    withTarget();
    await handler(
      buildEvent("adminResetUserPassword", { userId: "target-user" }),
    );
    expect(watermarkValues()).toHaveLength(1);
    expect(watermarkValues()[0]).toBeGreaterThanOrEqual(safeAfter());
  });

  test("organisation change: the membership row keeps the early watermark and the later write is not lower", async () => {
    withTarget({ previousOrg: "Old Org" });
    await handler(
      buildEvent("assignUserRole", {
        input: {
          userId: "target-user",
          role: "developer",
          organization: "New Org",
        },
      }),
    );
    const puts = dynamoMock.commandCalls(PutCommand);
    expect(puts).toHaveLength(1);
    const early = puts[0].args[0].input.Item?.revokedBefore as number;
    expect(early).toBe(WATERMARK);
    expect(watermarkValues()).toHaveLength(1);
    expect(watermarkValues()[0]).toBeGreaterThanOrEqual(early);
    expect(watermarkValues()[0]).toBeGreaterThanOrEqual(safeAfter());
  });

  test("the watermark is still written before the sign-out", async () => {
    withTarget();
    await handler(
      buildEvent("removeUserRole", { userId: "target-user", role: "viewer" }),
    );
    expect(order.indexOf("watermark")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("watermark")).toBeLessThan(
      order.indexOf("global-signout"),
    );
  });
});

describe("assertLiveAuthority on the caller", () => {
  test.each([
    ["assignUserRole", { input: { userId: "target-user", role: "developer" } }],
    ["removeUserRole", { userId: "target-user", role: "viewer" }],
    ["adminResetUserPassword", { userId: "target-user" }],
    ["adminResendInvitation", { userId: "target-user" }],
    [
      "adminCreateUser",
      {
        input: {
          email: "a@example.com",
          givenName: "A",
          familyName: "B",
          organization: "Acme",
        },
      },
    ],
  ])("%s runs it with the event", async (fieldName, args) => {
    withTarget();
    await handler(buildEvent(fieldName, args)).catch(() => undefined);
    expect(assertLiveAuthorityMock).toHaveBeenCalledTimes(1);
    expect(assertLiveAuthorityMock.mock.calls[0][0]).toMatchObject({
      info: { fieldName },
    });
  });

  test("a refusal stops assignUserRole before any Cognito or DynamoDB write", async () => {
    withTarget();
    assertLiveAuthorityMock.mockRejectedValue(new Error("Access denied"));
    await expect(
      handler(
        buildEvent("assignUserRole", {
          input: { userId: "target-user", role: "developer" },
        }),
      ),
    ).rejects.toThrow("Access denied");
    expect(order).toEqual([]);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(watermarkCalls()).toHaveLength(0);
  });

  test.each(["listUsers", "listAvailableRoles"])(
    "%s does not run it (read-only, claim-based)",
    async (fieldName) => {
      cognitoMock.onAnyCommand().resolves({ Users: [], Groups: [] });
      await handler(buildEvent(fieldName)).catch(() => undefined);
      expect(assertLiveAuthorityMock).not.toHaveBeenCalled();
    },
  );
});

describe("invalidateUserSubscriptions call (CIT-463)", () => {
  test("is called with the target's sub after the watermark and sign-out", async () => {
    withTarget();
    await handler(
      buildEvent("removeUserRole", { userId: "target-user", role: "viewer" }),
    );
    expect(invalidateUserSubscriptionsMock).toHaveBeenCalledWith(TARGET_SUB);
    expect(order).toEqual([
      "remove-group",
      "role-stamp",
      "watermark",
      "global-signout",
      "invalidate-subscriptions",
    ]);
  });

  test("a failed invalidation call does not fail the mutation", async () => {
    withTarget();
    invalidateUserSubscriptionsMock.mockRejectedValue(
      new Error("appsync down"),
    );
    const result = (await handler(
      buildEvent("removeUserRole", { userId: "target-user", role: "viewer" }),
    )) as { success: boolean };
    expect(result.success).toBe(true);
  });
});
