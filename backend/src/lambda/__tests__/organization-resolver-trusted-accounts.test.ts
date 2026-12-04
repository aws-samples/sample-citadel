/**
 * setOrganizationTrustedAccounts (CIT-573 slice 1): the per-organisation
 * allowlist of target AWS accounts that skip the cross-account trust-policy
 * inspection (utils/cross-account-trust-guard.ts). Admin only, audited.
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
const A1 = "222222222222";
const A2 = "333333333333";

const makeEvent = (
  args: Record<string, unknown>,
  identity?: Record<string, unknown>,
) => ({
  info: { fieldName: "setOrganizationTrustedAccounts" },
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

describe("setOrganizationTrustedAccounts", () => {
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
      handler(makeEvent({ orgId: ORG, accountIds: [A1] }, nonAdminIdentity)),
    ).rejects.toThrow(/UnauthorizedError/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  test("a caller with no identity is refused", async () => {
    await expect(
      handler({
        info: { fieldName: "setOrganizationTrustedAccounts" },
        arguments: { orgId: ORG, accountIds: [A1] },
      } as never),
    ).rejects.toThrow(/UnauthorizedError/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("stores the accounts de-duplicated and sorted, on a real organisation row only", async () => {
    await handler(
      makeEvent({ orgId: ORG, accountIds: [A2, A1, A2] }, adminIdentity),
    );
    const input = lastUpdate();
    expect(input.TableName).toBe("test-orgs");
    expect(input.Key).toEqual({ orgId: ORG });
    expect(input.UpdateExpression).toBe("SET trustedCrossAccountIds = :ids");
    expect(input.ExpressionAttributeValues).toEqual({ ":ids": [A1, A2] });
    expect(input.ConditionExpression).toContain("attribute_exists(orgId)");
    expect(input.ConditionExpression).toContain(
      "attribute_not_exists(itemType)",
    );
    expect(input.ReturnValues).toBe("ALL_OLD");
  });

  test("an empty list clears the allowlist", async () => {
    await handler(makeEvent({ orgId: ORG, accountIds: [] }, adminIdentity));
    expect(lastUpdate().UpdateExpression).toBe("REMOVE trustedCrossAccountIds");
    expect(lastUpdate().ExpressionAttributeValues).toBeUndefined();
  });

  test("returns the organisation with the new allowlist", async () => {
    const result = await handler(
      makeEvent({ orgId: ORG, accountIds: [A2, A1] }, adminIdentity),
    );
    expect(result).toEqual({
      orgId: ORG,
      name: "acme",
      description: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      trustedCrossAccountIds: [A1, A2],
    });
  });

  test("an unknown organisation is a ValidationError and writes no audit row", async () => {
    const err = new Error("The conditional request failed");
    err.name = "ConditionalCheckFailedException";
    dynamoMock.on(UpdateCommand).rejects(err);
    await expect(
      handler(makeEvent({ orgId: ORG, accountIds: [A1] }, adminIdentity)),
    ).rejects.toThrow(/ValidationError: organization .* does not exist/);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  test.each([
    ["a short id", ["12345"]],
    ["a non-digit id", ["22222222222a"]],
    ["an ARN", ["arn:aws:iam::222222222222:root"]],
    ["a number", [222222222222]],
    ["a blank", [" "]],
  ])("rejects %s before any write", async (_label, accountIds) => {
    await expect(
      handler(makeEvent({ orgId: ORG, accountIds }, adminIdentity)),
    ).rejects.toThrow(/ValidationError: .*12-digit/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(mockWriteAuditRow).not.toHaveBeenCalled();
  });

  test.each([[undefined], [null], ["222222222222"]])(
    "rejects accountIds %p (not a list) before any write",
    async (accountIds) => {
      await expect(
        handler(makeEvent({ orgId: ORG, accountIds }, adminIdentity)),
      ).rejects.toThrow(/ValidationError/);
      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    },
  );

  test("rejects more than 50 accounts before any write", async () => {
    const many = Array.from({ length: 51 }, (_v, i) =>
      String(100000000000 + i),
    );
    await expect(
      handler(makeEvent({ orgId: ORG, accountIds: many }, adminIdentity)),
    ).rejects.toThrow(/ValidationError: .*at most 50/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  test("accepts exactly 50 accounts", async () => {
    const fifty = Array.from({ length: 50 }, (_v, i) =>
      String(100000000000 + i),
    );
    await handler(makeEvent({ orgId: ORG, accountIds: fifty }, adminIdentity));
    expect(lastUpdate().ExpressionAttributeValues?.[":ids"]).toHaveLength(50);
  });

  test("a missing orgId is rejected before any write", async () => {
    await expect(
      handler(makeEvent({ accountIds: [A1] }, adminIdentity)),
    ).rejects.toThrow(/ValidationError: orgId is required/);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  describe("governance ledger audit row", () => {
    test("writes one permit row keyed by the org NAME with before and after", async () => {
      dynamoMock.on(UpdateCommand).resolves({
        Attributes: { ...OLD_ROW, trustedCrossAccountIds: [A1] },
      });
      await handler(
        makeEvent({ orgId: ORG, accountIds: [A1, A2] }, adminIdentity),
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
      expect(row.reason).toContain("admin-1");
    });

    test("a fresh organisation records none as the before value", async () => {
      await handler(makeEvent({ orgId: ORG, accountIds: [A1] }, adminIdentity));
      expect(mockWriteAuditRow.mock.calls[0][0].reason).toContain(
        `none -> ${A1}`,
      );
    });

    test("clearing records none as the after value", async () => {
      dynamoMock.on(UpdateCommand).resolves({
        Attributes: { ...OLD_ROW, trustedCrossAccountIds: [A1] },
      });
      await handler(makeEvent({ orgId: ORG, accountIds: [] }, adminIdentity));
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
        handler(makeEvent({ orgId: ORG, accountIds: [A1] }, adminIdentity)),
      ).rejects.toThrow(/ledger down/);
      expect(order).toEqual(["update", "ledger"]);
    });
  });
});
