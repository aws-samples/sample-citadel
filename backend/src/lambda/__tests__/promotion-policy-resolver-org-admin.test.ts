/**
 * Org-admin on promotion-policy-resolver.ts (CIT-567 slice 2).
 *
 * `org-admin` may read and write the promotion policy of its OWN organisation.
 * The confinement is requireCallerOrgMatches, which runs in the handler before
 * either op and has no admin exemption (P6): the supplied orgId must equal the
 * caller's membership-derived organisation claim. This file proves, through
 * the real handler, own org allowed, another org and a missing claim refused
 * with zero DynamoDB calls, and a non-admin role refused.
 */
process.env.PROMOTION_POLICY_CONFIG_TABLE =
  "citadel-promotion-policy-config-test";

import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { handler } from "../promotion-policy-resolver";

const ddbMock = mockClient(DynamoDBDocumentClient);

const identity = (groups: string[], org?: string) => ({
  sub: "u-1",
  "cognito:groups": groups,
  ...(org ? { "custom:organization": org } : {}),
});

const ev = (
  fieldName: string,
  orgId: string,
  id: ReturnType<typeof identity>,
) =>
  ({
    info: { fieldName },
    identity: id,
    arguments: { orgId, input: { policy: { taskSuccessMin: 0.9 } } },
  }) as unknown as Parameters<typeof handler>[0];

beforeEach(() => {
  ddbMock.reset();
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(GetCommand).resolves({});
});

describe("promotion policy — org-admin", () => {
  test("an org-admin may set its own organisation's policy", async () => {
    const out = (await handler(
      ev("setPromotionPolicy", "Org A", identity(["org-admin"], "Org A")),
    )) as { orgId: string; updatedBy: string };
    expect(out.orgId).toBe("Org A");
    expect(out.updatedBy).toBe("u-1");
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });

  test("an org-admin may read its own organisation's policy", async () => {
    await expect(
      handler(
        ev("getPromotionPolicy", "Org A", identity(["org-admin"], "Org A")),
      ),
    ).resolves.toBeUndefined();
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1);
  });

  test.each(["setPromotionPolicy", "getPromotionPolicy"])(
    "%s refuses an org-admin naming another organisation, with zero DynamoDB calls",
    async (fieldName) => {
      await expect(
        handler(ev(fieldName, "Org B", identity(["org-admin"], "Org A"))),
      ).rejects.toThrow(/AccessDeniedError/);
      expect(ddbMock.calls()).toHaveLength(0);
    },
  );

  test.each(["setPromotionPolicy", "getPromotionPolicy"])(
    "%s refuses an org-admin with no organisation claim, with zero DynamoDB calls",
    async (fieldName) => {
      await expect(
        handler(ev(fieldName, "Org A", identity(["org-admin"]))),
      ).rejects.toThrow(/AccessDeniedError/);
      expect(ddbMock.calls()).toHaveLength(0);
    },
  );

  test.each(["architect", "developer", "project_manager"])(
    "setPromotionPolicy still refuses a %s caller, with zero DynamoDB calls",
    async (group) => {
      await expect(
        handler(ev("setPromotionPolicy", "Org A", identity([group], "Org A"))),
      ).rejects.toThrow(/UnauthorizedError/);
      expect(ddbMock.calls()).toHaveLength(0);
    },
  );

  test("platform admin keeps the own-organisation confinement (it cannot name another)", async () => {
    await expect(
      handler(ev("setPromotionPolicy", "Org B", identity(["admin"], "Org A"))),
    ).rejects.toThrow(/AccessDeniedError/);
    expect(ddbMock.calls()).toHaveLength(0);
  });
});
