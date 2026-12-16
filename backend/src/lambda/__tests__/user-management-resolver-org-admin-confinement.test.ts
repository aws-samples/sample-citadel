/**
 * Org-admin confinement for user-management-resolver.ts (CIT-567 slice 2,
 * RR-08, docs/adr/0003-org-admin-tier.md).
 *
 * An `org-admin` administers users of ONE organisation, the one named by its
 * membership-derived `custom:organization` claim. The target's organisation is
 * read from the TARGET's UserOrgMembership row, never from client input. For
 * every mutation this file proves, per case:
 *  - own organisation: allowed;
 *  - another organisation, or a target with no membership row: refused;
 *  - a target that holds `admin` or `org-admin`: refused;
 *  - granting or removing `admin` / `org-admin`: refused;
 *  - self role change (self-grant, self-demotion, last org-admin): refused;
 *  - moving a user to another organisation: refused;
 *  - the platform admin is unchanged;
 *  - on every refusal NOTHING was written: every Cognito call is a read, every
 *    DynamoDB call is a Get, and the audit-row writer was not called.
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
  ScanCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { writeAuditRow } from "../../utils/governance-ledger-writer";
import { handler } from "../user-management-resolver";

const cognitoMock = mockClient(CognitoIdentityProviderClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);

type ResolverEvent = Parameters<typeof handler>[0];

interface FakeUser {
  sub: string;
  org?: string; // the membership row's orgName; undefined = no row
  attrOrg?: string; // the display attribute (may disagree with the row)
  groups: string[];
}

/** username -> user. Rebuilt in beforeEach. */
let users: Record<string, FakeUser>;

const ORG_A = "Org A";
const ORG_B = "Org B";

