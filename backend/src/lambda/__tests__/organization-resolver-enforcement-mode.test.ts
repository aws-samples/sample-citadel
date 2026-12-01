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
    dynamoMock.on(UpdateCommand).resolves({
      Attributes: {
        orgId: ORG,
        name: "acme",
        description: "",
        createdAt: "2026-01-01T00:00:00.000Z",
        enforcementMode: "strict",
        enforcementEffectiveAt: "2026-02-01T00:00:00.000Z",
      },
    });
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
    });

    test.each(["STRICT", "off", "", 3])(
      "an invalid mode %p is rejected before any write",
      async (mode) => {
        await expect(
          handler(makeEvent({ orgId: ORG, mode }, adminIdentity)),
        ).rejects.toThrow(/ValidationError/);
        expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
      },
    );

    test("a missing orgId is rejected before any write", async () => {
      await expect(
        handler(makeEvent({ mode: "strict" }, adminIdentity)),
      ).rejects.toThrow(/ValidationError/);
      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    test("returns the organisation with the override and cutoff", async () => {
      const result = await handler(
        makeEvent({ orgId: ORG, mode: "strict" }, adminIdentity),
      );
      expect(result).toEqual({
        orgId: ORG,
        name: "acme",
        description: "",
        createdAt: "2026-01-01T00:00:00.000Z",
        enforcementMode: "strict",
        enforcementEffectiveAt: "2026-02-01T00:00:00.000Z",
      });
    });
  });
});
