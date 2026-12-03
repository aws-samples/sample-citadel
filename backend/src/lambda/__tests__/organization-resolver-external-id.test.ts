/**
 * Organisation external id: admin-only read (`organizationExternalId` query and
 * the `Organization.externalId` field), lazy minting, write-once convergence,
 * issuance at organisation creation and cleanup at deletion.
 */
process.env.ORGANIZATIONS_TABLE = "test-orgs";
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";

import {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  GetCommand,
  ScanCommand,
  QueryCommand,
  BatchWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("org-uuid-123") }));

// The live authority check has its own suite (organization-resolver-live-authority.test.ts);
// here it must not reach SSM or the membership table.
jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../organization-resolver";
import { __resetExternalIdCacheForTests } from "../../utils/external-id";

const adminIdentity = {
  sub: "admin-1",
  "custom:role": "admin",
  "cognito:groups": ["admin"],
};
const architectIdentity = {
  sub: "user-1",
  "cognito:groups": ["architect"],
};

const makeEvent = (
  fieldName: string,
  args: Record<string, unknown>,
  identity: Record<string, unknown>,
  source?: Record<string, unknown>,
) => ({
  info: { fieldName },
  arguments: args,
  identity,
  ...(source ? { source } : {}),
});

function conditionalCheckFailed(): Error {
  const err = new Error("The conditional request failed");
  err.name = "ConditionalCheckFailedException";
  return err;
}

function seedLiveOrg(): void {
  dynamoMock
    .on(GetCommand, {
      TableName: "test-orgs",
      Key: { orgId: "NAME#Operations" },
    })
    .resolves({
      Item: {
        orgId: "NAME#Operations",
        itemType: "name_reservation",
        name: "Operations",
      },
    });
}

function externalIdPuts(): Array<Record<string, unknown>> {
  return dynamoMock
    .commandCalls(PutCommand)
    .map((c) => c.args[0].input.Item as Record<string, unknown>)
    .filter((i) => i.orgId === "EXTERNAL_ID#Operations");
}

