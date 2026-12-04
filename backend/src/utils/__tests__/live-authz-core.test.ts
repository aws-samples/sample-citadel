import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import * as fc from "fast-check";
import * as fs from "fs";
import * as path from "path";

import {
  checkLiveAuthority,
  nextRevocationWatermark,
  writeMembershipRole,
  writeRevocationWatermark,
} from "../live-authz-core";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "test-user-org-membership";

function eventWith(
  claims: Record<string, unknown>,
  sub: string | null = "sub-1",
) {
  return { identity: { ...(sub ? { sub } : {}), claims } };
}

const IAT = 1_800_000_000;

beforeEach(() => {
  ddbMock.reset();
  process.env.USER_ORG_MEMBERSHIP_TABLE = TABLE;
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.USER_ORG_MEMBERSHIP_TABLE;
  jest.restoreAllMocks();
});

describe("checkLiveAuthority", () => {
  test("allows when the claim organisation equals the row and no watermark is set", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-1", orgName: "Acme" } });
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: true });
  });

  test("reads the row once, by sub, strongly consistent", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-1", orgName: "Acme" } });
    await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    const calls = ddbMock.commandCalls(GetCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toMatchObject({
      TableName: TABLE,
      Key: { sub: "sub-1" },
      ConsistentRead: true,
    });
  });

  test("denies membership_moved when the row names a different organisation", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-1", orgName: "Beta" } });
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: false, reason: "membership_moved" });
  });

  test("compares the organisation name exactly (no case folding)", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-1", orgName: "acme" } });
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: false, reason: "membership_moved" });
  });

  test("denies membership_missing when a claim names an org and no row exists", async () => {
    ddbMock.on(GetCommand).resolves({});
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: false, reason: "membership_missing" });
  });

  test("denies membership_missing when the row exists but carries no orgName", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-1", revokedBefore: IAT - 10 } });
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: false, reason: "membership_missing" });
  });

  test("allows a caller with no org claim and no row (global admin without an org)", async () => {
    ddbMock.on(GetCommand).resolves({});
    const d = await checkLiveAuthority(
      eventWith({ "cognito:groups": ["admin"], iat: IAT }),
    );
    expect(d).toEqual({ allowed: true });
  });

  test("denies session_revoked when iat is before revokedBefore", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { sub: "sub-1", orgName: "Acme", revokedBefore: IAT + 1 },
    });
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: false, reason: "session_revoked" });
  });

  test("allows when iat equals revokedBefore", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { sub: "sub-1", orgName: "Acme", revokedBefore: IAT },
    });
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: true });
  });

  test("applies the watermark to an org-less caller too", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-1", revokedBefore: IAT + 5 } });
    const d = await checkLiveAuthority(
      eventWith({ "cognito:groups": ["admin"], iat: IAT }),
    );
    expect(d).toEqual({ allowed: false, reason: "session_revoked" });
  });

  test("accepts iat as a numeric string", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { sub: "sub-1", orgName: "Acme", revokedBefore: IAT + 1 },
    });
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: String(IAT) }),
    );
    expect(d).toEqual({ allowed: false, reason: "session_revoked" });
  });

  test("denies iat_missing when the token has no iat, without reading DynamoDB", async () => {
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme" }),
    );
    expect(d).toEqual({ allowed: false, reason: "iat_missing" });
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("denies iat_missing for a non-numeric iat", async () => {
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: "yesterday" }),
    );
    expect(d).toEqual({ allowed: false, reason: "iat_missing" });
  });

  test("denies sub_missing when the identity carries no sub", async () => {
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }, null),
    );
    expect(d).toEqual({ allowed: false, reason: "sub_missing" });
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("falls back to claims.sub when identity.sub is absent", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "c-sub", orgName: "Acme" } });
    const d = await checkLiveAuthority({
      identity: {
        claims: { sub: "c-sub", "custom:organization": "Acme", iat: IAT },
      },
    });
    expect(d).toEqual({ allowed: true });
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      sub: "c-sub",
    });
  });

  test("denies liveauthz_lookup_failed when DynamoDB throws", async () => {
    ddbMock.on(GetCommand).rejects(new Error("throttled"));
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: false, reason: "liveauthz_lookup_failed" });
  });

  test("denies liveauthz_lookup_failed when the table is not configured", async () => {
    delete process.env.USER_ORG_MEMBERSHIP_TABLE;
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: false, reason: "liveauthz_lookup_failed" });
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  test("denies liveauthz_lookup_failed for a non-numeric revokedBefore", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { sub: "sub-1", orgName: "Acme", revokedBefore: "soon" },
    });
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: false, reason: "liveauthz_lookup_failed" });
  });

  test("property: with a matching org, allowed iff iat >= revokedBefore", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4_000_000_000 }),
        fc.integer({ min: 1, max: 4_000_000_000 }),
        async (iat, revokedBefore) => {
          ddbMock.reset();
          ddbMock.on(GetCommand).resolves({
            Item: { sub: "sub-1", orgName: "Acme", revokedBefore },
          });
          const d = await checkLiveAuthority(
            eventWith({ "custom:organization": "Acme", iat }),
          );
          return d.allowed === iat >= revokedBefore;
        },
      ),
      { numRuns: 50 },
    );
  });

  test("never reads a Cognito user attribute (module has no Cognito import)", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "../live-authz-core.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/client-cognito-identity-provider/);
  });
});

