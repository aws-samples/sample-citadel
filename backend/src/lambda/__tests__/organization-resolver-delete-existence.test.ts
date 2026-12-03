/**
 * deleteOrganization's existence check must not depend on one page of a Scan.
 * A filtered Scan returns at most 1 MB of rows per call, so on a large table the
 * org row can sit on a later page and the delete is refused as "not found". The
 * check is a key lookup on the table's partition key (orgId) instead.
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

jest.mock("../../utils/appsync-publish", () => ({
  invalidateUserSubscriptions: jest.fn().mockResolvedValue(undefined),
}));

// The live authority check has its own suite (organization-resolver-live-authority.test.ts);
// here it must not reach SSM or the membership table.
jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../organization-resolver";

const adminIdentity = {
  sub: "admin-1",
  "custom:role": "admin",
  "cognito:groups": ["admin"],
};

const deleteEvent = (orgId: string) => ({
  info: { fieldName: "deleteOrganization" },
  arguments: { orgId },
  identity: adminIdentity,
});

describe("deleteOrganization existence check", () => {
  beforeEach(() => {
    dynamoMock.reset();
    cognitoMock.reset();
    dynamoMock.on(GetCommand).resolves({ Item: undefined });
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(DeleteCommand).resolves({});
    // A Scan that answers with an empty first page and a continuation key,
    // as DynamoDB does when the org row is not on the first page.
    dynamoMock.on(ScanCommand).resolves({
      Items: [],
      LastEvaluatedKey: { orgId: "somewhere-else" },
    });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(BatchWriteCommand).resolves({ UnprocessedItems: {} });
    cognitoMock.on(ListUsersCommand).resolves({ Users: [] });
  });

  test("finds the org by key lookup, whatever page a Scan would have put it on", async () => {
    dynamoMock
      .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
      .resolves({ Item: { orgId: "org-1", name: "Operations" } });

    const result = await handler(deleteEvent("org-1"));

    expect(result.success).toBe(true);
    expect(dynamoMock.commandCalls(ScanCommand)).toHaveLength(0);
    const deleted = dynamoMock
      .commandCalls(DeleteCommand)
      .map((c) => c.args[0].input.Key?.orgId);
    expect(deleted).toContain("org-1");
  });

  test("an org that does not exist is reported as not found and nothing is deleted", async () => {
    await expect(handler(deleteEvent("missing"))).rejects.toThrow(
      'Organization with ID "missing" not found',
    );
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    expect(cognitoMock.commandCalls(ListUsersCommand)).toHaveLength(0);
  });

  test("a name reservation row is not an organisation: deleting its key is refused", async () => {
    dynamoMock
      .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "NAME#ops" } })
      .resolves({
        Item: {
          orgId: "NAME#ops",
          itemType: "name_reservation",
          name: "Operations",
        },
      });

    await expect(handler(deleteEvent("NAME#ops"))).rejects.toThrow(/not found/);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("a name tombstone row is not an organisation either", async () => {
    dynamoMock
      .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "NAME#ops" } })
      .resolves({
        Item: {
          orgId: "NAME#ops",
          itemType: "name_tombstone",
          name: "Operations",
        },
      });

    await expect(handler(deleteEvent("NAME#ops"))).rejects.toThrow(/not found/);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });
});
