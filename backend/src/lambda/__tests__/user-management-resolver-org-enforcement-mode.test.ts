/**
 * listOrganizations — per-organisation enforcement mode projection (CIT-217).
 *
 * Admin callers see `enforcementMode` and `enforcementEffectiveAt` for every
 * organisation row; non-admin callers get null for both. A stored value that
 * is not in the allowlist projects as null (the read path ignores it too).
 */
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const cognitoMock = mockClient(CognitoIdentityProviderClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);

process.env.USER_POOL_ID = "test-pool";
process.env.ORGANISATION_TABLE = "test-orgs";

import { handler } from "../user-management-resolver";

type ResolverEvent = Parameters<typeof handler>[0];

interface OrganizationResult {
  orgId: string;
  name: string;
  enforcementMode?: string | null;
  enforcementEffectiveAt?: string | null;
}

const ORG_A = "11111111-1111-1111-1111-111111111111";
const ORG_B = "22222222-2222-2222-2222-222222222222";

const items = [
  {
    orgId: ORG_A,
    name: "Org A",
    createdAt: "2024-01-01T00:00:00Z",
    enforcementMode: "strict",
    enforcementEffectiveAt: "2026-02-01T00:00:00.000Z",
  },
  {
    orgId: ORG_B,
    name: "Org B",
    createdAt: "2024-01-01T00:00:00Z",
  },
];

function buildEvent(identity: ResolverEvent["identity"]): ResolverEvent {
  return {
    info: { fieldName: "listOrganizations" },
    identity,
    arguments: {} as ResolverEvent["arguments"],
  };
}

function adminEvent(): ResolverEvent {
  cognitoMock
    .on(AdminListGroupsForUserCommand, { Username: "admin-user" })
    .resolves({ Groups: [{ GroupName: "admin" }] });
  return buildEvent({
    username: "admin-user",
    claims: { "cognito:groups": ["admin"] },
  });
}

function memberEvent(): ResolverEvent {
  cognitoMock
    .on(AdminListGroupsForUserCommand, { Username: "alice" })
    .resolves({ Groups: [{ GroupName: "developer" }] });
  cognitoMock.on(AdminGetUserCommand, { Username: "alice" }).resolves({
    Username: "alice",
    UserAttributes: [{ Name: "custom:organization", Value: "Org A" }],
  });
  return buildEvent({ username: "alice", "custom:organization": "Org A" });
}

beforeEach(() => {
  cognitoMock.reset();
  dynamoMock.reset();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe("listOrganizations — enforcement mode projection", () => {
  test("admin sees the override and cutoff on an overridden org", async () => {
    dynamoMock.on(ScanCommand).resolves({ Items: items });
    const result = (await handler(adminEvent())) as OrganizationResult[];
    const a = result.find((o) => o.orgId === ORG_A);
    expect(a?.enforcementMode).toBe("strict");
    expect(a?.enforcementEffectiveAt).toBe("2026-02-01T00:00:00.000Z");
  });

  test("admin sees null for an org with no override", async () => {
    dynamoMock.on(ScanCommand).resolves({ Items: items });
    const result = (await handler(adminEvent())) as OrganizationResult[];
    const b = result.find((o) => o.orgId === ORG_B);
    expect(b?.enforcementMode).toBeNull();
    expect(b?.enforcementEffectiveAt).toBeNull();
  });

  test("non-admin caller gets null for both fields on their own org", async () => {
    dynamoMock.on(ScanCommand).resolves({ Items: items });
    const result = (await handler(memberEvent())) as OrganizationResult[];
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("Org A");
    expect(result[0].enforcementMode).toBeNull();
    expect(result[0].enforcementEffectiveAt).toBeNull();
  });

  test.each(["STRICT", "off", "", 3])(
    "an invalid stored mode %p projects as null for an admin",
    async (bad) => {
      dynamoMock.on(ScanCommand).resolves({
        Items: [{ ...items[0], enforcementMode: bad }],
      });
      const result = (await handler(adminEvent())) as OrganizationResult[];
      expect(result[0].enforcementMode).toBeNull();
    },
  );

  test("a non-string stored cutoff projects as null for an admin", async () => {
    dynamoMock.on(ScanCommand).resolves({
      Items: [{ ...items[0], enforcementEffectiveAt: 12345 }],
    });
    const result = (await handler(adminEvent())) as OrganizationResult[];
    expect(result[0].enforcementEffectiveAt).toBeNull();
  });

  test("sentinel rows are still filtered out", async () => {
    dynamoMock.on(ScanCommand).resolves({
      Items: [
        ...items,
        {
          orgId: "NAME#Org A",
          itemType: "name_reservation",
          name: "Org A",
          enforcementMode: "strict",
        },
      ],
    });
    const result = (await handler(adminEvent())) as OrganizationResult[];
    expect(result.map((o) => o.orgId).sort()).toEqual([ORG_A, ORG_B]);
  });
});

describe("listOrganizations — trusted cross-account ids projection (CIT-573)", () => {
  const withTrusted = [
    { ...items[0], trustedCrossAccountIds: ["333333333333", "222222222222"] },
    { ...items[1], trustedCrossAccountIds: ["not-an-id", 7] },
  ];

  test("admin sees the normalised allowlist; a row with none or junk projects as an empty list", async () => {
    dynamoMock.on(ScanCommand).resolves({ Items: withTrusted });
    const result = (await handler(adminEvent())) as Array<
      OrganizationResult & { trustedCrossAccountIds?: string[] | null }
    >;
    expect(
      result.find((o) => o.orgId === ORG_A)?.trustedCrossAccountIds,
    ).toEqual(["222222222222", "333333333333"]);
    expect(
      result.find((o) => o.orgId === ORG_B)?.trustedCrossAccountIds,
    ).toEqual([]);
  });

  test("a non-admin caller gets null", async () => {
    dynamoMock.on(ScanCommand).resolves({ Items: withTrusted });
    const result = (await handler(memberEvent())) as Array<
      OrganizationResult & { trustedCrossAccountIds?: string[] | null }
    >;
    expect(result[0].trustedCrossAccountIds).toBeNull();
  });
});