describe("nextRevocationWatermark", () => {
  test("is the next whole second after now, so a token issued this second is revoked", () => {
    expect(nextRevocationWatermark(1_800_000_000_500)).toBe(1_800_000_001);
    expect(nextRevocationWatermark(1_800_000_000_000)).toBe(1_800_000_001);
  });
});

describe("writeRevocationWatermark", () => {
  test("issues a conditional UpdateItem that only ever raises the watermark", async () => {
    ddbMock.on(UpdateCommand).resolves({});
    await writeRevocationWatermark("sub-1", 1_800_000_001);
    const calls = ddbMock.commandCalls(UpdateCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0].args[0].input;
    expect(input.TableName).toBe(TABLE);
    expect(input.Key).toEqual({ sub: "sub-1" });
    expect(input.UpdateExpression).toMatch(/SET .*revokedBefore/);
    expect(input.ConditionExpression).toMatch(
      /attribute_not_exists\(revokedBefore\) OR revokedBefore < :rb/,
    );
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":rb": 1_800_000_001,
    });
  });

  test("treats a failed condition as success (a later watermark is already stored)", async () => {
    const err = Object.assign(new Error("cond"), {
      name: "ConditionalCheckFailedException",
    });
    ddbMock.on(UpdateCommand).rejects(err);
    await expect(
      writeRevocationWatermark("sub-1", 1_800_000_001),
    ).resolves.toBeUndefined();
  });

  test("rethrows any other DynamoDB error", async () => {
    ddbMock.on(UpdateCommand).rejects(new Error("throttled"));
    await expect(writeRevocationWatermark("sub-1", 1)).rejects.toThrow(
      "throttled",
    );
  });

  test("throws when the table is not configured", async () => {
    delete process.env.USER_ORG_MEMBERSHIP_TABLE;
    await expect(writeRevocationWatermark("sub-1", 1)).rejects.toThrow(
      /USER_ORG_MEMBERSHIP_TABLE/,
    );
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("throws for an empty sub", async () => {
    await expect(writeRevocationWatermark("", 1)).rejects.toThrow(/sub/);
  });
});

describe("writeMembershipRole", () => {
  test("stamps the role on the row and records who changed it", async () => {
    ddbMock.on(UpdateCommand).resolves({});
    await writeMembershipRole("sub-1", "architect", "admin-user");
    const calls = ddbMock.commandCalls(UpdateCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0].args[0].input;
    expect(input.TableName).toBe(TABLE);
    expect(input.Key).toEqual({ sub: "sub-1" });
    expect(input.UpdateExpression).toMatch(/SET .*#role = :role/);
    expect(input.UpdateExpression).not.toMatch(/REMOVE/);
    expect(input.ExpressionAttributeNames).toEqual({ "#role": "role" });
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":role": "architect",
      ":by": "admin-user",
    });
    expect(typeof input.ExpressionAttributeValues?.[":at"]).toBe("string");
    expect(input.ConditionExpression).toBeUndefined();
  });

  test("removes the role when the user holds no group, and only on an existing row", async () => {
    ddbMock.on(UpdateCommand).resolves({});
    await writeMembershipRole("sub-1", undefined, "admin-user");
    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.UpdateExpression).toMatch(/REMOVE #role/);
    expect(input.UpdateExpression).not.toMatch(/:role/);
    expect(input.ConditionExpression).toMatch(/attribute_exists\(sub\)/);
  });

  test("treats a failed existence condition on removal as success (no row, no role)", async () => {
    ddbMock.on(UpdateCommand).rejects(
      Object.assign(new Error("cond"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    await expect(
      writeMembershipRole("sub-1", undefined, "admin-user"),
    ).resolves.toBeUndefined();
  });

  test("rethrows any other DynamoDB error", async () => {
    ddbMock.on(UpdateCommand).rejects(new Error("throttled"));
    await expect(
      writeMembershipRole("sub-1", "developer", "admin-user"),
    ).rejects.toThrow("throttled");
  });

  test("throws when the table is not configured", async () => {
    delete process.env.USER_ORG_MEMBERSHIP_TABLE;
    await expect(
      writeMembershipRole("sub-1", "developer", "admin-user"),
    ).rejects.toThrow(/USER_ORG_MEMBERSHIP_TABLE/);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("throws for an empty sub", async () => {
    await expect(
      writeMembershipRole("", "developer", "admin-user"),
    ).rejects.toThrow(/sub/);
  });
});

describe("read-only live authority module", () => {
  test("live-authz-read has no write command, so a read-only grant covers it", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "../live-authz-read.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/UpdateCommand|PutCommand|DeleteCommand/);
    expect(src).not.toMatch(/client-cognito-identity-provider/);
  });

  test("live-authz-core still exports the check for existing callers", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { sub: "sub-1", orgName: "Acme" } });
    const d = await checkLiveAuthority(
      eventWith({ "custom:organization": "Acme", iat: IAT }),
    );
    expect(d).toEqual({ allowed: true });
  });
});
