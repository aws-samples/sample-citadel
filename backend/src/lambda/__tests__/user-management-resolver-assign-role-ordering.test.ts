/**
 * user-management-resolver-assign-role-ordering.test.ts — CIT-568.
 *
 * assignUserRole used to remove the user from EVERY Cognito group, add the new
 * one and only then write the membership row. A failure between the calls left
 * the user with no group, or with the new role under the old organisation, and
 * an unknown role name failed after the user had already been removed from
 * every group. It also wrote no audit row.
 *
 * Contract under test:
 *   - the role (and organisation) is validated before any write;
 *   - an audit row (scope `user-role-assignment`) is written before the first
 *     write and aborts the mutation when it cannot be written;
 *   - order: membership row, add the new group, remove the other groups,
 *     organisation attribute mirror, session revocation;
 *   - a user who held a group is NEVER left without one, whichever call fails;
 *   - a failure after the membership write names the step and what is still
 *     to do; a failed add rolls the membership row back; sessions are revoked
 *     whenever a Cognito group changed;
 *   - repeating the call finishes the job (idempotent).
 */
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.ORGANISATION_TABLE = "test-orgs";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";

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

jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: jest.fn(),
}));

import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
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
import {
  writeAuditRow,
  LedgerWriteError,
} from "../../utils/governance-ledger-writer";
import { handler } from "../user-management-resolver";

const cognitoMock = mockClient(CognitoIdentityProviderClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);
const auditMock = writeAuditRow as jest.MockedFunction<typeof writeAuditRow>;

type ResolverEvent = Parameters<typeof handler>[0];

const TARGET_SUB = "11111111-2222-3333-4444-555555555555";
const POOL_GROUPS = ["admin", "developer", "architect", "viewer"];

function assignEvent(role: string, organization?: string): ResolverEvent {
  return {
    info: { fieldName: "assignUserRole" },
    identity: {
      username: "admin-user",
      claims: { "cognito:groups": ["admin"] },
    },
    arguments: {
      input: {
        userId: "target-user",
        role,
        ...(organization ? { organization } : {}),
      },
    } as ResolverEvent["arguments"],
  };
}

/** Mutating calls, in the order the resolver issues them. */
let order: string[];
/** The target's Cognito groups as the fake pool holds them. */
let groups: Set<string>;
/** Fails the Nth mutating call (1-based) of the named kind. */
let failOn: { step: string; error: Error } | undefined;

function maybeFail(step: string) {
  order.push(step);
  if (failOn && failOn.step === step) {
    const { error } = failOn;
    failOn = undefined;
    throw error;
  }
}

function setUp(opts: {
  previousGroups?: string[];
  previousOrg?: string;
}): void {
  groups = new Set(opts.previousGroups ?? ["admin"]);
  const attrs = [{ Name: "sub", Value: TARGET_SUB }];
  if (opts.previousOrg)
    attrs.push({ Name: "custom:organization", Value: opts.previousOrg });
  cognitoMock
    .on(AdminGetUserCommand, { Username: "target-user" })
    .resolves({ Username: "target-user", UserAttributes: attrs });
  cognitoMock
    .on(AdminListGroupsForUserCommand, { Username: "target-user" })
    .callsFake(() => ({
      Groups: [...groups].map((GroupName) => ({ GroupName })),
    }));
}

