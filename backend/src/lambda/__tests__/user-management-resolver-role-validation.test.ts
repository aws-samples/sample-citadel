/**
 * assignUserRole must validate `role` against the known platform roles BEFORE
 * any write (CIT-567 slice 1). The role names a Cognito group; an unknown name
 * used to fail at AdminAddUserToGroup, after the user had been removed from
 * every group they held, leaving them groupless.
 */
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.ORGANISATION_TABLE = "test-orgs";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";
process.env.GOVERNANCE_LEDGER_TABLE = "test-governance-ledger";

jest.mock("../../utils/org-name", () => ({
  ...jest.requireActual("../../utils/org-name"),
  assertOrgNameExists: jest.fn().mockResolvedValue(undefined),
}));

import {
  CognitoIdentityProviderClient,
  AdminAddUserToGroupCommand,
  AdminRemoveUserFromGroupCommand,
  AdminUpdateUserAttributesCommand,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
  AdminUserGlobalSignOutCommand,
  ListGroupsCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { PLATFORM_ROLE_NAMES } from "../../utils/membership-role";
import { PLATFORM_ROLES } from "../../utils/write-gate";

const cognitoMock = mockClient(CognitoIdentityProviderClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);

import { handler } from "../user-management-resolver";

type ResolverEvent = Parameters<typeof handler>[0];

function assignEvent(
  role: unknown,
  caller: "admin" | "architect" = "admin",
): ResolverEvent {
  return {
    info: { fieldName: "assignUserRole" },
    identity: {
      username: "admin-user",
      claims: { "cognito:groups": [caller] },
    },
    arguments: {
      input: { userId: "target-user", role, organization: "Acme" },
    } as unknown as ResolverEvent["arguments"],
  };
}

function writes(): number {
  return (
    cognitoMock.commandCalls(AdminRemoveUserFromGroupCommand).length +
    cognitoMock.commandCalls(AdminAddUserToGroupCommand).length +
    cognitoMock.commandCalls(AdminUpdateUserAttributesCommand).length +
    cognitoMock.commandCalls(AdminUserGlobalSignOutCommand).length +
    dynamoMock.commandCalls(PutCommand).length
  );
}

beforeEach(() => {
  cognitoMock.reset();
  dynamoMock.reset();
  dynamoMock.on(PutCommand).resolves({});
  cognitoMock
    .on(AdminListGroupsForUserCommand)
    .resolves({ Groups: [{ GroupName: "developer" }] });
  cognitoMock.on(ListGroupsCommand).resolves({
    Groups: PLATFORM_ROLE_NAMES.map((GroupName) => ({ GroupName })),
  });
  cognitoMock.on(AdminAddUserToGroupCommand).resolves({});
  cognitoMock.on(AdminRemoveUserFromGroupCommand).resolves({});
  cognitoMock.on(AdminUpdateUserAttributesCommand).resolves({});
  cognitoMock.on(AdminUserGlobalSignOutCommand).resolves({});
  cognitoMock.on(AdminGetUserCommand).resolves({
    Username: "target-user",
    UserAttributes: [{ Name: "sub", Value: "target-sub-0000" }],
  });
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("assignUserRole — role validation", () => {
  test.each([
    "admin",
    "org-admin",
    "project_manager",
    "architect",
    "developer",
  ])("accepts the platform role %s", async (role) => {
    const result = (await handler(assignEvent(role))) as {
      success: boolean;
    };
    expect(result.success).toBe(true);
    expect(cognitoMock.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(
      1,
    );
  });

  test.each([
    ["an unknown group", "viewer"],
    ["an org-qualified admin", "admin:org-123"],
    ["a different case", "Admin"],
    ["with whitespace", " developer"],
    ["empty", ""],
    ["a number", 7],
    ["null", null],
    ["undefined", undefined],
    ["an object", { name: "admin" }],
  ])(
    "rejects %s before any group, membership or session change",
    async (_l, role) => {
      await expect(handler(assignEvent(role))).rejects.toThrow(
        /role must be one of: admin, org-admin, project_manager, architect, developer/,
      );
      expect(writes()).toBe(0);
      // Nothing was read about the target either: the check is the first step
      // after the caller is known to be an admin.
      expect(cognitoMock.commandCalls(AdminGetUserCommand)).toHaveLength(0);
    },
  );

  test("does not echo the rejected role back or into the log", async () => {
    const info = jest.spyOn(console, "info");
    const err = await handler(assignEvent("x".repeat(500))).catch((e) => e);
    expect(String(err.message)).not.toContain("xxxxx");
    expect(JSON.stringify(info.mock.calls)).not.toContain("xxxxx");
  });

  test("a non-admin caller is still refused first, with the admin message", async () => {
    await expect(handler(assignEvent("viewer", "architect"))).rejects.toThrow(
      /Only administrators can assign user roles/,
    );
  });

  test("the accepted set equals the platform role set the role gate and the CDK groups use", () => {
    expect([...PLATFORM_ROLE_NAMES].sort()).toEqual([...PLATFORM_ROLES].sort());
  });
});
