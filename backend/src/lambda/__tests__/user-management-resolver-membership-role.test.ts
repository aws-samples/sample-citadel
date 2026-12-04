/**
 * user-management-resolver-membership-role.test.ts — CIT-551 (decision
 * 9ebd57b4, option A): the UserOrgMembership row carries the member's
 * platform role (the Cognito group name) next to sub / orgName /
 * revokedBefore, so the role gate can read the live role instead of the
 * token's `cognito:groups` claim.
 *
 *   - assignUserRole with an organisation: the row Put carries `role`.
 *   - assignUserRole without one: the role is stamped by an UpdateItem, before
 *     the watermark and the sign-out.
 *   - removeUserRole: the role becomes whatever group remains (admin first),
 *     or is removed when none remains.
 *   - adminCreateUser: a new user holds no group, so the row carries no role.
 *   - a failed stamp never skips the session revocation; the error surfaces
 *     afterwards so the admin can retry.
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

jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../utils/appsync-publish", () => ({
  invalidateUserSubscriptions: jest.fn().mockResolvedValue(undefined),
}));

import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminCreateUserCommand,
  AdminUpdateUserAttributesCommand,
  AdminUserGlobalSignOutCommand,
  AdminListGroupsForUserCommand,
  AdminAddUserToGroupCommand,
  AdminRemoveUserFromGroupCommand,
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

function buildEvent(
  fieldName: string,
  args: Partial<ResolverEvent["arguments"]> = {},
): ResolverEvent {
  return {
    info: { fieldName },
    identity: {
      username: "admin-user",
      claims: { "cognito:groups": ["admin"] },
    },
    arguments: args as ResolverEvent["arguments"],
  };
}

let order: string[];

/** Role-stamping UpdateItems, told apart from the watermark's by expression. */
function roleUpdates() {
  return dynamoMock
    .commandCalls(UpdateCommand)
    .filter((c) => /#role/.test(String(c.args[0].input.UpdateExpression)));
}

function watermarkUpdates() {
  return dynamoMock
    .commandCalls(UpdateCommand)
    .filter((c) =>
      /revokedBefore/.test(String(c.args[0].input.UpdateExpression)),
    );
}

beforeEach(() => {
  cognitoMock.reset();
  cognitoMock.on(ListGroupsCommand).resolves({
    Groups: ["admin", "developer", "architect", "viewer"].map((GroupName) => ({
      GroupName,
    })),
  });
  dynamoMock.reset();
  order = [];
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  cognitoMock.on(AdminGetUserCommand, { Username: "target-user" }).resolves({
    Username: "target-user",
    UserAttributes: [
      { Name: "sub", Value: TARGET_SUB },
      // CIT-568: the audit row is filed under the target's organisation.
      { Name: "custom:organization", Value: "Acme" },
    ],
  });
  cognitoMock
    .on(AdminListGroupsForUserCommand, { Username: "target-user" })
    .resolves({ Groups: [] });
  cognitoMock.on(AdminAddUserToGroupCommand).resolves({});
  cognitoMock.on(AdminRemoveUserFromGroupCommand).resolves({});
  cognitoMock.on(AdminUpdateUserAttributesCommand).resolves({});
  cognitoMock.on(AdminUserGlobalSignOutCommand).callsFake(() => {
    order.push("global-signout");
    return {};
  });
  dynamoMock.on(PutCommand).resolves({});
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

describe("assignUserRole stores the role on the membership row", () => {
  const assign = (organization?: string, role = "developer") =>
    buildEvent("assignUserRole", {
      input: {
        userId: "target-user",
        role,
        ...(organization ? { organization } : {}),
      },
    });

  test("with an organisation, the row Put carries the new role beside sub, orgName and revokedBefore", async () => {
    await handler(assign("Acme", "architect"));
    const puts = dynamoMock.commandCalls(PutCommand);
    expect(puts).toHaveLength(1);
    expect(puts[0].args[0].input.Item).toMatchObject({
      sub: TARGET_SUB,
      orgName: "Acme",
      role: "architect",
    });
    expect(puts[0].args[0].input.Item?.revokedBefore).toEqual(
      expect.any(Number),
    );
  });

  test("with an organisation, no separate role UpdateItem is issued", async () => {
    await handler(assign("Acme"));
    expect(roleUpdates()).toHaveLength(0);
  });

  test("without an organisation, an UpdateItem stamps the role on the target's row", async () => {
    await handler(assign(undefined, "architect"));
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    const updates = roleUpdates();
    expect(updates).toHaveLength(1);
    const input = updates[0].args[0].input;
    expect(input.TableName).toBe("test-user-org-membership");
    expect(input.Key).toEqual({ sub: TARGET_SUB });
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":role": "architect",
      ":by": "admin-user",
    });
  });

  test("without an organisation, the stamp happens before the watermark and the sign-out", async () => {
    await handler(assign());
    expect(order).toEqual(["role-stamp", "watermark", "global-signout"]);
  });

  test("a failed stamp aborts before any group change or revocation (CIT-568), and surfaces the error", async () => {
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (/#role/.test(String(input.UpdateExpression))) {
        throw new Error("throttled");
      }
      order.push("watermark");
      return {};
    });
    await expect(handler(assign())).rejects.toThrow("throttled");
    // The stamp is the first write: nothing else ran, so there is nothing to
    // revoke and the user keeps the groups they had.
    expect(order).toEqual([]);
    expect(cognitoMock.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(
      0,
    );
    expect(
      cognitoMock.commandCalls(AdminRemoveUserFromGroupCommand),
    ).toHaveLength(0);
  });
});

