/**
 * setOrganizationTrustedRoleArns (CIT-651): the per-organisation allowlist of
 * exact cross-account role ARNs that skip the trust-policy inspection
 * (utils/cross-account-trust-guard.ts). Admin only, audited. It replaces the
 * account-level allowlist of CIT-573 slice 1.
 */
process.env.ORGANIZATIONS_TABLE = "test-orgs";
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

const mockWriteAuditRow = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  writeAuditRow: (...args: unknown[]) => mockWriteAuditRow(...args),
}));
import { LedgerWriteError } from "../../utils/governance-ledger-writer";

// The live authority check has its own suite (organization-resolver-live-authority.test.ts).
jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../organization-resolver";

const ORG = "11111111-1111-4111-8111-111111111111";
const A1 = "arn:aws:iam::222222222222:role/citadel-access";
const A2 = "arn:aws:iam::444455556666:role/team/citadel-access";

const makeEvent = (
  args: Record<string, unknown>,
  identity?: Record<string, unknown>,
) => ({
  info: { fieldName: "setOrganizationTrustedRoleArns" },
  arguments: args,
  identity: identity ?? { sub: "user-1" },
});

const adminIdentity = {
  sub: "admin-1",
  "custom:role": "admin",
  "cognito:groups": ["admin"],
};
const nonAdminIdentity = {
  sub: "user-1",
  "cognito:groups": ["project_manager"],
};

const OLD_ROW: Record<string, unknown> = {
  orgId: ORG,
  name: "acme",
  description: "",
  createdAt: "2026-01-01T00:00:00.000Z",
};

function lastUpdate() {
  const calls = dynamoMock.commandCalls(UpdateCommand);
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1].args[0].input;
}