beforeEach(() => {
  cognitoMock.reset();
  dynamoMock.reset();
  auditMock.mockReset();
  auditMock.mockImplementation(async () => {
    order.push("audit");
    return "finding-1";
  });
  order = [];
  failOn = undefined;
  jest.spyOn(console, "error").mockImplementation(() => undefined);

  cognitoMock.on(ListGroupsCommand).resolves({
    Groups: POOL_GROUPS.map((GroupName) => ({ GroupName })),
  });
  cognitoMock.on(AdminAddUserToGroupCommand).callsFake((input) => {
    maybeFail("add-group");
    groups.add(input.GroupName);
    return {};
  });
  cognitoMock.on(AdminRemoveUserFromGroupCommand).callsFake((input) => {
    maybeFail("remove-group");
    groups.delete(input.GroupName);
    return {};
  });
  cognitoMock.on(AdminUpdateUserAttributesCommand).callsFake(() => {
    maybeFail("org-attribute");
    return {};
  });
  cognitoMock.on(AdminUserGlobalSignOutCommand).callsFake(() => {
    maybeFail("sign-out");
    return {};
  });
  dynamoMock.on(PutCommand).callsFake(() => {
    maybeFail("membership-put");
    return {};
  });
  dynamoMock.on(UpdateCommand).callsFake((input) => {
    const expr = String(input.UpdateExpression);
    maybeFail(/#role/.test(expr) ? "membership-role" : "watermark");
    return {};
  });
});

describe("assignUserRole — validation happens before any write", () => {
  test("an unknown role is refused, with no write, audit row or group change", async () => {
    setUp({ previousOrg: "Acme" });

    await expect(handler(assignEvent("not-a-group", "Acme"))).rejects.toThrow(
      /unknown role|not-a-group|role must be one of/i,
    );

    expect(order).toEqual([]);
    expect(groups).toEqual(new Set(["admin"]));
  });

  test.each([[""], ["   "]])("a blank role %p is refused", async (role) => {
    setUp({ previousOrg: "Acme" });

    await expect(handler(assignEvent(role, "Acme"))).rejects.toThrow(/role/i);

    expect(order).toEqual([]);
  });

  test("a target with no organisation and none supplied is refused before any write", async () => {
    setUp({});

    await expect(handler(assignEvent("developer"))).rejects.toThrow(
      /organi[sz]ation/i,
    );

    expect(order).toEqual([]);
  });
});

describe("assignUserRole — audit row", () => {
  test("is written once, before the first write, with tenant and actor", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Old Org" });

    await handler(assignEvent("developer", "New Org"));

    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe("audit");
    const row = auditMock.mock.calls[0][0];
    expect(row.scope).toBe("user-role-assignment");
    expect(row.decision).toBe("permit");
    expect(row.orgId).toBe("New Org");
    expect(row.decidedBy).toBe("admin-user");
    expect(row.targetAgent).toBe(TARGET_SUB);
    expect(row.reason).toMatch(/viewer/);
    expect(row.reason).toMatch(/developer/);
    expect(row.reason).toMatch(/Old Org/);
    expect(row.reason).toMatch(/New Org/);
  });

  test("without an organisation input the row is filed under the target's current one", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Old Org" });

    await handler(assignEvent("developer"));

    expect(auditMock.mock.calls[0][0].orgId).toBe("Old Org");
  });

  test("a failed audit write aborts the mutation before any change", async () => {
    setUp({ previousOrg: "Acme" });
    auditMock.mockRejectedValueOnce(new LedgerWriteError("ledger down"));

    await expect(handler(assignEvent("developer", "Acme"))).rejects.toThrow(
      /ledger down/,
    );

    expect(order).toEqual([]);
    expect(groups).toEqual(new Set(["admin"]));
  });
});

describe("assignUserRole — order of writes", () => {
  test("with an organisation: membership, add group, remove old groups, attribute, sign-out", async () => {
    setUp({ previousGroups: ["viewer", "architect"], previousOrg: "Old Org" });

    const result = (await handler(assignEvent("developer", "New Org"))) as {
      success: boolean;
    };

    expect(result.success).toBe(true);
    const mutating = order.filter((s) => s !== "audit");
    expect(mutating.slice(0, 2)).toEqual(["membership-put", "add-group"]);
    expect(mutating.slice(2, 4)).toEqual(["remove-group", "remove-group"]);
    expect(mutating[4]).toBe("org-attribute");
    expect(mutating[mutating.length - 1]).toBe("sign-out");
    expect(groups).toEqual(new Set(["developer"]));
  });

  test("without an organisation: role stamp, add group, remove old groups, then revoke", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Acme" });

    await handler(assignEvent("developer"));

    const mutating = order.filter((s) => s !== "audit");
    expect(mutating.slice(0, 3)).toEqual([
      "membership-role",
      "add-group",
      "remove-group",
    ]);
    expect(mutating.indexOf("watermark")).toBeGreaterThan(
      mutating.indexOf("remove-group"),
    );
    expect(mutating[mutating.length - 1]).toBe("sign-out");
  });

  test("the membership row carries the new role and organisation", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Old Org" });

    await handler(assignEvent("developer", "New Org"));

    const put = dynamoMock.commandCalls(PutCommand)[0].args[0].input;
    expect(put.Item).toMatchObject({
      sub: TARGET_SUB,
      orgName: "New Org",
      role: "developer",
      updatedBy: "admin-user",
    });
  });

  test("a group the user already holds for the new role is not removed", async () => {
    setUp({ previousGroups: ["developer", "viewer"], previousOrg: "Acme" });

    await handler(assignEvent("developer"));

    const removed = cognitoMock
      .commandCalls(AdminRemoveUserFromGroupCommand)
      .map((c) => c.args[0].input.GroupName);
    expect(removed).toEqual(["viewer"]);
    expect(groups).toEqual(new Set(["developer"]));
  });
});

