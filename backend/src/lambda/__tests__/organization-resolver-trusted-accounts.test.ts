/**
 * setOrganizationTrustedAccounts (CIT-573 slice 1, closed by CIT-651): the
 * account-level allowlist no longer exempts anything. The mutation stays in
 * the schema so existing clients get a clear refusal instead of a schema
 * error, and it rejects every call with a message that names the replacement,
 * setOrganizationTrustedRoleArns. Authorisation runs first, so a caller who
 * may not administer the allowlist learns nothing.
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

// The live authority check has its own suite (organization-resolver-live-authority.test.ts).
jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../organization-resolver";

const ORG = "11111111-1111-4111-8111-111111111111";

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

function expectNoWrites() {
  expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  expect(mockWriteAuditRow).not.toHaveBeenCalled();
}

describe("setOrganizationTrustedAccounts (retired by CIT-651)", () => {
  beforeEach(() => {
    dynamoMock.reset();
    dynamoMock.on(GetCommand).resolves({ Item: undefined });
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({ Attributes: {} });
    mockWriteAuditRow.mockReset();
    mockWriteAuditRow.mockResolvedValue("finding-1");
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  test("a non-admin is refused as unauthorised, not told about the replacement", async () => {
    await expect(
      handler(
        makeEvent(
          { orgId: ORG, accountIds: ["222222222222"] },
          nonAdminIdentity,
        ),
      ),
    ).rejects.toThrow(/UnauthorizedError/);
    expectNoWrites();
  });

  test("a caller with no identity is refused", async () => {
    await expect(
      handler({
        info: { fieldName: "setOrganizationTrustedAccounts" },
        arguments: { orgId: ORG, accountIds: ["222222222222"] },
      } as never),
    ).rejects.toThrow(/UnauthorizedError/);
    expectNoWrites();
  });

  test("an admin is refused with a message that names the new mutation", async () => {
    await expect(
      handler(
        makeEvent({ orgId: ORG, accountIds: ["222222222222"] }, adminIdentity),
      ),
    ).rejects.toThrow(/setOrganizationTrustedRoleArns/);
    expectNoWrites();
  });

  test.each([
    ["a list of accounts", ["222222222222", "444455556666"]],
    ["an empty list", []],
    ["a malformed list", ["nope"]],
    ["no list", undefined],
  ])(
    "%s creates no exemption and writes nothing",
    async (_label, accountIds) => {
      await expect(
        handler(makeEvent({ orgId: ORG, accountIds }, adminIdentity)),
      ).rejects.toThrow(/no longer|role ARN/);
      expectNoWrites();
    },
  );
});
