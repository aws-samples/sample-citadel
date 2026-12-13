/**
 * CIT-800: an org-admin must not learn from a refusal whether a target email
 * is an account on the platform. Before the caller's organisation is
 * confirmed, an unknown target, a target without a `sub` attribute, a target
 * with no membership row and a target of another organisation all get the
 * same CrossOrgAccessError ("Access denied"). Only a target of the caller's
 * own organisation reaches the later, more specific refusals. A platform
 * admin keeps the real error.
 */
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.ORGANISATION_TABLE = "test-orgs";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";
process.env.GOVERNANCE_LEDGER_TABLE = "test-governance-ledger";

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn().mockResolvedValue("finding-1"),
}));

jest.mock("../../utils/org-name", () => ({
  ...jest.requireActual("../../utils/org-name"),
  assertOrgNameExists: jest.fn().mockResolvedValue(undefined),
}));

import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
  AdminAddUserToGroupCommand,
  AdminRemoveUserFromGroupCommand,
  AdminSetUserPasswordCommand,
  AdminCreateUserCommand,
  AdminUpdateUserAttributesCommand,
  AdminUserGlobalSignOutCommand,
  ListGroupsCommand,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { writeAuditRow } from "../../utils/governance-ledger-writer";
import { handler } from "../user-management-resolver";

const cognitoMock = mockClient(CognitoIdentityProviderClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);

type ResolverEvent = Parameters<typeof handler>[0];

const ORG_A = "Org A";
const ORG_B = "Org B";

interface FakeUser {
  sub?: string;
  org?: string; // membership row orgName; undefined = no row
  groups: string[];
}
let users: Record<string, FakeUser>;

function caller(
  groups: string[],
  org: string | undefined,
  username: string,
): Pick<ResolverEvent, "identity"> {
  return {
    identity: {
      username,
      sub: `${username}-sub`,
      claims: {
        username,
        sub: `${username}-sub`,
        "cognito:groups": groups,
        ...(org ? { "custom:organization": org } : {}),
      },
    } as unknown as ResolverEvent["identity"],
  };
}
const orgAdmin = () => caller(["org-admin"], ORG_A, "caller-oa");
const platformAdmin = () => caller(["admin"], undefined, "platform-admin");

function ev(
  fieldName: string,
  who: Pick<ResolverEvent, "identity">,
  args: Record<string, unknown>,
): ResolverEvent {
  return {
    info: { fieldName },
    ...who,
    arguments: args as unknown as ResolverEvent["arguments"],
  };
}

const MUTATIONS: Array<[string, (userId: string) => Record<string, unknown>]> =
  [
    ["assignUserRole", (userId) => ({ input: { userId, role: "developer" } })],
    ["removeUserRole", (userId) => ({ userId, role: "developer" })],
    ["adminResendInvitation", (userId) => ({ userId })],
    ["adminResetUserPassword", (userId) => ({ userId })],
  ];

/** What the caller sees when the call is refused. */
async function refusal(
  op: string,
  args: Record<string, unknown>,
  who = orgAdmin(),
): Promise<{ name: string; message: string }> {
  try {
    await handler(ev(op, who, args));
  } catch (err) {
    const e = err as Error;
    return { name: e.name, message: e.message };
  }
  throw new Error("expected the call to be refused");
}

beforeEach(() => {
  cognitoMock.reset();
  dynamoMock.reset();
  (writeAuditRow as jest.Mock).mockClear();
  users = {
    "dev-a": { sub: "sub-dev-a", org: ORG_A, groups: ["developer"] },
    "dev-b": { sub: "sub-dev-b", org: ORG_B, groups: ["developer"] },
    "norow-a": { sub: "sub-norow", org: undefined, groups: ["developer"] },
    "nosub-a": { sub: undefined, org: ORG_A, groups: ["developer"] },
  };
  cognitoMock.on(AdminGetUserCommand).callsFake((input) => {
    const u = users[input.Username];
    if (!u) {
      const err = new Error("User does not exist.");
      err.name = "UserNotFoundException";
      throw err;
    }
    return {
      Username: input.Username,
      UserAttributes: u.sub ? [{ Name: "sub", Value: u.sub }] : [],
    };
  });
  cognitoMock.on(AdminListGroupsForUserCommand).callsFake((input) => ({
    Groups: (users[input.Username]?.groups ?? []).map((GroupName: string) => ({
      GroupName,
    })),
  }));
  cognitoMock.on(ListGroupsCommand).resolves({
    Groups: [
      "admin",
      "org-admin",
      "project_manager",
      "architect",
      "developer",
    ].map((GroupName) => ({ GroupName })),
  });
  cognitoMock.on(ListUsersCommand).resolves({ Users: [] });
  cognitoMock.on(AdminAddUserToGroupCommand).resolves({});
  cognitoMock.on(AdminRemoveUserFromGroupCommand).resolves({});
  cognitoMock.on(AdminSetUserPasswordCommand).resolves({});
  cognitoMock.on(AdminCreateUserCommand).resolves({});
  cognitoMock.on(AdminUpdateUserAttributesCommand).resolves({});
  cognitoMock.on(AdminUserGlobalSignOutCommand).resolves({});
  dynamoMock.on(GetCommand).callsFake((input) => {
    const u = Object.values(users).find((x) => x.sub === input.Key?.sub);
    return u?.org ? { Item: { sub: u.sub, orgName: u.org } } : {};
  });
  dynamoMock.on(PutCommand).resolves({});
  dynamoMock.on(UpdateCommand).resolves({});
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "info").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("org-admin target existence oracle (CIT-800)", () => {
  describe.each(MUTATIONS)("%s", (op, argsFor) => {
    test.each([
      ["an unknown user", "ghost@example.test"],
      ["a user with no sub attribute", "nosub-a"],
      ["a user with no membership row", "norow-a"],
    ])(
      "refuses %s with the same error as a user of another organisation",
      async (_label, userId) => {
        const foreign = await refusal(op, argsFor("dev-b"));
        const got = await refusal(op, argsFor(userId));
        expect(foreign).toEqual({
          name: "CrossOrgAccessError",
          message: "Access denied",
        });
        expect(got).toEqual(foreign);
      },
    );

    test("an unknown target changes nothing", async () => {
      await refusal(op, argsFor("ghost@example.test"));
      const writes = cognitoMock
        .calls()
        .map((c) => c.args[0].constructor.name)
        .filter(
          (n) => n !== "AdminGetUserCommand" && n !== "ListGroupsCommand",
        );
      expect(writes).toEqual([]);
      expect(
        dynamoMock
          .calls()
          .map((c) => c.args[0].constructor.name)
          .filter((n) => n !== "GetCommand"),
      ).toEqual([]);
      expect(writeAuditRow).not.toHaveBeenCalled();
    });
  });

  test.each(["assignUserRole", "removeUserRole"])(
    "%s: a platform admin still gets the real not-found error",
    async (op) => {
      const argsFor = MUTATIONS.find(([name]) => name === op)![1];
      const got = await refusal(
        op,
        argsFor("ghost@example.test"),
        platformAdmin(),
      );
      expect(got.name).not.toBe("CrossOrgAccessError");
      expect(got.message).toMatch(/does not exist|not found/i);
    },
  );

  test("a target of the caller's own organisation is still administered", async () => {
    const out = (await handler(
      ev("adminResetUserPassword", orgAdmin(), { userId: "dev-a" }),
    )) as { success: boolean };
    expect(out.success).toBe(true);
  });
});
