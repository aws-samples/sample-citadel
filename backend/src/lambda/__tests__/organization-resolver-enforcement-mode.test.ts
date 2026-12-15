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

// The change and its ledger row commit in one transaction (CIT-698): the
// writer is mocked here, so these tests assert the call-site contract (the row
// and the update handed over together). organization-resolver-atomic-audit.test.ts
// runs the real writer against a mocked DynamoDB.
const mockCommit = jest.fn();
jest.mock("../../utils/governance-ledger-writer", () => ({
  ...jest.requireActual("../../utils/governance-ledger-writer"),
  commitWithAuditRow: (...args: unknown[]) => mockCommit(...args),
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

interface UpdateInput {
  TableName?: string;
  Key?: Record<string, unknown>;
  UpdateExpression?: string;
  ConditionExpression?: string;
  ExpressionAttributeValues?: Record<string, unknown>;
}

/** The Update half of the last commitWithAuditRow call. */
function lastUpdate(): UpdateInput {
  expect(mockCommit.mock.calls.length).toBeGreaterThan(0);
  const calls = mockCommit.mock.calls;
  return calls[calls.length - 1][1].Update;
}

describe("setOrganizationEnforcementMode", () => {
  beforeEach(() => {
    dynamoMock.reset();
    // The organisation row as it stands before the change.
    dynamoMock.on(GetCommand).resolves({ Item: { ...OLD_ROW } });
    dynamoMock.on(PutCommand).resolves({});
    mockCommit.mockReset();
    mockCommit.mockResolvedValue("finding-1");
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
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(mockCommit).not.toHaveBeenCalled();
    });

    test("a caller with no identity is refused", async () => {
      await expect(
        handler({
          info: { fieldName: "setOrganizationEnforcementMode" },
          arguments: { orgId: ORG, mode: "strict" },
        } as never),
      ).rejects.toThrow(/UnauthorizedError/);
      expect(mockCommit).not.toHaveBeenCalled();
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
      dynamoMock.on(GetCommand).resolves({ Item: undefined });
      await expect(
        handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity)),
      ).rejects.toThrow(/ValidationError: organization .* does not exist/);
      expect(mockCommit).not.toHaveBeenCalled();
    });

    test.each(["STRICT", "off", "", 3])(
      "an invalid mode %p is rejected before any write",
      async (mode) => {
        await expect(
          handler(makeEvent({ orgId: ORG, mode }, adminIdentity)),
        ).rejects.toThrow(/ValidationError/);
        expect(mockCommit).not.toHaveBeenCalled();
      },
    );

    test("a missing orgId is rejected before any write", async () => {
      await expect(
        handler(makeEvent({ mode: "strict" }, adminIdentity)),
      ).rejects.toThrow(/ValidationError/);
      expect(mockCommit).not.toHaveBeenCalled();
    });

    test("reads the pre-update row with a consistent read and conditions the update on the mode it read", async () => {
      dynamoMock
        .on(GetCommand)
        .resolves({ Item: { ...OLD_ROW, enforcementMode: "shadow" } });
      await handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity));
      const get = dynamoMock
        .commandCalls(GetCommand)
        .find((c) => c.args[0].input.TableName === "test-orgs");
      expect(get?.args[0].input.ConsistentRead).toBe(true);
      expect(lastUpdate().ConditionExpression).toContain(
        "enforcementMode = :prevMode",
      );
      expect(lastUpdate().ExpressionAttributeValues).toMatchObject({
        ":prevMode": "shadow",
      });
    });

    test("conditions the update on there being no mode when none was stored", async () => {
      await handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity));
      expect(lastUpdate().ConditionExpression).toContain(
        "attribute_not_exists(enforcementMode)",
      );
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
      dynamoMock.on(GetCommand).resolves({
        Item: {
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
      dynamoMock.on(GetCommand).resolves({
        Item: {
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

      expect(mockCommit).toHaveBeenCalledTimes(1);
      const row = mockCommit.mock.calls[0][0];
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
      dynamoMock.on(GetCommand).resolves({ Item: OLD_STRICT });
      await handler(
        makeEvent({ orgId: ORG, mode: "permissive" }, adminIdentity),
      );
      const row = mockCommit.mock.calls[0][0];
      expect(row.reason).toContain("strict -> permissive");
      expect(row.reason).toContain("cutoff 2026-02-01T00:00:00.000Z");
    });

    test("clearing the override writes a row that ends in none", async () => {
      dynamoMock.on(GetCommand).resolves({ Item: OLD_STRICT });
      await handler(makeEvent({ orgId: ORG, mode: null }, adminIdentity));
      expect(mockCommit).toHaveBeenCalledTimes(1);
      const row = mockCommit.mock.calls[0][0];
      expect(row.reason).toContain("strict -> none");
      expect(row.reason).toContain("cutoff 2026-02-01T00:00:00.000Z");
    });

    test("permissive on a fresh org records no cutoff", async () => {
      await handler(
        makeEvent({ orgId: ORG, mode: "permissive" }, adminIdentity),
      );
      const row = mockCommit.mock.calls[0][0];
      expect(row.reason).toContain("none -> permissive");
      expect(row.reason).toContain("cutoff none");
    });

    test("the update and its ledger row are handed over in ONE commit (CIT-698)", async () => {
      await handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity));
      expect(mockCommit).toHaveBeenCalledTimes(1);
      const [row, mutation] = mockCommit.mock.calls[0];
      expect(row.scope).toBe("org-enforcement-mode");
      expect(mutation.Update.TableName).toBe("test-orgs");
      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("a ledger failure fails the mutation (fail-closed) and logs no set line", async () => {
      const info = jest.spyOn(console, "info");
      mockCommit.mockRejectedValue(new LedgerWriteError("ledger down"));
      await expect(
        handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity)),
      ).rejects.toThrow(/ledger down/);
      // Nothing was committed, so nothing is reported as set.
      expect(
        info.mock.calls.some((c) =>
          String(c[0]).includes("enforcement_mode_set"),
        ),
      ).toBe(false);
    });

    test("a row changed since it was read is a Conflict", async () => {
      mockCommit.mockRejectedValue(
        Object.assign(new Error("cond"), {
          name: "ConditionalCheckFailedException",
        }),
      );
      await expect(
        handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity)),
      ).rejects.toThrow(/Conflict: organization was modified concurrently/);
    });

    test("the enforcement_mode_set log line is emitted after the commit", async () => {
      const order: string[] = [];
      jest.spyOn(console, "info").mockImplementation((line: unknown) => {
        if (String(line).includes("enforcement_mode_set")) order.push("log");
      });
      mockCommit.mockImplementation(async () => {
        order.push("commit");
        return "finding-1";
      });
      await handler(makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity));
      expect(order).toEqual(["commit", "log"]);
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
