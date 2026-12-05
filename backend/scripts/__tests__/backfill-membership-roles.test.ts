/**
 * Unit tests for backfill-membership-roles.ts (CIT-551, decision 9ebd57b4,
 * option A): stamp the platform role (the Cognito group name) on every
 * existing UserOrgMembership row that lacks one.
 *
 * `classifyMember` is pure. `runBackfill` runs against aws-sdk-client-mock'd
 * Cognito + DynamoDB Document clients, so the tests assert the exact set of
 * UpdateItems issued (and that dry-run issues none).
 */
import {
  AdminListGroupsForUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import { selectMembershipRole } from "../../src/utils/membership-role";
import {
  classifyMember,
  main,
  parseFlags,
  runBackfill,
  selectRole,
} from "../backfill-membership-roles";

const cognitoMock = mockClient(CognitoIdentityProviderClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

function attrs(o: Record<string, string | undefined>) {
  return Object.entries(o)
    .filter(([, v]) => v !== undefined)
    .map(([Name, Value]) => ({ Name, Value }));
}

describe("selectRole", () => {
  const cases: string[][] = [
    [],
    ["developer"],
    ["architect", "admin"],
    ["architect", "developer"],
    ["developer", "org-admin"],
    ["org-admin", "admin"],
    ["", "developer"],
  ];

  it.each(cases)(
    "matches the resolver's selection rule for %j",
    (...groups: string[]) => {
      expect(selectRole(groups)).toBe(selectMembershipRole(groups));
    },
  );
});

describe("classifyMember", () => {
  it("WRITE when the row has no role and the member holds a group", () => {
    expect(classifyMember("developer", { sub: "s1", orgName: "Acme" })).toBe(
      "WRITE",
    );
  });

  it("ALREADY_PRESENT when the row's role equals the group", () => {
    expect(classifyMember("developer", { sub: "s1", role: "developer" })).toBe(
      "ALREADY_PRESENT",
    );
  });

  it("SKIPPED_ROLE_MISMATCH (never overwrites) when the row's role differs from the group", () => {
    expect(classifyMember("admin", { sub: "s1", role: "developer" })).toBe(
      "SKIPPED_ROLE_MISMATCH",
    );
  });

  it("SKIPPED_ROLE_MISMATCH when the row holds a role but the member holds no group", () => {
    expect(classifyMember(undefined, { sub: "s1", role: "developer" })).toBe(
      "SKIPPED_ROLE_MISMATCH",
    );
  });

  it("NO_GROUPS when the member holds no group and the row has no role", () => {
    expect(classifyMember(undefined, { sub: "s1" })).toBe("NO_GROUPS");
  });

  it("treats an empty or non-string stored role as absent", () => {
    expect(classifyMember("developer", { sub: "s1", role: "" })).toBe("WRITE");
    expect(classifyMember("developer", { sub: "s1", role: 7 })).toBe("WRITE");
  });
});

describe("parseFlags", () => {
  it("defaults to dry-run", () => {
    expect(parseFlags([])).toEqual({ apply: false });
  });

  it("accepts --dry-run as an explicit alias for the default", () => {
    expect(parseFlags(["--dry-run"])).toEqual({ apply: false });
  });

  it("--apply flips to write mode", () => {
    expect(parseFlags(["--apply"])).toEqual({ apply: true });
  });

  it("rejects --dry-run combined with --apply", () => {
    expect(() => parseFlags(["--dry-run", "--apply"])).toThrow(
      /--dry-run.*--apply|--apply.*--dry-run/,
    );
  });
});

describe("runBackfill", () => {
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;

  beforeEach(() => {
    cognitoMock.reset();
    ddbMock.reset();
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    ddbMock.on(UpdateCommand).resolves({});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  function run(apply: boolean) {
    return runBackfill({
      cognito: new CognitoIdentityProviderClient({ region: "us-west-2" }),
      doc: DynamoDBDocumentClient.from(
        new DynamoDBClient({ region: "us-west-2" }),
      ),
      userPoolId: "pool",
      membershipTable: "membership",
      apply,
      sleepMs: 0,
    });
  }

  function users(...list: Array<{ username: string; sub?: string }>) {
    cognitoMock.on(ListUsersCommand).resolves({
      Users: list.map((u) => ({
        Username: u.username,
        Attributes: attrs({ sub: u.sub }),
      })),
    });
  }

  function groupsFor(username: string, names: string[]) {
    cognitoMock
      .on(AdminListGroupsForUserCommand, { Username: username })
      .resolves({ Groups: names.map((GroupName) => ({ GroupName })) });
  }

  function row(sub: string, item: Record<string, unknown> | undefined) {
    ddbMock.on(GetCommand, { Key: { sub } }).resolves({ Item: item });
  }

  it("asks ListUsers for the sub attribute only", async () => {
    users();
    await run(false);
    const input = cognitoMock.commandCalls(ListUsersCommand)[0].args[0].input;
    expect(input.AttributesToGet).toEqual(["sub"]);
  });

  it("dry-run reports the planned write, issues no write, and exits 3", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1", orgName: "Acme" });
    groupsFor("alice", ["architect"]);

    const result = await run(false);

    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(result.summary).toMatchObject({
      mode: "dry-run",
      scanned: 1,
      plannedWrites: 1,
      written: 0,
    });
    expect(result.exitCode).toBe(3);
  });

  it("--apply stamps the role with a condition that never clobbers a concurrent writer, then exits 0", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1", orgName: "Acme" });
    groupsFor("alice", ["architect"]);

    const result = await run(true);

    const updates = ddbMock.commandCalls(UpdateCommand);
    expect(updates).toHaveLength(1);
    const input = updates[0].args[0].input;
    expect(input.TableName).toBe("membership");
    expect(input.Key).toEqual({ sub: "s1" });
    expect(input.UpdateExpression).toMatch(/SET .*#role = :role/);
    expect(input.ConditionExpression).toMatch(/attribute_exists\(#sub\)/);
    expect(input.ConditionExpression).toMatch(/attribute_not_exists\(#role\)/);
    expect(input.ExpressionAttributeNames).toMatchObject({
      "#role": "role",
      "#sub": "sub",
    });
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":role": "architect",
      ":by": "backfill",
    });
    expect(result.summary).toMatchObject({ written: 1, plannedWrites: 1 });
    expect(result.exitCode).toBe(0);
  });

  it("reads the membership row with a consistent read", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1" });
    groupsFor("alice", ["developer"]);
    await run(false);
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input).toMatchObject({
      TableName: "membership",
      Key: { sub: "s1" },
      ConsistentRead: true,
    });
  });

  it("stamps admin when the member holds several groups", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1" });
    groupsFor("alice", ["architect", "admin"]);
    await run(true);
    expect(
      ddbMock.commandCalls(UpdateCommand)[0].args[0].input
        .ExpressionAttributeValues,
    ).toMatchObject({ ":role": "admin" });
  });

  it("pages through the member's groups", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1" });
    cognitoMock
      .on(AdminListGroupsForUserCommand, { Username: "alice" })
      .resolvesOnce({ Groups: [{ GroupName: "architect" }], NextToken: "t2" })
      .resolvesOnce({ Groups: [{ GroupName: "admin" }] });
    await run(true);
    expect(
      cognitoMock.commandCalls(AdminListGroupsForUserCommand),
    ).toHaveLength(2);
    expect(
      ddbMock.commandCalls(UpdateCommand)[0].args[0].input
        .ExpressionAttributeValues,
    ).toMatchObject({ ":role": "admin" });
  });

  it("paginates ListUsers", async () => {
    cognitoMock
      .on(ListUsersCommand)
      .resolvesOnce({
        Users: [{ Username: "alice", Attributes: attrs({ sub: "s1" }) }],
        PaginationToken: "p2",
      })
      .resolvesOnce({
        Users: [{ Username: "bob", Attributes: attrs({ sub: "s2" }) }],
      });
    row("s1", { sub: "s1", role: "developer" });
    row("s2", { sub: "s2", role: "admin" });
    groupsFor("alice", ["developer"]);
    groupsFor("bob", ["admin"]);
    const result = await run(true);
    expect(result.summary.scanned).toBe(2);
    expect(result.summary.alreadyPresent).toBe(2);
    expect(result.exitCode).toBe(0);
  });

  it("is idempotent: a row that already holds the role is left alone and exits 0", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1", role: "architect" });
    groupsFor("alice", ["architect"]);
    const result = await run(true);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(result.summary.alreadyPresent).toBe(1);
    expect(result.exitCode).toBe(0);
  });

  it("reports a role mismatch as a finding, leaves the row, and exits 3", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1", role: "developer" });
    groupsFor("alice", ["admin"]);
    const result = await run(true);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(result.summary.roleMismatch).toBe(1);
    expect(result.findings).toEqual([
      expect.objectContaining({
        username: "alice",
        sub: "s1",
        kind: "SKIPPED_ROLE_MISMATCH",
      }),
    ]);
    expect(result.exitCode).toBe(3);
  });

  it("never creates a row: a member without one is a finding and costs no Cognito group call", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", undefined);
    const result = await run(true);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(
      cognitoMock.commandCalls(AdminListGroupsForUserCommand),
    ).toHaveLength(0);
    expect(result.summary.noMembershipRow).toBe(1);
    expect(result.findings[0]).toMatchObject({
      kind: "NO_MEMBERSHIP_ROW",
      sub: "s1",
    });
    expect(result.exitCode).toBe(3);
  });

  it("counts a member with no group and no stored role without making it a finding", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1", orgName: "Acme" });
    groupsFor("alice", []);
    const result = await run(true);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(result.summary.noGroups).toBe(1);
    expect(result.findings).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it("reports a user without a sub as a finding", async () => {
    users({ username: "ghost" });
    const result = await run(true);
    expect(result.summary.noSub).toBe(1);
    expect(result.findings[0]).toMatchObject({
      username: "ghost",
      kind: "NO_SUB",
    });
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    expect(result.exitCode).toBe(3);
  });

  it("a row that gained a role between the read and the write is left untouched", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1" });
    groupsFor("alice", ["architect"]);
    ddbMock.on(UpdateCommand).rejects(
      Object.assign(new Error("cond"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    const result = await run(true);
    expect(result.summary).toMatchObject({
      written: 0,
      plannedWrites: 0,
      alreadyPresent: 1,
      errors: 0,
    });
    expect(result.exitCode).toBe(0);
  });

  it("counts a failed write as an error, keeps going, and exits 1", async () => {
    users({ username: "alice", sub: "s1" }, { username: "bob", sub: "s2" });
    row("s1", { sub: "s1" });
    row("s2", { sub: "s2" });
    groupsFor("alice", ["architect"]);
    groupsFor("bob", ["developer"]);
    ddbMock
      .on(UpdateCommand, { Key: { sub: "s1" } })
      .rejects(new Error("throttled"));
    const result = await run(true);
    expect(result.summary).toMatchObject({ errors: 1, written: 1 });
    expect(result.exitCode).toBe(1);
  });

  it("counts a failed group listing as an error and writes nothing for that member", async () => {
    users({ username: "alice", sub: "s1" });
    row("s1", { sub: "s1" });
    cognitoMock
      .on(AdminListGroupsForUserCommand, { Username: "alice" })
      .rejects(new Error("TooManyRequestsException"));
    const result = await run(true);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(result.summary.errors).toBe(1);
    expect(result.exitCode).toBe(1);
  });

  it("counts a failed row read as an error", async () => {
    users({ username: "alice", sub: "s1" });
    ddbMock.on(GetCommand).rejects(new Error("boom"));
    const result = await run(true);
    expect(result.summary.errors).toBe(1);
    expect(result.exitCode).toBe(1);
  });

  it("prints only username and sub, never an attribute record", async () => {
    cognitoMock.on(ListUsersCommand).resolves({
      Users: [
        {
          Username: "alice",
          Attributes: attrs({ sub: "s1", email: "alice@example.com" }),
        },
      ],
    });
    row("s1", { sub: "s1" });
    groupsFor("alice", ["architect"]);
    await run(true);
    const printed = [...logSpy.mock.calls, ...errSpy.mock.calls]
      .flat()
      .join("\n");
    expect(printed).not.toContain("alice@example.com");
  });
});

describe("main", () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
  });

  it("requires USER_POOL_ID", async () => {
    delete process.env.USER_POOL_ID;
    await expect(main([])).rejects.toThrow("USER_POOL_ID env var required");
  });

  it("requires USER_ORG_MEMBERSHIP_TABLE", async () => {
    process.env.USER_POOL_ID = "pool";
    delete process.env.USER_ORG_MEMBERSHIP_TABLE;
    await expect(main([])).rejects.toThrow(
      "USER_ORG_MEMBERSHIP_TABLE env var required",
    );
  });
});
