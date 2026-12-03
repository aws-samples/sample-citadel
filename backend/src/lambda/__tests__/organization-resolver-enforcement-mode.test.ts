/**
 * setOrganizationEnforcementMode — per-organisation governance enforcement
 * mode override (admin only; the override can only tighten the deployment
 * mode, which is enforced at read time in governance-flag.ts).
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

// The live authority check has its own suite (organization-resolver-live-authority.test.ts);
// here it must not reach SSM or the membership table.
jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../organization-resolver";

const ORG = "11111111-1111-4111-8111-111111111111";

const makeEvent = (
  args: Record<string, unknown>,
  identity?: Record<string, unknown>,
) => ({
  info: { fieldName: "setOrganizationEnforcementMode" },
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

describe("setOrganizationEnforcementMode", () => {
  beforeEach(() => {
    dynamoMock.reset();
    dynamoMock.on(GetCommand).resolves({ Item: undefined });
    dynamoMock.on(PutCommand).resolves({});
    // The update returns the row as it was BEFORE the write (ALL_OLD).
    dynamoMock.on(UpdateCommand).resolves({ Attributes: { ...OLD_ROW } });
    mockWriteAuditRow.mockReset();
    mockWriteAuditRow.mockResolvedValue("finding-1");
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "info").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("authorization", () => {
    test("a non-admin is refused and nothing is written", async () => {
      await expect(
        handler(makeEvent({ orgId: ORG, mode: "strict" }, nonAdminIdentity)),
      ).rejects.toThrow(/UnauthorizedError/);
      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test("a caller with no identity is refused", async () => {
      await expect(
        handler({
          info: { fieldName: "setOrganizationEnforcementMode" },
          arguments: { orgId: ORG, mode: "strict" },
        } as never),
      ).rejects.toThrow(/UnauthorizedError/);
      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });
  });

  describe("effective-at cutoff", () => {
    test.each(["shadow", "strict"])(
      "setting %s writes the cutoff only if it is not already set",
      async (mode) => {
        await handler(makeEvent({ orgId: ORG, mode }, adminIdentity));
        const input = lastUpdate();
        expect(input.UpdateExpression).toContain(
          "enforcementEffectiveAt = if_not_exists(enforcementEffectiveAt, :now)",
        );
        expect(input.UpdateExpression).toContain("enforcementMode = :mode");
        expect(input.ExpressionAttributeValues).toMatchObject({
          ":mode": mode,
        });
        expect(input.ExpressionAttributeValues?.[":now"]).toMatch(
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/,
        );
      },
    );

    test("setting permissive never touches the cutoff", async () => {
      await handler(
        makeEvent({ orgId: ORG, mode: "permissive" }, adminIdentity),
      );
      const input = lastUpdate();
      expect(input.UpdateExpression).toContain("enforcementMode = :mode");
      expect(input.UpdateExpression).not.toContain("enforcementEffectiveAt");
    });

    test("a null mode clears the override and keeps the cutoff", async () => {
      await handler(makeEvent({ orgId: ORG, mode: null }, adminIdentity));
      const input = lastUpdate();
      expect(input.UpdateExpression).toMatch(/REMOVE enforcementMode/);
      expect(input.UpdateExpression).not.toContain("enforcementEffectiveAt");
    });

    test("an omitted mode behaves like null", async () => {
      await handler(makeEvent({ orgId: ORG }, adminIdentity));
      expect(lastUpdate().UpdateExpression).toMatch(/REMOVE enforcementMode/);
    });
  });

  describe("write safety", () => {
    test("the update targets only a real organisation row", async () => {
      await handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity));
      const input = lastUpdate();
      expect(input.TableName).toBe("test-orgs");
      expect(input.Key).toEqual({ orgId: ORG });
      expect(input.ConditionExpression).toContain("attribute_exists(orgId)");
      expect(input.ConditionExpression).toContain(
        "attribute_not_exists(itemType)",
      );
    });

    test("an unknown organisation is a ValidationError", async () => {
      const err = new Error("The conditional request failed");
      err.name = "ConditionalCheckFailedException";
      dynamoMock.on(UpdateCommand).rejects(err);
      await expect(
        handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity)),
      ).rejects.toThrow(/ValidationError: organization .* does not exist/);
      expect(mockWriteAuditRow).not.toHaveBeenCalled();
    });

    test.each(["STRICT", "off", "", 3])(
      "an invalid mode %p is rejected before any write",
      async (mode) => {
        await expect(
          handler(makeEvent({ orgId: ORG, mode }, adminIdentity)),
        ).rejects.toThrow(/ValidationError/);
        expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
        expect(mockWriteAuditRow).not.toHaveBeenCalled();
      },
    );

    test("a missing orgId is rejected before any write", async () => {
      await expect(
        handler(makeEvent({ mode: "strict" }, adminIdentity)),
      ).rejects.toThrow(/ValidationError/);
      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("asks DynamoDB for the pre-update row (ALL_OLD)", async () => {
      await handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity));
      expect(lastUpdate().ReturnValues).toBe("ALL_OLD");
    });

    test("returns the organisation with the new override and the cutoff stamped now", async () => {
      const result = await handler(
        makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity),
      );
      const now = lastUpdate().ExpressionAttributeValues?.[":now"];
      expect(result).toEqual({
        orgId: ORG,
        name: "acme",
        description: "",
        createdAt: "2026-01-01T00:00:00.000Z",
        enforcementMode: "strict",
        enforcementEffectiveAt: now,
      });
    });

    test("keeps the existing cutoff in the response when one was already set", async () => {
      dynamoMock.on(UpdateCommand).resolves({
        Attributes: {
          ...OLD_ROW,
          enforcementMode: "shadow",
          enforcementEffectiveAt: "2026-02-01T00:00:00.000Z",
        },
      });
      const result = await handler(
        makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity),
      );
      expect(result).toMatchObject({
        enforcementMode: "strict",
        enforcementEffectiveAt: "2026-02-01T00:00:00.000Z",
      });
    });

    test("permissive on a fresh org returns a null cutoff", async () => {
      const result = await handler(
        makeEvent({ orgId: ORG, mode: "permissive" }, adminIdentity),
      );
      expect(result).toMatchObject({
        enforcementMode: "permissive",
        enforcementEffectiveAt: null,
      });
    });

    test("clearing returns a null mode and keeps the existing cutoff", async () => {
      dynamoMock.on(UpdateCommand).resolves({
        Attributes: {
          ...OLD_ROW,
          enforcementMode: "strict",
          enforcementEffectiveAt: "2026-02-01T00:00:00.000Z",
        },
      });
      const result = await handler(
        makeEvent({ orgId: ORG, mode: null }, adminIdentity),
      );
      expect(result).toMatchObject({
        enforcementMode: null,
        enforcementEffectiveAt: "2026-02-01T00:00:00.000Z",
      });
    });
  });
  describe("governance ledger audit row", () => {
    const OLD_STRICT: Record<string, unknown> = {
      ...OLD_ROW,
      enforcementMode: "strict",
      enforcementEffectiveAt: "2026-02-01T00:00:00.000Z",
    };

    test("tightening a fresh org writes one permit row keyed by the org NAME", async () => {
      await handler(makeEvent({ orgId: ORG, mode: "shadow" }, adminIdentity));
      const now = lastUpdate().ExpressionAttributeValues?.[":now"];

      expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
      const row = mockWriteAuditRow.mock.calls[0][0];
      expect(row).toMatchObject({
        scope: "org-enforcement-mode",
        decision: "permit",
        requestingAgent: "org-enforcement-mode",
        targetAgent: "acme",
        orgId: "acme",
        decidedBy: "admin-1",
        workflowId: `AUDIT#org-enforcement-mode#${ORG}`,
      });
      expect(row.orgId).not.toBe(ORG);
      expect(row.reason).toContain("acme");
      expect(row.reason).toContain("none -> shadow");
      expect(row.reason).toContain(`cutoff ${now}`);
      expect(row.reason).toContain("admin-1");
    });

    test("a later change records the before mode and the preserved cutoff", async () => {
      dynamoMock.on(UpdateCommand).resolves({ Attributes: OLD_STRICT });
      await handler(
        makeEvent({ orgId: ORG, mode: "permissive" }, adminIdentity),
      );
      const row = mockWriteAuditRow.mock.calls[0][0];
      expect(row.reason).toContain("strict -> permissive");
      expect(row.reason).toContain("cutoff 2026-02-01T00:00:00.000Z");
    });

    test("clearing the override writes a row that ends in none", async () => {
      dynamoMock.on(UpdateCommand).resolves({ Attributes: OLD_STRICT });
      await handler(makeEvent({ orgId: ORG, mode: null }, adminIdentity));
      expect(mockWriteAuditRow).toHaveBeenCalledTimes(1);
      const row = mockWriteAuditRow.mock.calls[0][0];
      expect(row.reason).toContain("strict -> none");
      expect(row.reason).toContain("cutoff 2026-02-01T00:00:00.000Z");
    });

    test("permissive on a fresh org records no cutoff", async () => {
      await handler(
        makeEvent({ orgId: ORG, mode: "permissive" }, adminIdentity),
      );
      const row = mockWriteAuditRow.mock.calls[0][0];
      expect(row.reason).toContain("none -> permissive");
      expect(row.reason).toContain("cutoff none");
    });

    test("the row is written after the update, not before", async () => {
      const order: string[] = [];
      dynamoMock.on(UpdateCommand).callsFake(() => {
        order.push("update");
        return { Attributes: { ...OLD_ROW } };
      });
      mockWriteAuditRow.mockImplementation(async () => {
        order.push("ledger");
        return "finding-1";
      });
      await handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity));
      expect(order).toEqual(["update", "ledger"]);
    });

    test("a ledger failure fails the mutation (fail-closed) after the change was logged", async () => {
      const info = jest.spyOn(console, "info");
      mockWriteAuditRow.mockRejectedValue(new LedgerWriteError("ledger down"));
      await expect(
        handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity)),
      ).rejects.toThrow(/ledger down/);
      // The update was applied; the log line preserves before/after for retry.
      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(1);
      const logged = info.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes("enforcement_mode_set"));
      expect(logged).toBeDefined();
      const parsed = JSON.parse(logged as string);
      expect(parsed).toMatchObject({
        orgId: ORG,
        before: null,
        after: "strict",
        actor: "admin-1",
      });
    });

    test("the enforcement_mode_set log line is emitted before the ledger write", async () => {
      const order: string[] = [];
      jest.spyOn(console, "info").mockImplementation((line: unknown) => {
        if (String(line).includes("enforcement_mode_set")) order.push("log");
      });
      mockWriteAuditRow.mockImplementation(async () => {
        order.push("ledger");
        return "finding-1";
      });
      await handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity));
      expect(order).toEqual(["log", "ledger"]);
    });

    test("never loosens the cutoff expression: permissive and clear still omit it", async () => {
      await handler(
        makeEvent({ orgId: ORG, mode: "permissive" }, adminIdentity),
      );
      expect(lastUpdate().UpdateExpression).not.toContain(
        "enforcementEffectiveAt",
      );
    });
  });
});