function caller(
  groups: string[],
  org: string | undefined = ORG_A,
  username = "caller-oa",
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

const READ_COGNITO = new Set([
  "AdminGetUserCommand",
  "AdminListGroupsForUserCommand",
  "ListGroupsCommand",
  "ListUsersCommand",
]);

/** Every Cognito call so far is a read, every DynamoDB call is a Get. */
function expectZeroWrites(): void {
  const cognitoWrites = cognitoMock
    .calls()
    .map((c) => c.args[0].constructor.name)
    .filter((n) => !READ_COGNITO.has(n));
  expect(cognitoWrites).toEqual([]);
  const dynamoWrites = dynamoMock
    .calls()
    .map((c) => c.args[0].constructor.name)
    .filter((n) => n !== "GetCommand");
  expect(dynamoWrites).toEqual([]);
  expect(writeAuditRow).not.toHaveBeenCalled();
}

beforeEach(() => {
  cognitoMock.reset();
  dynamoMock.reset();
  (writeAuditRow as jest.Mock).mockClear();
  users = {
    "dev-a": {
      sub: "sub-dev-a",
      org: ORG_A,
      attrOrg: ORG_A,
      groups: ["developer"],
    },
    "dev-b": {
      sub: "sub-dev-b",
      org: ORG_B,
      attrOrg: ORG_B,
      groups: ["developer"],
    },
    "arch-a": {
      sub: "sub-arch-a",
      org: ORG_A,
      attrOrg: ORG_A,
      groups: ["architect"],
    },
    "admin-a": {
      sub: "sub-admin-a",
      org: ORG_A,
      attrOrg: ORG_A,
      groups: ["admin"],
    },
    "oa-peer": {
      sub: "sub-oa-peer",
      org: ORG_A,
      attrOrg: ORG_A,
      groups: ["org-admin"],
    },
    "caller-oa": {
      sub: "caller-oa-sub",
      org: ORG_A,
      attrOrg: ORG_A,
      groups: ["org-admin"],
    },
    "norow-a": {
      sub: "sub-norow",
      org: undefined,
      attrOrg: ORG_A,
      groups: ["developer"],
    },
    // The attribute says Org A, the authoritative row says Org B.
    mismatch: {
      sub: "sub-mismatch",
      org: ORG_B,
      attrOrg: ORG_A,
      groups: ["developer"],
    },
  };

  cognitoMock.on(AdminGetUserCommand).callsFake((input) => {
    const u = users[input.Username];
    if (!u) {
      const err = new Error("not found");
      err.name = "UserNotFoundException";
      throw err;
    }
    return {
      Username: input.Username,
      UserAttributes: [
        { Name: "sub", Value: u.sub },
        ...(u.attrOrg
          ? [{ Name: "custom:organization", Value: u.attrOrg }]
          : []),
      ],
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

const orgAdmin = () => caller(["org-admin"]);
const platformAdmin = () => caller(["admin"], undefined, "platform-admin");

describe("assignUserRole — org-admin confinement", () => {
  test.each(["developer", "architect", "project_manager"])(
    "allows an org-admin to assign %s to a user of its own organisation",
    async (role) => {
      const out = (await handler(
        ev("assignUserRole", orgAdmin(), {
          input: { userId: "dev-a", role },
        }),
      )) as { success: boolean };
      expect(out.success).toBe(true);
      expect(cognitoMock.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(
        1,
      );
      // the membership row carries the role (so LiveRoleDivergence covers it)
      const update = dynamoMock.commandCalls(UpdateCommand)[0].args[0].input;
      expect(update.ExpressionAttributeValues?.[":role"]).toBe(role);
    },
  );

  test("allows assigning with `organization` equal to its own organisation (no move)", async () => {
    const out = (await handler(
      ev("assignUserRole", orgAdmin(), {
        input: { userId: "dev-a", role: "architect", organization: ORG_A },
      }),
    )) as { success: boolean };
    expect(out.success).toBe(true);
    const put = dynamoMock.commandCalls(PutCommand)[0].args[0].input;
    expect((put.Item as Record<string, unknown>).orgName).toBe(ORG_A);
  });

  test("files the audit row under the caller's own organisation", async () => {
    await handler(
      ev("assignUserRole", orgAdmin(), {
        input: { userId: "dev-a", role: "architect" },
      }),
    );
    expect(writeAuditRow).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG_A }),
    );
  });

  test.each([
    ["a user of another organisation", "dev-b", "developer", undefined],
    ["a user with no membership row", "norow-a", "developer", undefined],
    [
      "a user whose attribute says own org but whose row says another (the row wins)",
      "mismatch",
      "developer",
      undefined,
    ],
    ["a target that holds admin", "admin-a", "developer", undefined],
    ["a target that holds org-admin", "oa-peer", "developer", undefined],
    ["the admin role (to a own-org user)", "dev-a", "admin", undefined],
    [
      "the org-admin role (to an own-org user)",
      "dev-a",
      "org-admin",
      undefined,
    ],
    [
      "a move of an own-org user to another organisation",
      "dev-a",
      "developer",
      ORG_B,
    ],
    [
      "a pull of another organisation's user into its own",
      "dev-b",
      "developer",
      ORG_A,
    ],
  ])(
    "refuses %s with zero writes",
    async (_label, userId, role, organization) => {
      await expect(
        handler(
          ev("assignUserRole", orgAdmin(), {
            input: { userId, role, ...(organization ? { organization } : {}) },
          }),
        ),
      ).rejects.toThrow();
      expectZeroWrites();
    },
  );

  test.each(["admin", "org-admin", "developer"])(
    "refuses self-assignment of %s with zero writes",
    async (role) => {
      await expect(
        handler(
          ev("assignUserRole", orgAdmin(), {
            input: { userId: "caller-oa", role },
          }),
        ),
      ).rejects.toThrow(/own role/);
      expectZeroWrites();
    },
  );

  test("refuses an org-admin whose token carries no organisation, with zero writes", async () => {
    await expect(
      handler(
        ev("assignUserRole", caller(["org-admin"], ""), {
          input: { userId: "dev-a", role: "developer" },
        }),
      ),
    ).rejects.toThrow(/organization/);
    expectZeroWrites();
  });

  test.each(["developer", "architect", "project_manager"])(
    "still refuses a non-admin %s caller first, with the admin message and zero writes",
    async (group) => {
      await expect(
        handler(
          ev("assignUserRole", caller([group]), {
            input: { userId: "dev-a", role: "developer" },
          }),
        ),
      ).rejects.toThrow(/Only administrators can assign user roles/);
      expectZeroWrites();
    },
  );

  test("platform admin is unchanged: may grant admin and org-admin, and move a user across organisations", async () => {
    for (const input of [
      { userId: "dev-a", role: "admin" },
      { userId: "dev-a", role: "org-admin", organization: ORG_A },
      { userId: "dev-b", role: "developer", organization: ORG_A },
      { userId: "admin-a", role: "developer", organization: ORG_A },
    ]) {
      cognitoMock.resetHistory();
      const out = (await handler(
        ev("assignUserRole", platformAdmin(), { input }),
      )) as { success: boolean };
      expect(out.success).toBe(true);
    }
  });

  test("platform admin assignment does not read the membership row (behaviour unchanged)", async () => {
    await handler(
      ev("assignUserRole", platformAdmin(), {
        input: { userId: "dev-a", role: "architect", organization: ORG_A },
      }),
    );
    expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
  });
});

describe("removeUserRole — org-admin confinement", () => {
  test("allows an org-admin to remove a role below org-admin from an own-org user", async () => {
    const out = (await handler(
      ev("removeUserRole", orgAdmin(), { userId: "dev-a", role: "developer" }),
    )) as { success: boolean };
    expect(out.success).toBe(true);
    expect(
      cognitoMock.commandCalls(AdminRemoveUserFromGroupCommand),
    ).toHaveLength(1);
  });

  test.each([
    ["another organisation's user", "dev-b", "developer"],
    ["a user with no membership row", "norow-a", "developer"],
    ["a user whose row says another organisation", "mismatch", "developer"],
    ["a target that holds admin", "admin-a", "developer"],
    ["a target that holds org-admin", "oa-peer", "developer"],
    ["the admin role", "dev-a", "admin"],
    ["the org-admin role", "dev-a", "org-admin"],
    ["an unknown role name", "dev-a", "viewer"],
    ["an org-qualified admin name", "dev-a", "admin:Org A"],
  ])(
    "refuses removal affecting %s with zero writes",
    async (_l, userId, role) => {
      await expect(
        handler(ev("removeUserRole", orgAdmin(), { userId, role })),
      ).rejects.toThrow();
      expectZeroWrites();
    },
  );

  test("refuses removing the last org-admin of the organisation (itself) with zero writes", async () => {
    await expect(
      handler(
        ev("removeUserRole", orgAdmin(), {
          userId: "caller-oa",
          role: "org-admin",
        }),
      ),
    ).rejects.toThrow();
    expectZeroWrites();
    expect(users["caller-oa"].groups).toEqual(["org-admin"]);
  });

  test("refuses removing another org-admin (peer) with zero writes", async () => {
    await expect(
      handler(
        ev("removeUserRole", orgAdmin(), {
          userId: "oa-peer",
          role: "org-admin",
        }),
      ),
    ).rejects.toThrow();
    expectZeroWrites();
  });

  test("refuses a non-admin caller with the admin message and zero writes", async () => {
    await expect(
      handler(
        ev("removeUserRole", caller(["architect"]), {
          userId: "dev-a",
          role: "developer",
        }),
      ),
    ).rejects.toThrow(/Only administrators can remove user roles/);
    expectZeroWrites();
  });

  test("platform admin is unchanged: may remove admin from any user in any organisation", async () => {
    for (const [userId, role] of [
      ["admin-a", "admin"],
      ["dev-b", "developer"],
      ["oa-peer", "org-admin"],
    ]) {
      const out = (await handler(
        ev("removeUserRole", platformAdmin(), { userId, role }),
      )) as { success: boolean };
      expect(out.success).toBe(true);
    }
  });
});

describe("adminResetUserPassword / adminResendInvitation — org-admin confinement", () => {
  const OPS: Array<[string, typeof AdminSetUserPasswordCommand]> = [
    ["adminResetUserPassword", AdminSetUserPasswordCommand],
    ["adminResendInvitation", AdminSetUserPasswordCommand],
  ];

  test.each(OPS)("%s: allowed for an own-org non-admin user", async (op) => {
    const out = (await handler(ev(op, orgAdmin(), { userId: "dev-a" }))) as {
      success: boolean;
    };
    expect(out.success).toBe(true);
    expect(cognitoMock.commandCalls(AdminSetUserPasswordCommand)).toHaveLength(
      1,
    );
  });

  test.each(OPS)(
    "%s: refused (throws, not a success:false body) for another organisation's user, with zero writes",
    async (op) => {
      await expect(
        handler(ev(op, orgAdmin(), { userId: "dev-b" })),
      ).rejects.toThrow();
      expectZeroWrites();
    },
  );

  test.each(OPS)(
    "%s: refused for a user with no membership row, with zero writes",
    async (op) => {
      await expect(
        handler(ev(op, orgAdmin(), { userId: "norow-a" })),
      ).rejects.toThrow();
      expectZeroWrites();
    },
  );

  test.each(OPS)(
    "%s: refused for an admin target and for an org-admin target, with zero writes",
    async (op) => {
      for (const userId of ["admin-a", "oa-peer"]) {
        await expect(handler(ev(op, orgAdmin(), { userId }))).rejects.toThrow();
      }
      expectZeroWrites();
    },
  );

  test.each(OPS)(
    "%s: platform admin unchanged, any organisation, any target",
    async (op) => {
      for (const userId of ["dev-b", "admin-a", "oa-peer"]) {
        const out = (await handler(ev(op, platformAdmin(), { userId }))) as {
          success: boolean;
        };
        expect(out.success).toBe(true);
      }
      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
    },
  );

  test.each(OPS)(
    "%s: a non-admin caller is refused with zero writes",
    async (op) => {
      await expect(
        handler(ev(op, caller(["developer"]), { userId: "dev-a" })),
      ).rejects.toThrow(/Only administrators/);
      expectZeroWrites();
    },
  );
});

describe("adminCreateUser — org-admin confinement", () => {
  const input = (organization: string) => ({
    email: "new.user@example.com",
    givenName: "New",
    familyName: "User",
    organization,
  });

  test("allows creating a user in the org-admin's own organisation", async () => {
    cognitoMock.on(AdminGetUserCommand).callsFake(() => ({
      Username: "new.user@example.com",
      UserAttributes: [{ Name: "sub", Value: "sub-new" }],
    }));
    const out = (await handler(
      ev("adminCreateUser", orgAdmin(), { input: input(ORG_A) }),
    )) as { success: boolean };
    expect(out.success).toBe(true);
    const put = dynamoMock.commandCalls(PutCommand)[0].args[0].input;
    expect((put.Item as Record<string, unknown>).orgName).toBe(ORG_A);
  });

  test("refuses creating a user in another organisation, with zero writes", async () => {
    await expect(
      handler(ev("adminCreateUser", orgAdmin(), { input: input(ORG_B) })),
    ).rejects.toThrow(/own organisation/);
    expectZeroWrites();
  });

  test("refuses a non-admin caller, with zero writes", async () => {
    await expect(
      handler(
        ev("adminCreateUser", caller(["architect"]), { input: input(ORG_A) }),
      ),
    ).rejects.toThrow(/Only administrators can create users/);
    expectZeroWrites();
  });

  test("platform admin is unchanged: may create a user in any organisation", async () => {
    cognitoMock.on(AdminGetUserCommand).callsFake(() => ({
      Username: "new.user@example.com",
      UserAttributes: [{ Name: "sub", Value: "sub-new" }],
    }));
    const out = (await handler(
      ev("adminCreateUser", platformAdmin(), { input: input(ORG_B) }),
    )) as { success: boolean };
    expect(out.success).toBe(true);
  });
});

describe("listUsers / getUser — org-admin sees only its own organisation", () => {
  test("listUsers filters to the org-admin's organisation", async () => {
    cognitoMock.on(ListUsersCommand).resolves({
      Users: [
        ["dev-a", ORG_A],
        ["dev-b", ORG_B],
      ].map(([Username, org]) => ({
        Username,
        Attributes: [
          { Name: "sub", Value: `sub-${Username}` },
          { Name: "custom:organization", Value: org },
        ],
      })),
    });
    const out = (await handler(ev("listUsers", orgAdmin(), {}))) as Array<{
      userId: string;
    }>;
    expect(out.map((u) => u.userId)).toEqual(["dev-a"]);
  });

  test("getUser refuses another organisation's user", async () => {
    await expect(
      handler(ev("getUser", orgAdmin(), { userId: "dev-b" })),
    ).rejects.toThrow(/not found or not accessible/);
  });
});

describe("listOrganizations — org-admin sees only its own organisation, without governance fields", () => {
  const rows = [
    {
      orgId: "id-a",
      name: ORG_A,
      createdAt: "2026-01-01T00:00:00Z",
      enforcementMode: "strict",
      trustedCrossAccountIds: ["111111111111"],
      trustedCrossAccountRoleArns: ["arn:aws:iam::111111111111:role/x"],
    },
    {
      orgId: "id-b",
      name: ORG_B,
      createdAt: "2026-01-01T00:00:00Z",
      enforcementMode: "shadow",
    },
  ];

  test("an org-admin gets its own organisation, with the platform-only governance fields null", async () => {
    dynamoMock.on(ScanCommand).resolves({ Items: rows });
    const out = (await handler(
      ev("listOrganizations", orgAdmin(), {}),
    )) as Array<Record<string, unknown>>;
    expect(out.map((o) => o.name)).toEqual([ORG_A]);
    expect(out[0].enforcementMode).toBeNull();
    expect(out[0].trustedCrossAccountIds).toBeNull();
    expect(out[0].trustedCrossAccountRoleArns).toBeNull();
  });

  test("a platform admin still gets every organisation", async () => {
    dynamoMock.on(ScanCommand).resolves({ Items: rows });
    const out = (await handler(
      ev("listOrganizations", platformAdmin(), {}),
    )) as Array<Record<string, unknown>>;
    expect(out.map((o) => o.name)).toEqual([ORG_A, ORG_B]);
  });
});