describe("organization-resolver: organization external id", () => {
  beforeEach(() => {
    dynamoMock.reset();
    cognitoMock.reset();
    __resetExternalIdCacheForTests();
    dynamoMock.on(GetCommand).resolves({ Item: undefined });
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(DeleteCommand).resolves({});
    dynamoMock.on(ScanCommand).resolves({ Items: [] });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(BatchWriteCommand).resolves({ UnprocessedItems: {} });
  });

  describe("organizationExternalId query", () => {
    test("an admin reads the id; it is minted lazily, write-once, on first read", async () => {
      seedLiveOrg();

      const id = await handler(
        makeEvent(
          "organizationExternalId",
          { orgId: "Operations" },
          adminIdentity,
        ),
      );

      expect(typeof id).toBe("string");
      expect(id as string).toMatch(/^[A-Za-z0-9_-]{32}$/);
      const puts = dynamoMock
        .commandCalls(PutCommand)
        .filter(
          (c) => c.args[0].input.Item?.orgId === "EXTERNAL_ID#Operations",
        );
      expect(puts).toHaveLength(1);
      expect(puts[0].args[0].input.ConditionExpression).toBe(
        "attribute_not_exists(orgId)",
      );
      expect(puts[0].args[0].input.Item?.externalId).toBe(id);
    });

    test("resolves an organisation UUID to the name-keyed row", async () => {
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "org-uuid-123" },
        })
        .resolves({ Item: { orgId: "org-uuid-123", name: "Operations" } });

      const id = await handler(
        makeEvent(
          "organizationExternalId",
          { orgId: "org-uuid-123" },
          adminIdentity,
        ),
      );

      expect(externalIdPuts()).toHaveLength(1);
      expect(externalIdPuts()[0].externalId).toBe(id);
    });

    test("returns the stored id without writing when one was already issued", async () => {
      seedLiveOrg();
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "EXTERNAL_ID#Operations" },
        })
        .resolves({
          Item: {
            orgId: "EXTERNAL_ID#Operations",
            externalId: "stored-id-0001",
          },
        });

      const id = await handler(
        makeEvent(
          "organizationExternalId",
          { orgId: "Operations" },
          adminIdentity,
        ),
      );

      expect(id).toBe("stored-id-0001");
      expect(externalIdPuts()).toHaveLength(0);
    });

    test("converges on the winner's id when a concurrent mint wins the conditional put", async () => {
      seedLiveOrg();
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "EXTERNAL_ID#Operations" },
        })
        .resolvesOnce({ Item: undefined })
        .resolves({
          Item: {
            orgId: "EXTERNAL_ID#Operations",
            externalId: "winner-id-0001",
          },
        });
      dynamoMock.on(PutCommand).rejects(conditionalCheckFailed());

      const id = await handler(
        makeEvent(
          "organizationExternalId",
          { orgId: "Operations" },
          adminIdentity,
        ),
      );

      expect(id).toBe("winner-id-0001");
    });

    test("refuses a non-admin caller before any DynamoDB call", async () => {
      await expect(
        handler(
          makeEvent(
            "organizationExternalId",
            { orgId: "Operations" },
            architectIdentity,
          ),
        ),
      ).rejects.toThrow(/UnauthorizedError/);
      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("refuses an identity with no resolvable role", async () => {
      await expect(
        handler(
          makeEvent(
            "organizationExternalId",
            { orgId: "Operations" },
            { sub: "x" },
          ),
        ),
      ).rejects.toThrow(/UnauthorizedError/);
    });

    test("fails closed for an unknown organisation and writes nothing", async () => {
      await expect(
        handler(
          makeEvent(
            "organizationExternalId",
            { orgId: "Ghost" },
            adminIdentity,
          ),
        ),
      ).rejects.toThrow(/does not exist/);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    test("never logs the id", async () => {
      seedLiveOrg();
      const spies = [
        jest.spyOn(console, "log").mockImplementation(() => undefined),
        jest.spyOn(console, "info").mockImplementation(() => undefined),
        jest.spyOn(console, "warn").mockImplementation(() => undefined),
        jest.spyOn(console, "error").mockImplementation(() => undefined),
      ];
      const id = (await handler(
        makeEvent(
          "organizationExternalId",
          { orgId: "Operations" },
          adminIdentity,
        ),
      )) as string;
      for (const spy of spies) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(id);
        spy.mockRestore();
      }
    });
  });

  describe("Organization.externalId field", () => {
    test("an admin resolves the field from the parent org", async () => {
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "org-uuid-123" },
        })
        .resolves({ Item: { orgId: "org-uuid-123", name: "Operations" } });

      const id = await handler(
        makeEvent("externalId", {}, adminIdentity, {
          orgId: "org-uuid-123",
          name: "Operations",
        }),
      );

      expect(id as string).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(externalIdPuts()).toHaveLength(1);
    });

    test("a non-admin is refused", async () => {
      await expect(
        handler(
          makeEvent("externalId", {}, architectIdentity, {
            orgId: "org-uuid-123",
          }),
        ),
      ).rejects.toThrow(/UnauthorizedError/);
      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
    });
  });

  describe("lifecycle", () => {
    test("createOrganization issues the organisation's id (conditional put, keyed by name)", async () => {
      await handler(
        makeEvent(
          "createOrganization",
          { input: { name: "Operations" } },
          adminIdentity,
        ),
      );

      const puts = externalIdPuts();
      expect(puts).toHaveLength(1);
      expect(puts[0].externalId).toMatch(/^[A-Za-z0-9_-]{32}$/);
    });

    test("createOrganization still succeeds when issuing the id fails (lazy mint is the backstop)", async () => {
      const err = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      dynamoMock.on(PutCommand).callsFake(async (input) => {
        if (input.Item?.orgId === "EXTERNAL_ID#Operations") {
          throw new Error("boom");
        }
        return {};
      });

      const created = await handler(
        makeEvent(
          "createOrganization",
          { input: { name: "Operations" } },
          adminIdentity,
        ),
      );

      expect(created).toMatchObject({ name: "Operations" });
      expect(err).toHaveBeenCalled();
      err.mockRestore();
    });

    test("deleteOrganization removes the external id row", async () => {
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "org-uuid-123" },
        })
        .resolves({
          Item: { orgId: "org-uuid-123", name: "Operations", createdAt: "x" },
        });
      cognitoMock.on(ListUsersCommand).resolves({ Users: [] });

      await handler(
        makeEvent(
          "deleteOrganization",
          { orgId: "org-uuid-123" },
          adminIdentity,
        ),
      );

      const deleted = dynamoMock
        .commandCalls(DeleteCommand)
        .map((c) => c.args[0].input.Key?.orgId);
      expect(deleted).toContain("EXTERNAL_ID#Operations");
    });
  });
});