describe("assignUserRole — a user is never left without a group", () => {
  const steps: Array<[string, string]> = [
    ["membership-put", "Acme"],
    ["add-group", "Acme"],
    ["remove-group", "Acme"],
    ["org-attribute", "Acme"],
    ["sign-out", "Acme"],
  ];

  test.each(steps)(
    "a failure of %s leaves the user holding at least one group",
    async (step, org) => {
      setUp({
        previousGroups: ["viewer", "architect"],
        previousOrg: "Old Org",
      });
      failOn = { step, error: new Error(`boom at ${step}`) };

      await expect(handler(assignEvent("developer", org))).rejects.toThrow();

      expect(groups.size).toBeGreaterThan(0);
    },
  );

  test.each([
    ["membership-role"],
    ["add-group"],
    ["remove-group"],
    ["watermark"],
    ["sign-out"],
  ])(
    "no-organisation path: a failure of %s leaves the user holding a group",
    async (step) => {
      setUp({ previousGroups: ["viewer"], previousOrg: "Acme" });
      failOn = { step, error: new Error(`boom at ${step}`) };

      await expect(handler(assignEvent("developer"))).rejects.toThrow();

      expect(groups.size).toBeGreaterThan(0);
    },
  );
});

describe("assignUserRole — partial completion is reported", () => {
  test("a failed membership write changes nothing and revokes nothing", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Old Org" });
    failOn = { step: "membership-put", error: new Error("ddb down") };

    await expect(handler(assignEvent("developer", "New Org"))).rejects.toThrow(
      /ddb down/,
    );

    expect(order).toEqual(["audit", "membership-put"]);
    expect(groups).toEqual(new Set(["viewer"]));
  });

  test("a failed add rolls the membership row back and says so", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Old Org" });
    failOn = { step: "add-group", error: new Error("cognito throttled") };

    await expect(handler(assignEvent("developer", "New Org"))).rejects.toThrow(
      /add-group[\s\S]*cognito throttled|cognito throttled[\s\S]*add-group/,
    );

    // The row was written (put), then restored to the previous organisation
    // and role (a second put).
    const puts = dynamoMock
      .commandCalls(PutCommand)
      .map((c) => c.args[0].input.Item);
    expect(puts).toHaveLength(2);
    expect(puts[1]).toMatchObject({
      sub: TARGET_SUB,
      orgName: "Old Org",
      role: "viewer",
    });
    expect(groups).toEqual(new Set(["viewer"]));
  });

  test("a failed add that cannot be rolled back says the membership row was NOT restored", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Old Org" });
    failOn = { step: "add-group", error: new Error("cognito throttled") };
    let puts = 0;
    dynamoMock.on(PutCommand).callsFake(() => {
      puts += 1;
      if (puts === 2) throw new Error("ddb also down");
      order.push("membership-put");
      return {};
    });

    await expect(handler(assignEvent("developer", "New Org"))).rejects.toThrow(
      /not (been )?restored|could not be restored/i,
    );
  });

  test("a failed remove names the step, keeps the new group and still revokes sessions", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Acme" });
    failOn = { step: "remove-group", error: new Error("remove failed") };

    await expect(handler(assignEvent("developer", "Acme"))).rejects.toThrow(
      /remove-group|remove the other groups|remove failed/,
    );

    expect(groups.has("developer")).toBe(true);
    expect(order).toContain("sign-out");
  });

  test("the message tells the admin it is safe to repeat the assignment", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Acme" });
    failOn = { step: "remove-group", error: new Error("remove failed") };

    await expect(handler(assignEvent("developer", "Acme"))).rejects.toThrow(
      /repeat|retry|run (it|the assignment) again/i,
    );
  });

  test("repeating after a failed remove completes the assignment", async () => {
    setUp({ previousGroups: ["viewer"], previousOrg: "Acme" });
    failOn = { step: "remove-group", error: new Error("remove failed") };
    await expect(handler(assignEvent("developer", "Acme"))).rejects.toThrow();
    expect(groups).toEqual(new Set(["viewer", "developer"]));

    const result = (await handler(assignEvent("developer", "Acme"))) as {
      success: boolean;
    };

    expect(result.success).toBe(true);
    expect(groups).toEqual(new Set(["developer"]));
  });
});
