/**
 * CIT-855: listUsers and getUser decide whether a user is in the caller's
 * organisation from the target's UserOrgMembership row (the same source the
 * org-admin paths use), never from the `custom:organization` display
 * attribute, and return `organization` from the row.
 *
 * A user with no row is in no organisation: only a platform admin sees it.
 * The seeded platform admin (attribute `Default`, no row) and a user left
 * half-moved by assignUserRole (row names the new org, attribute the old one)
 * are the two cases where row and attribute disagree.
 */
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.ORGANISATION_TABLE = "test-orgs";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";

import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { handler } from "../user-management-resolver";

const cognitoMock = mockClient(CognitoIdentityProviderClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);

type ResolverEvent = Parameters<typeof handler>[0];

const DEFAULT_ORG = "Default";
const ORG_A = "Org A";
const ORG_B = "Org B";

interface FakeUser {
  sub: string;
  attrOrg: string; // custom:organization display attribute
  rowOrg?: string; // UserOrgMembership.orgName; undefined = no row
}

const FAKE: Record<string, FakeUser> = {
  // Seeded platform admin: attribute Default, no membership row.
  "platform-admin": { sub: "sub-pa", attrOrg: DEFAULT_ORG },
  "dev-default": { sub: "sub-dd", attrOrg: DEFAULT_ORG, rowOrg: DEFAULT_ORG },
  // Half-moved: row names B, attribute still names A.
  "moved-a-to-b": { sub: "sub-mv", attrOrg: ORG_A, rowOrg: ORG_B },
  "dev-a": { sub: "sub-da", attrOrg: ORG_A, rowOrg: ORG_A },
};

function attrs(name: string, u: FakeUser) {
  return [
    { Name: "sub", Value: u.sub },
    { Name: "email", Value: `${name}@example.com` },
    { Name: "given_name", Value: "First" },
    { Name: "family_name", Value: "Last" },
    { Name: "custom:organization", Value: u.attrOrg },
  ];
}

function caller(
  groups: string[],
  org: string | undefined,
  username: string,
): ResolverEvent["identity"] {
  return {
    username,
    sub: `${username}-sub`,
    claims: {
      username,
      sub: `${username}-sub`,
      "cognito:groups": groups,
      ...(org ? { "custom:organization": org } : {}),
    },
  } as unknown as ResolverEvent["identity"];
}

function ev(
  fieldName: string,
  identity: ResolverEvent["identity"],
  args: Record<string, unknown> = {},
): ResolverEvent {
  return {
    info: { fieldName },
    identity,
    arguments: args as unknown as ResolverEvent["arguments"],
  };
}

interface Listed {
  userId: string;
  organization?: string;
}

beforeEach(() => {
  cognitoMock.reset();
  dynamoMock.reset();
  cognitoMock.on(ListUsersCommand).resolves({
    Users: Object.entries(FAKE).map(([name, u]) => ({
      Username: name,
      Attributes: attrs(name, u),
      UserStatus: "CONFIRMED",
      Enabled: true,
      UserCreateDate: new Date("2024-01-01T00:00:00Z"),
    })),
  });
  cognitoMock.on(AdminGetUserCommand).callsFake((input) => {
    const u = FAKE[input.Username];
    if (!u) {
      const err = new Error("User does not exist.");
      err.name = "UserNotFoundException";
      throw err;
    }
    return {
      Username: input.Username,
      UserAttributes: attrs(input.Username, u),
      UserStatus: "CONFIRMED",
      Enabled: true,
      UserCreateDate: new Date("2024-01-01T00:00:00Z"),
    };
  });
  cognitoMock
    .on(AdminListGroupsForUserCommand)
    .resolves({ Groups: [{ GroupName: "developer" }] });
  dynamoMock.on(GetCommand).callsFake((input) => {
    const row = Object.values(FAKE).find((u) => u.sub === input.Key.sub);
    return row?.rowOrg
      ? { Item: { sub: row.sub, orgName: row.rowOrg } }
      : { Item: undefined };
  });
});

