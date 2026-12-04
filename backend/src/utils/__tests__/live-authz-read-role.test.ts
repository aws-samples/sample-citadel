/**
 * readLiveMembershipRole (CIT-551): the role gate's read of the caller's
 * platform role from the UserOrgMembership row. It never throws, reads
 * strongly consistent, and tells the cases apart that strict mode treats
 * alike (refuse) but shadow mode reports separately.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import * as fs from "fs";
import * as path from "path";

import { readLiveMembershipRole } from "../live-authz-read";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "test-user-org-membership";

const event = (sub: string | null = "sub-1") => ({
  identity: { ...(sub ? { sub } : {}), claims: {} },
});

beforeEach(() => {
  ddbMock.reset();
  process.env.USER_ORG_MEMBERSHIP_TABLE = TABLE;
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.USER_ORG_MEMBERSHIP_TABLE;
  jest.restoreAllMocks();
});

describe("readLiveMembershipRole", () => {
  test("returns the stored role", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-1", role: "architect" } });
    await expect(readLiveMembershipRole(event())).resolves.toEqual({
      ok: true,
      role: "architect",
    });
  });

  test("reads the caller's row by sub, strongly consistent, projecting only the role", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-1", role: "architect" } });
    await readLiveMembershipRole(event("sub-9"));
    const input = ddbMock.commandCalls(GetCommand)[0].args[0].input;
    expect(input.TableName).toBe(TABLE);
    expect(input.Key).toEqual({ sub: "sub-9" });
    expect(input.ConsistentRead).toBe(true);
    expect(input.ProjectionExpression).toBe("#sub, #role");
    expect(input.ExpressionAttributeNames).toEqual({
      "#sub": "sub",
      "#role": "role",
    });
  });

  test("reads the sub from identity.claims too", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-2", role: "developer" } });
    const res = await readLiveMembershipRole({
      identity: { claims: { sub: "sub-2" } },
    });
    expect(res).toEqual({ ok: true, role: "developer" });
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      sub: "sub-2",
    });
  });

  test("sub_missing without a read when the identity has no sub", async () => {
    await expect(readLiveMembershipRole(event(null))).resolves.toEqual({
      ok: false,
      reason: "sub_missing",
    });
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("membership_missing when there is no row", async () => {
    ddbMock.on(GetCommand).resolves({});
    await expect(readLiveMembershipRole(event())).resolves.toEqual({
      ok: false,
      reason: "membership_missing",
    });
  });

  test.each([
    ["absent", { sub: "sub-1", orgName: "Acme" }],
    ["empty", { sub: "sub-1", role: "" }],
    ["not a string", { sub: "sub-1", role: 7 }],
  ])("role_missing when the row's role is %s", async (_label, item) => {
    ddbMock.on(GetCommand).resolves({ Item: item });
    await expect(readLiveMembershipRole(event())).resolves.toEqual({
      ok: false,
      reason: "role_missing",
    });
  });

  test("lookup_failed, never a throw, when the read fails", async () => {
    ddbMock.on(GetCommand).rejects(new Error("throttled"));
    await expect(readLiveMembershipRole(event())).resolves.toEqual({
      ok: false,
      reason: "lookup_failed",
    });
    expect(console.error).toHaveBeenCalled();
  });

  test("lookup_failed when the table is not configured", async () => {
    delete process.env.USER_ORG_MEMBERSHIP_TABLE;
    await expect(readLiveMembershipRole(event())).resolves.toEqual({
      ok: false,
      reason: "lookup_failed",
    });
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("the read module still has no write command", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "../live-authz-read.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/UpdateCommand|PutCommand|DeleteCommand/);
  });
});
