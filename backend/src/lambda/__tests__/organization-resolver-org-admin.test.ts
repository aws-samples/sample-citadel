/**
 * Org-admin confinement for organization-resolver.ts (CIT-567 slice 2).
 *
 * An `org-admin` may change the settings of its OWN organisation: of the
 * organisation-resolver operations that is `updateTagPolicy`. Everything else
 * stays platform-admin only: createOrganization, deleteOrganization,
 * setOrganizationEnforcementMode, setOrganizationTrustedAccounts,
 * organizationExternalId, organizationTrustPolicy and Organization.externalId.
 *
 * The target organisation is the NAME mapped from the client-supplied orgId by
 * the resolver's own row read, compared with the caller's membership-derived
 * `custom:organization` claim. On every refusal no DynamoDB write was made.
 */
process.env.ORGANIZATIONS_TABLE = "test-orgs";
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("org-uuid-123") }));
jest.mock("../../utils/appsync-publish", () => ({
  invalidateUserSubscriptions: jest.fn(),
}));
jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../organization-resolver";

const makeEvent = (
  fieldName: string,
  args: Record<string, unknown>,
  identity: Record<string, unknown>,
) => ({ info: { fieldName }, arguments: args, identity });

const ORG_A_ID = "org-a-uuid";
const ORG_B_ID = "org-b-uuid";

const orgAdminOf = (org: string | undefined) => ({
  sub: "oa-1",
  "cognito:groups": ["org-admin"],
  ...(org ? { "custom:organization": org } : {}),
});
const platformAdmin = {
  sub: "admin-1",
  "cognito:groups": ["admin"],
  "custom:organization": "Org A",
};

const tagInput = (orgId: string) => ({
  input: { orgId, requiredKeys: [{ key: "team" }] },
});

beforeEach(() => {
  dynamoMock.reset();
  cognitoMock.reset();
  dynamoMock.on(PutCommand).resolves({});
  dynamoMock.on(GetCommand).resolves({});
  dynamoMock
    .on(GetCommand, { TableName: "test-orgs", Key: { orgId: ORG_A_ID } })
    .resolves({ Item: { orgId: ORG_A_ID, name: "Org A" } });
  dynamoMock
    .on(GetCommand, { TableName: "test-orgs", Key: { orgId: ORG_B_ID } })
    .resolves({ Item: { orgId: ORG_B_ID, name: "Org B" } });
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

function expectNoWrites(): void {
  const writes = dynamoMock
    .calls()
    .map((c) => c.args[0].constructor.name)
    .filter((n) => n !== "GetCommand");
  expect(writes).toEqual([]);
  expect(cognitoMock.calls()).toHaveLength(0);
}

describe("updateTagPolicy — org-admin", () => {
  test("allows an org-admin to write its own organisation's tag policy, under the NAME key", async () => {
    const out = (await handler(
      makeEvent("updateTagPolicy", tagInput(ORG_A_ID), orgAdminOf("Org A")),
    )) as { version: number };
    expect(out.version).toBe(1);
    const put = dynamoMock.commandCalls(PutCommand)[0].args[0].input;
    expect((put.Item as Record<string, unknown>).orgId).toBe(
      "TAG_POLICY#Org A",
    );
  });

  test("refuses an org-admin naming another organisation, with zero writes", async () => {
    await expect(
      handler(
        makeEvent("updateTagPolicy", tagInput(ORG_B_ID), orgAdminOf("Org A")),
      ),
    ).rejects.toThrow(/Access denied/);
    expectNoWrites();
  });

  test("refuses an org-admin naming an unknown organisation exactly as a foreign one (no existence oracle)", async () => {
    await expect(
      handler(
        makeEvent("updateTagPolicy", tagInput("nope"), orgAdminOf("Org A")),
      ),
    ).rejects.toThrow(/Access denied/);
    expectNoWrites();
  });

  test("refuses an org-admin whose token carries no organisation, with zero writes", async () => {
    await expect(
      handler(
        makeEvent("updateTagPolicy", tagInput(ORG_A_ID), orgAdminOf(undefined)),
      ),
    ).rejects.toThrow(/Access denied/);
    expectNoWrites();
  });

  test.each(["architect", "developer", "project_manager"])(
    "still refuses a %s caller at the role gate, with zero writes",
    async (group) => {
      await expect(
        handler(
          makeEvent("updateTagPolicy", tagInput(ORG_A_ID), {
            sub: "u",
            "cognito:groups": [group],
            "custom:organization": "Org A",
          }),
        ),
      ).rejects.toThrow(/UnauthorizedError/);
      expectNoWrites();
    },
  );

  test("platform admin is unchanged: may write any organisation's tag policy, and an unknown one still fails validation", async () => {
    const out = (await handler(
      makeEvent("updateTagPolicy", tagInput(ORG_B_ID), platformAdmin),
    )) as { version: number };
    expect(out.version).toBe(1);
    await expect(
      handler(makeEvent("updateTagPolicy", tagInput("nope"), platformAdmin)),
    ).rejects.toThrow(/ValidationError.*does not exist/);
  });
});

describe("platform-only operations still refuse an org-admin, with zero writes", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["createOrganization", { input: { name: "New Org" } }],
    ["deleteOrganization", { orgId: ORG_A_ID }],
    ["setOrganizationEnforcementMode", { orgId: ORG_A_ID, mode: "strict" }],
    [
      "setOrganizationTrustedAccounts",
      { orgId: ORG_A_ID, accountIds: ["111111111111"] },
    ],
    [
      "setOrganizationTrustedRoleArns",
      { orgId: ORG_A_ID, roleArns: ["arn:aws:iam::111111111111:role/x"] },
    ],
    ["organizationExternalId", { orgId: ORG_A_ID }],
    ["organizationTrustPolicy", { orgId: ORG_A_ID }],
  ];

  test.each(cases)("%s", async (fieldName, args) => {
    await expect(
      handler(makeEvent(fieldName, args, orgAdminOf("Org A"))),
    ).rejects.toThrow(/UnauthorizedError/);
    expectNoWrites();
  });

  test("Organization.externalId (field resolver) refuses an org-admin", async () => {
    await expect(
      handler({
        info: { fieldName: "externalId" },
        arguments: {},
        source: { orgId: ORG_A_ID },
        identity: orgAdminOf("Org A"),
      } as unknown as Parameters<typeof handler>[0]),
    ).rejects.toThrow(/UnauthorizedError/);
    expectNoWrites();
  });
});