describe("removeUserRole keeps the stored role equal to the remaining group", () => {
  const remove = () =>
    buildEvent("removeUserRole", { userId: "target-user", role: "viewer" });

  function afterRemovalGroups(names: string[]) {
    cognitoMock
      .on(AdminListGroupsForUserCommand, { Username: "target-user" })
      .resolves({ Groups: names.map((GroupName) => ({ GroupName })) });
  }

  test("stamps the group the member still holds", async () => {
    afterRemovalGroups(["architect"]);
    await handler(remove());
    const updates = roleUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0].args[0].input.Key).toEqual({ sub: TARGET_SUB });
    expect(updates[0].args[0].input.ExpressionAttributeValues).toMatchObject({
      ":role": "architect",
    });
  });

  test("prefers admin when several groups remain", async () => {
    afterRemovalGroups(["architect", "admin"]);
    await handler(remove());
    expect(
      roleUpdates()[0].args[0].input.ExpressionAttributeValues,
    ).toMatchObject({ ":role": "admin" });
  });

  test("removes the stored role when no group remains", async () => {
    afterRemovalGroups([]);
    await handler(remove());
    const updates = roleUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0].args[0].input.UpdateExpression).toMatch(/REMOVE #role/);
  });

  test("lists the groups after the removal, then stamps, then revokes", async () => {
    cognitoMock.on(AdminRemoveUserFromGroupCommand).callsFake(() => {
      order.push("remove-group");
      return {};
    });
    cognitoMock
      .on(AdminListGroupsForUserCommand, { Username: "target-user" })
      .callsFake(() => {
        order.push("list-groups");
        return { Groups: [] };
      });
    await handler(remove());
    expect(order).toEqual([
      "remove-group",
      "list-groups",
      "role-stamp",
      "watermark",
      "global-signout",
    ]);
  });

  test("a failed group listing still revokes the sessions, then surfaces the error", async () => {
    cognitoMock
      .on(AdminListGroupsForUserCommand, { Username: "target-user" })
      .rejects(new Error("cognito unavailable"));
    await expect(handler(remove())).rejects.toThrow("cognito unavailable");
    expect(roleUpdates()).toHaveLength(0);
    expect(watermarkUpdates()).toHaveLength(1);
    expect(order).toContain("global-signout");
  });

  test("a failed stamp still revokes the sessions, then surfaces the error", async () => {
    afterRemovalGroups(["architect"]);
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (/#role/.test(String(input.UpdateExpression))) {
        throw new Error("throttled");
      }
      order.push("watermark");
      return {};
    });
    await expect(handler(remove())).rejects.toThrow("throttled");
    expect(order).toEqual(["watermark", "global-signout"]);
  });
});

describe("adminCreateUser", () => {
  test("writes a row without a role: a new user holds no group yet", async () => {
    cognitoMock.on(AdminCreateUserCommand).resolves({});
    cognitoMock
      .on(AdminGetUserCommand, { Username: "new@example.com" })
      .resolves({
        UserAttributes: [{ Name: "sub", Value: TARGET_SUB }],
      });
    const result = (await handler(
      buildEvent("adminCreateUser", {
        input: {
          email: "new@example.com",
          givenName: "New",
          familyName: "User",
          organization: "Acme",
        },
      }),
    )) as { success: boolean };
    expect(result.success).toBe(true);
    const puts = dynamoMock.commandCalls(PutCommand);
    expect(puts).toHaveLength(1);
    expect(puts[0].args[0].input.Item).toMatchObject({
      sub: TARGET_SUB,
      orgName: "Acme",
    });
    expect(puts[0].args[0].input.Item).not.toHaveProperty("role");
  });
});
