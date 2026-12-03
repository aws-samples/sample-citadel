/**
 * Query.organizationTrustPolicy: admin-only, reuses the lazy-minted
 * organisation external id, reads the hop role ARNs from SSM and returns the
 * ready-to-paste trust policy. Fails closed when a hop role is not published.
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
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { GetParametersByPathCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);
const ssmMock = mockClient(SSMClient);

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("org-uuid-123") }));

// The live authority check has its own suite (organization-resolver-live-authority.test.ts);
// here it must not reach SSM or the membership table.
jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../organization-resolver";
import { __resetExternalIdCacheForTests } from "../../utils/external-id";
import { CROSS_ACCOUNT_HOPS } from "../../utils/cross-account-hops";

const PATH = "/citadel/test/cross-account-hops";
const ACCOUNT = "123456789012";
const STORED_ID = "stored-external-id-0123456789abcd";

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
  args: Record<string, unknown>,
  identity: Record<string, unknown>,
) => ({
  info: { fieldName: "organizationTrustPolicy" },
  arguments: args,
  identity,
});

function role(name: string): string {
  return `arn:aws:iam::${ACCOUNT}:role/${name}`;
}

const HOP_ROLE: Record<string, string> = {
  datastore: role("DataStoreResolverRole"),
  "import-invoke": role("AgentMessageHandlerRole"),
  "import-attest": role("AgentConfigResolverRole"),
  "import-test": role("AgentImportResolverRole"),
  "import-discover": role("AgentImportResolverRole"),
  "import-describe": role("AgentImportResolverRole"),
  "import-propose": role("AgentImportResolverRole"),
};

function params(hops: string[]): Array<{ Name: string; Value: string }> {
  return hops.map((hop) => ({
    Name: `${PATH}/${hop}`,
    Value: HOP_ROLE[hop],
  }));
}

function seedLiveOrgWithStoredId(): void {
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
  dynamoMock
    .on(GetCommand, {
      TableName: "test-orgs",
      Key: { orgId: "EXTERNAL_ID#Operations" },
    })
    .resolves({
      Item: { orgId: "EXTERNAL_ID#Operations", externalId: STORED_ID },
    });
}

describe("organization-resolver: organizationTrustPolicy", () => {
  beforeEach(() => {
    dynamoMock.reset();
    cognitoMock.reset();
    ssmMock.reset();
    __resetExternalIdCacheForTests();
    process.env.CROSS_ACCOUNT_HOPS_PARAMETER_PATH = PATH;
    dynamoMock.on(GetCommand).resolves({ Item: undefined });
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(DeleteCommand).resolves({});
    dynamoMock.on(ScanCommand).resolves({ Items: [] });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(BatchWriteCommand).resolves({ UnprocessedItems: {} });
    ssmMock
      .on(GetParametersByPathCommand)
      .resolves({ Parameters: params([...CROSS_ACCOUNT_HOPS]) });
  });

  afterEach(() => {
    delete process.env.CROSS_ACCOUNT_HOPS_PARAMETER_PATH;
    jest.restoreAllMocks();
  });

  test("an admin gets the org, the stored id, the principals and the document", async () => {
    seedLiveOrgWithStoredId();

    const result = (await handler(
      makeEvent({ orgId: "Operations" }, adminIdentity),
    )) as {
      orgId: string;
      externalId: string;
      principals: Array<{ hop: string; roleArn: string }>;
      document: string;
    };

    expect(result.orgId).toBe("Operations");
    expect(result.externalId).toBe(STORED_ID);
    expect(result.principals.map((p) => p.hop)).toEqual([
      ...CROSS_ACCOUNT_HOPS,
    ]);
    const doc = JSON.parse(result.document);
    expect(doc.Statement[0].Principal.AWS).toEqual([
      role("AgentConfigResolverRole"),
      role("AgentImportResolverRole"),
      role("AgentMessageHandlerRole"),
      role("DataStoreResolverRole"),
    ]);
    expect(doc.Statement[0].Action).toBe("sts:AssumeRole");
    expect(doc.Statement[0].Condition).toEqual({
      StringEquals: { "sts:ExternalId": STORED_ID },
    });
  });

  test("reuses the lazy mint: an id that does not exist yet is minted write-once", async () => {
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

    const result = (await handler(
      makeEvent({ orgId: "Operations" }, adminIdentity),
    )) as { externalId: string; document: string };

    const puts = dynamoMock
      .commandCalls(PutCommand)
      .filter((c) => c.args[0].input.Item?.orgId === "EXTERNAL_ID#Operations");
    expect(puts).toHaveLength(1);
    expect(puts[0].args[0].input.ConditionExpression).toBe(
      "attribute_not_exists(orgId)",
    );
    expect(result.externalId).toBe(puts[0].args[0].input.Item?.externalId);
    expect(JSON.parse(result.document).Statement[0].Condition).toEqual({
      StringEquals: { "sts:ExternalId": result.externalId },
    });
  });

  test("reads the hop parameters from the configured path, one level deep", async () => {
    seedLiveOrgWithStoredId();
    await handler(makeEvent({ orgId: "Operations" }, adminIdentity));

    const calls = ssmMock.commandCalls(GetParametersByPathCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.Path).toBe(PATH);
    expect(calls[0].args[0].input.Recursive).not.toBe(true);
  });

  test("follows SSM pagination", async () => {
    seedLiveOrgWithStoredId();
    ssmMock.reset();
    ssmMock
      .on(GetParametersByPathCommand, { Path: PATH, NextToken: undefined })
      .resolves({ Parameters: params(["datastore"]), NextToken: "page-2" })
      .on(GetParametersByPathCommand, { Path: PATH, NextToken: "page-2" })
      .resolves({
        Parameters: params(CROSS_ACCOUNT_HOPS.filter((h) => h !== "datastore")),
      });

    const result = (await handler(
      makeEvent({ orgId: "Operations" }, adminIdentity),
    )) as { principals: unknown[] };

    expect(result.principals).toHaveLength(CROSS_ACCOUNT_HOPS.length);
    expect(ssmMock.commandCalls(GetParametersByPathCommand)).toHaveLength(2);
  });

  test("a non-admin is refused before any DynamoDB or SSM call", async () => {
    await expect(
      handler(makeEvent({ orgId: "Operations" }, architectIdentity)),
    ).rejects.toThrow(/UnauthorizedError/);
    expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ssmMock.commandCalls(GetParametersByPathCommand)).toHaveLength(0);
  });

  test("an identity with no resolvable role is refused", async () => {
    await expect(
      handler(makeEvent({ orgId: "Operations" }, { sub: "x" })),
    ).rejects.toThrow(/UnauthorizedError/);
    expect(ssmMock.commandCalls(GetParametersByPathCommand)).toHaveLength(0);
  });

  test("a missing hop parameter is an explicit error, not a shorter principal list", async () => {
    seedLiveOrgWithStoredId();
    ssmMock.reset();
    ssmMock.on(GetParametersByPathCommand).resolves({
      Parameters: params(
        CROSS_ACCOUNT_HOPS.filter((h) => h !== "import-attest"),
      ),
    });

    await expect(
      handler(makeEvent({ orgId: "Operations" }, adminIdentity)),
    ).rejects.toThrow(/import-attest/);
  });

  test("no hop parameters at all is an explicit error", async () => {
    seedLiveOrgWithStoredId();
    ssmMock.reset();
    ssmMock.on(GetParametersByPathCommand).resolves({ Parameters: [] });

    await expect(
      handler(makeEvent({ orgId: "Operations" }, adminIdentity)),
    ).rejects.toThrow(/no execution role ARN is published/);
  });

  test("an SSM failure is surfaced and the id is not in the error", async () => {
    seedLiveOrgWithStoredId();
    ssmMock.reset();
    ssmMock.on(GetParametersByPathCommand).rejects(new Error("AccessDenied"));

    const error = await handler(
      makeEvent({ orgId: "Operations" }, adminIdentity),
    ).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain(STORED_ID);
  });

  test("an unset parameter path is an explicit configuration error", async () => {
    seedLiveOrgWithStoredId();
    delete process.env.CROSS_ACCOUNT_HOPS_PARAMETER_PATH;

    await expect(
      handler(makeEvent({ orgId: "Operations" }, adminIdentity)),
    ).rejects.toThrow(/CROSS_ACCOUNT_HOPS_PARAMETER_PATH/);
    expect(ssmMock.commandCalls(GetParametersByPathCommand)).toHaveLength(0);
  });

  test("an unknown organisation fails closed and mints nothing", async () => {
    await expect(
      handler(makeEvent({ orgId: "Ghost" }, adminIdentity)),
    ).rejects.toThrow(/does not exist/);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test("never logs the external id", async () => {
    seedLiveOrgWithStoredId();
    const spies = [
      jest.spyOn(console, "log").mockImplementation(() => undefined),
      jest.spyOn(console, "info").mockImplementation(() => undefined),
      jest.spyOn(console, "warn").mockImplementation(() => undefined),
      jest.spyOn(console, "error").mockImplementation(() => undefined),
      jest.spyOn(console, "debug").mockImplementation(() => undefined),
    ];

    await handler(makeEvent({ orgId: "Operations" }, adminIdentity));
    ssmMock.reset();
    ssmMock.on(GetParametersByPathCommand).resolves({ Parameters: [] });
    await handler(makeEvent({ orgId: "Operations" }, adminIdentity)).catch(
      () => undefined,
    );

    const logged = spies
      .flatMap((s) => s.mock.calls)
      .map((args) => JSON.stringify(args))
      .join("\n");
    expect(logged).not.toContain(STORED_ID);
  });
});