describe("setOrganizationTrustedRoleArns", () => {
  beforeEach(() => {
    dynamoMock.reset();
    dynamoMock.on(GetCommand).resolves({ Item: undefined });
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({ Attributes: { ...OLD_ROW } });
    mockWriteAuditRow.mockReset();
    mockWriteAuditRow.mockResolvedValue("finding-1");
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "info").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  test("a non-admin is refused and nothing is written", async () => {
    await expect(
      handler(makeEvent({ orgId: ORG, roleArns: [A1] }, nonAdminIdentity)),
    ).rejects.toThrow(/UnauthorizedError/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  test("a caller with no identity is refused", async () => {
    await expect(
      handler({
        info: { fieldName: "setOrganizationTrustedRoleArns" },
        arguments: { orgId: ORG, roleArns: [A1] },
      } as never),
    ).rejects.toThrow(/UnauthorizedError/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("stores the role ARNs de-duplicated and sorted, on a real organisation row only", async () => {
    await handler(
      makeEvent({ orgId: ORG, roleArns: [A2, A1, A2] }, adminIdentity),
    );
    const input = lastUpdate();
    expect(input.TableName).toBe("test-orgs");
    expect(input.Key).toEqual({ orgId: ORG });
    expect(input.UpdateExpression).toBe(
      "SET trustedCrossAccountRoleArns = :ids",
    );
    expect(input.ExpressionAttributeValues).toEqual({ ":ids": [A1, A2] });
    expect(input.ConditionExpression).toContain("attribute_exists(orgId)");
    expect(input.ConditionExpression).toContain(
      "attribute_not_exists(itemType)",
    );
    expect(input.ReturnValues).toBe("ALL_OLD");
  });

  test("an empty list clears the allowlist", async () => {
    await handler(makeEvent({ orgId: ORG, roleArns: [] }, adminIdentity));
    expect(lastUpdate().UpdateExpression).toBe(
      "REMOVE trustedCrossAccountRoleArns",
    );
    expect(lastUpdate().ExpressionAttributeValues).toBeUndefined();
  });

  test("returns the organisation with the new allowlist and the stored account entries", async () => {
    const result = await handler(
      makeEvent({ orgId: ORG, roleArns: [A2, A1] }, adminIdentity),
    );
    expect(result).toEqual({
      orgId: ORG,
      name: "acme",
      description: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      trustedCrossAccountRoleArns: [A1, A2],
      trustedCrossAccountIds: [],
    });
  });

  test("an unknown organisation is a ValidationError and writes no audit row", async () => {
    const err = new Error("The conditional request failed");
    err.name = "ConditionalCheckFailedException";
    dynamoMock.on(UpdateCommand).rejects(err);
    await expect(
      handler(makeEvent({ orgId: ORG, roleArns: [A1] }, adminIdentity)),
    ).rejects.toThrow(/ValidationError: organization .* does not exist/);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  test.each([
    ["a bare account id", ["222222222222"]],
    ["a wildcard role name", ["arn:aws:iam::222222222222:role/*"]],
    ["a trailing wildcard", ["arn:aws:iam::222222222222:role/citadel-*"]],
    ["a wildcard account", ["arn:aws:iam::*:role/x"]],
    ["the account root", ["arn:aws:iam::222222222222:root"]],
    ["a user ARN", ["arn:aws:iam::222222222222:user/x"]],
    ["another service", ["arn:aws:s3:::bucket"]],
    ["an 11-digit account", ["arn:aws:iam::22222222222:role/x"]],
    ["a 13-digit account", ["arn:aws:iam::2222222222222:role/x"]],
    ["a number", [222222222222]],
    ["a blank", [" "]],
    ["one bad entry among good ones", [A1, "arn:aws:iam::222222222222:role/*"]],
  ])("rejects %s before any write", async (_label, roleArns) => {
    await expect(
      handler(makeEvent({ orgId: ORG, roleArns }, adminIdentity)),
    ).rejects.toThrow(/ValidationError: .*role ARN/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  test("the validation message does not echo the rejected value", async () => {
    const bad = "arn:aws:iam::222222222222:role/secret-looking-*";
    const err = await handler(
      makeEvent({ orgId: ORG, roleArns: [bad] }, adminIdentity),
    ).catch((e: Error) => e);
    expect((err as Error).message).not.toContain(bad);
  });

  test.each([[undefined], [null], [A1]])(
    "rejects roleArns %p (not a list) before any write",
    async (roleArns) => {
      await expect(
        handler(makeEvent({ orgId: ORG, roleArns }, adminIdentity)),
      ).rejects.toThrow(/ValidationError/);
      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    },
  );

  const manyArns = (n: number) =>
    Array.from(
      { length: n },
      (_v, i) => `arn:aws:iam::222222222222:role/citadel-${i}`,
    );

  test("rejects more than 50 role ARNs before any write", async () => {
    await expect(
      handler(makeEvent({ orgId: ORG, roleArns: manyArns(51) }, adminIdentity)),
    ).rejects.toThrow(/ValidationError: .*at most 50/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("accepts exactly 50 role ARNs", async () => {
    await handler(
      makeEvent({ orgId: ORG, roleArns: manyArns(50) }, adminIdentity),
    );
    expect(lastUpdate().ExpressionAttributeValues?.[":ids"]).toHaveLength(50);
  });

  test("does not touch the stored account entries", async () => {
    await handler(makeEvent({ orgId: ORG, roleArns: [A1] }, adminIdentity));
    expect(lastUpdate().UpdateExpression).not.toContain(
      "trustedCrossAccountIds",
    );
  });

  test("a missing orgId is rejected before any write", async () => {
    await expect(
      handler(makeEvent({ roleArns: [A1] }, adminIdentity)),
    ).rejects.toThrow(/ValidationError: orgId is required/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  describe("governance ledger audit row", () => {
    test("writes one permit row keyed by the org NAME with before and after", async () => {
      dynamoMock.on(UpdateCommand).resolves({
        Attributes: { ...OLD_ROW, trustedCrossAccountRoleArns: [A1] },
      });
      await handler(
        makeEvent({ orgId: ORG, roleArns: [A1, A2] }, adminIdentity),
      );
      expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
      const row = mockWriteAuditRow.mock.calls[0][0];
      expect(row).toMatchObject({
        scope: "org-trusted-accounts",
        decision: "permit",
        requestingAgent: "org-trusted-accounts",
        targetAgent: "acme",
        orgId: "acme",
        decidedBy: "admin-1",
        workflowId: `AUDIT#org-trusted-accounts#${ORG}`,
      });
      expect(row.orgId).not.toBe(ORG);
      expect(row.reason).toContain(`${A1} -> ${A1},${A2}`);
      expect(row.reason).toContain("role ARNs");
      expect(row.reason).toContain("admin-1");
    });

    test("a fresh organisation records none as the before value", async () => {
      await handler(makeEvent({ orgId: ORG, roleArns: [A1] }, adminIdentity));
      expect(mockWriteAuditRow.mock.calls[0][0].reason).toContain(
        `none -> ${A1}`,
      );
    });

    test("clearing records none as the after value", async () => {
      dynamoMock.on(UpdateCommand).resolves({
        Attributes: { ...OLD_ROW, trustedCrossAccountRoleArns: [A1] },
      });
      await handler(makeEvent({ orgId: ORG, roleArns: [] }, adminIdentity));
      expect(mockWriteAuditRow.mock.calls[0][0].reason).toContain(
        `${A1} -> none`,
      );
    });

    test("is written after the update, and a ledger failure fails the mutation", async () => {
      const order: string[] = [];
      dynamoMock.on(UpdateCommand).callsFake(() => {
        order.push("update");
        return { Attributes: { ...OLD_ROW } };
      });
      mockWriteAuditRow.mockImplementation(async () => {
        order.push("ledger");
        throw new LedgerWriteError("ledger down");
      });
      await expect(
        handler(makeEvent({ orgId: ORG, roleArns: [A1] }, adminIdentity)),
      ).rejects.toThrow(/ledger down/);
      expect(order).toEqual(["update", "ledger"]);
    });
  });
});