async function list(identity: ResolverEvent["identity"]): Promise<Listed[]> {
  return (await handler(ev("listUsers", identity))) as Listed[];
}

describe("CIT-855 listUsers decides tenancy from the membership row", () => {
  it("does not list the seeded platform admin (attribute Default, no row) to a Default developer", async () => {
    const ids = (await list(caller(["developer"], DEFAULT_ORG, "x"))).map(
      (u) => u.userId,
    );
    expect(ids).not.toContain("platform-admin");
    expect(ids).toContain("dev-default");
  });

  it("lists a half-moved user (row B, attribute A) to B and not to A", async () => {
    const forB = (await list(caller(["developer"], ORG_B, "x"))).map(
      (u) => u.userId,
    );
    const forA = (await list(caller(["developer"], ORG_A, "x"))).map(
      (u) => u.userId,
    );
    expect(forB).toEqual(["moved-a-to-b"]);
    expect(forA).toEqual(["dev-a"]);
  });

  it("returns organization from the row, not the attribute", async () => {
    const moved = (await list(caller(["developer"], ORG_B, "x")))[0];
    expect(moved.organization).toBe(ORG_B);
  });

  it("shows a platform admin every user, with the row's organization (undefined with no row)", async () => {
    const all = await list(caller(["admin"], undefined, "root"));
    expect(all.map((u) => u.userId).sort()).toEqual(Object.keys(FAKE).sort());
    const byId = Object.fromEntries(all.map((u) => [u.userId, u.organization]));
    expect(byId["platform-admin"]).toBeUndefined();
    expect(byId["moved-a-to-b"]).toBe(ORG_B);
  });

  it("fails closed when the membership table is not configured", async () => {
    const saved = process.env.USER_ORG_MEMBERSHIP_TABLE;
    delete process.env.USER_ORG_MEMBERSHIP_TABLE;
    try {
      await jest.isolateModulesAsync(async () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const cog = require("@aws-sdk/client-cognito-identity-provider");
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { mockClient: mc } = require("aws-sdk-client-mock");
        mc(cog.CognitoIdentityProviderClient)
          .on(cog.ListUsersCommand)
          .resolves({
            Users: [
              { Username: "dev-a", Attributes: attrs("dev-a", FAKE["dev-a"]) },
            ],
          });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { handler: h } = require("../user-management-resolver");
        await expect(
          h(ev("listUsers", caller(["developer"], ORG_A, "x"))),
        ).rejects.toThrow(/USER_ORG_MEMBERSHIP_TABLE/);
      });
    } finally {
      process.env.USER_ORG_MEMBERSHIP_TABLE = saved;
    }
  });
});

describe("CIT-855 getUser decides tenancy from the membership row", () => {
  const get = (identity: ResolverEvent["identity"], userId: string) =>
    handler(ev("getUser", identity, { userId })) as Promise<Listed>;

  it("refuses a Default developer the seeded platform admin (no row)", async () => {
    await expect(
      get(caller(["developer"], DEFAULT_ORG, "x"), "platform-admin"),
    ).rejects.toThrow("User not found or not accessible");
  });

  it("refuses org A the half-moved user and gives it to org B", async () => {
    await expect(
      get(caller(["developer"], ORG_A, "x"), "moved-a-to-b"),
    ).rejects.toThrow("User not found or not accessible");
    const u = await get(caller(["developer"], ORG_B, "x"), "moved-a-to-b");
    expect(u.organization).toBe(ORG_B);
  });

  it("lets a platform admin read any user, organization from the row", async () => {
    const u = await get(caller(["admin"], undefined, "root"), "platform-admin");
    expect(u.userId).toBe("platform-admin");
    expect(u.organization).toBeUndefined();
  });

  it("still lets a caller read their own profile", async () => {
    const u = await get(caller(["developer"], ORG_A, "dev-a"), "dev-a");
    expect(u.userId).toBe("dev-a");
    expect(u.organization).toBe(ORG_A);
  });
});
