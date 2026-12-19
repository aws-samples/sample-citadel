/**
 * Tests for organization-resolver Lambda.
 *
 * Regression coverage for Issue #14 — "Team Management Add/Delete Organization
 * fails with 'Unknown field: undefined' (Lambda:Unhandled)":
 *   - Bug (a): the handler must dispatch on `event.info.fieldName` (the real
 *     AppSync $context shape), NOT `event.fieldName`. `makeEvent` below builds
 *     the REAL AppSync event so the dispatch path is exercised exactly as
 *     production sees it. (The previous helper produced a fake `{ fieldName }`
 *     object that agreed with the buggy resolver and masked the defect.)
 *   - Bug (b): `createOrganization` must never place `description: undefined`
 *     into the DynamoDB item — it must default to '' (matching
 *     project-resolver.ts `input.description || ''`) so PutCommand marshalling
 *     in the real (unmocked) client cannot throw.
 *
 * Decision 228b3cc8, pieces 2 and 3 — name uniqueness and reuse prevention:
 *   - `createOrganization` no longer does a Scan-then-Put for uniqueness
 *     (non-atomic, race-prone). It now does an atomic conditional Put of a
 *     `NAME#<name>` reservation row (`ConditionExpression:
 *     attribute_not_exists(orgId)`) in the SAME OrganisationTable, mirroring
 *     the write-once idiom used across this codebase.
 *   - `deleteOrganization` no longer leaves the name free for reuse: the
 *     reservation row is flipped to a permanent tombstone instead of being
 *     removed, and `createOrganization` rejects a tombstoned name with a
 *     clear message.
 */
// Env vars must be set BEFORE the resolver module loads — the resolver
// captures process.env values into top-level constants at import time.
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

// CIT-463: sweeping a membership row also closes that user's open streams.
const invalidateUserSubscriptionsMock = jest.fn();
jest.mock("../../utils/appsync-publish", () => ({
  invalidateUserSubscriptions: (...args: unknown[]) =>
    invalidateUserSubscriptionsMock(...args),
}));

// The live authority check has its own suite (organization-resolver-live-authority.test.ts);
// here it must not reach SSM or the membership table.
jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../organization-resolver";

/** Builds a ConditionalCheckFailedException the same way AWS SDK v3 does. */
function conditionalCheckFailed(): Error {
  const err = new Error("The conditional request failed");
  err.name = "ConditionalCheckFailedException";
  return err;
}

describe("organization-resolver", () => {
  beforeEach(() => {
    dynamoMock.reset();
    cognitoMock.reset();
    // Default: no existing reservation/tombstone row for any name, unless a
    // test overrides this with a more specific `.on(GetCommand, {...})` stub.
    dynamoMock.on(GetCommand).resolves({ Item: undefined });
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    // Defence-in-depth row-level Scan (finding 003a9234, mechanism 3):
    // default to "no existing org row with this name" unless a test
    // overrides this with a more specific `.on(ScanCommand, {...})` stub.
    dynamoMock.on(ScanCommand).resolves({ Items: [] });
    // Membership cleanup (decision 00d40a31): default to "no membership
    // rows for this org" unless a test overrides the Query stub.
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(BatchWriteCommand).resolves({ UnprocessedItems: {} });
    invalidateUserSubscriptionsMock.mockReset().mockResolvedValue(undefined);
  });

  // REAL AppSync $context shape: the field name lives under `info.fieldName`,
  // with `arguments` and `identity` alongside — matching project-resolver.test.ts
  // and docs/RESOLVER_GUIDE.md.
  const makeEvent = (
    fieldName: string,
    args: Record<string, unknown>,
    identity?: Record<string, unknown>,
  ) => ({
    info: { fieldName },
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

  describe("createOrganization — the all-organisations sentinel is reserved (CIT-744)", () => {
    // An organisation named like the sentinel would give its members a
    // custom:organization claim equal to it, the organisation under which the
    // seeder alone writes seed releases and pointers.
    test.each([
      "All Organizations",
      "all organizations",
      "  ALL  ORGANIZATIONS ",
    ])("refuses the name %j before any DynamoDB write", async (name) => {
      await expect(
        handler(
          makeEvent("createOrganization", { input: { name } }, adminIdentity),
        ),
      ).rejects.toThrow(/reserved/i);

      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    // The system organisation owns the shared seeded records. A member of an
    // organisation with that name would hold the claim that the shared-record
    // checks accept (CIT-880).
    test.each(["system", "System", "SYSTEM", "  sYsTem\t"])(
      "refuses the system organisation name %j before any DynamoDB write (CIT-880)",
      async (name) => {
        await expect(
          handler(
            makeEvent("createOrganization", { input: { name } }, adminIdentity),
          ),
        ).rejects.toThrow(/reserved/i);

        expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
        expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
      },
    );

    test("still creates an organisation whose name only contains the words", async () => {
      const result = await handler(
        makeEvent(
          "createOrganization",
          { input: { name: "All Organizations Inc" } },
          adminIdentity,
        ),
      );

      expect((result as { name: string }).name).toBe("All Organizations Inc");
    });
  });

  describe("createOrganization — admin authorization gate (finding c79cd4f6)", () => {
    // RED: a non-admin caller must be refused BEFORE any AWS call — zero
    // Cognito and zero DynamoDB calls on the refusal path.
    test("refuses a non-admin caller before any Cognito or DynamoDB call", async () => {
      await expect(
        handler(
          makeEvent(
            "createOrganization",
            { input: { name: "New Org" } },
            nonAdminIdentity,
          ),
        ),
      ).rejects.toThrow(/UnauthorizedError/);

      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(cognitoMock.commandCalls(ListUsersCommand)).toHaveLength(0);
    });

    // RED: identity that resolves to no role at all (no cognito:groups
    // claim) must also be refused — fail closed, never fail open.
    test("refuses when identity has no resolvable role", async () => {
      await expect(
        handler(
          makeEvent(
            "createOrganization",
            { input: { name: "New Org" } },
            { sub: "user-2" },
          ),
        ),
      ).rejects.toThrow(/UnauthorizedError/);

      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    // RED: identity-resolution failure (no identity object at all, e.g. an
    // IAM/unauthenticated-role invocation path) must refuse, not crash open.
    test("refuses when the event has no identity at all", async () => {
      const event = {
        info: { fieldName: "createOrganization" },
        arguments: { input: { name: "New Org" } },
      };
      await expect(handler(event)).rejects.toThrow(/UnauthorizedError/);

      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    // RED: a malformed custom:role claim (present but empty string) and no
    // groups must resolve to no role and be refused — fail closed on garbage
    // input. (custom:role is never a role signal anyway — CIT-213.)
    test("refuses when custom:role claim is malformed (empty string)", async () => {
      await expect(
        handler(
          makeEvent(
            "createOrganization",
            { input: { name: "New Org" } },
            { sub: "user-3", "custom:role": "" },
          ),
        ),
      ).rejects.toThrow(/UnauthorizedError/);

      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    // GREEN: an admin caller still succeeds through the full existing flow.
    test("allows an admin caller through to the existing create flow", async () => {
      const result = await handler(
        makeEvent(
          "createOrganization",
          { input: { name: "New Org" } },
          adminIdentity,
        ),
      );

      expect(result.orgId).toBe("org-uuid-123");
      // Two PutCommands: the name reservation row, then the org row itself.
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(3); // reservation, org row, external id row;
    });
  });

  describe("createOrganization", () => {
    test("creates organization when name is unique and preserves the description", async () => {
      const result = await handler(
        makeEvent(
          "createOrganization",
          { input: { name: "New Org", description: "A test org" } },
          adminIdentity,
        ),
      );

      expect(result.orgId).toBe("org-uuid-123");
      expect(result.name).toBe("New Org");
      expect(result.description).toBe("A test org");
      expect(result.createdAt).toBeDefined();

      const putCalls = dynamoMock.commandCalls(PutCommand);
      // Reservation row put first, org row put second.
      expect(putCalls).toHaveLength(3); // + the org external id row, issued last;
      const reservationItem = putCalls[0].args[0].input.Item as Record<
        string,
        unknown
      >;
      expect(reservationItem.orgId).toBe("NAME#New Org");
      expect(reservationItem.itemType).toBe("name_reservation");
      const orgItem = putCalls[1].args[0].input.Item as Record<string, unknown>;
      expect(orgItem.description).toBe("A test org");
    });

    test("creates organization with a blank description and writes NO undefined attribute", async () => {
      // `description` omitted from input -> resolver must default it to ''.
      const result = await handler(
        makeEvent(
          "createOrganization",
          { input: { name: "No Desc Org" } },
          adminIdentity,
        ),
      );

      expect(result.orgId).toBe("org-uuid-123");
      expect(result.name).toBe("No Desc Org");
      // Defaulted to '' (matches project-resolver.ts `input.description || ''`).
      expect(result.description).toBe("");

      // The org-row PutCommand Item must contain NO attribute whose value is
      // undefined. An undefined value throws during DynamoDB marshalling in
      // the real (unmocked) client and produced the Lambda:Unhandled error
      // in Issue #14.
      const putCalls = dynamoMock.commandCalls(PutCommand);
      expect(putCalls).toHaveLength(3); // + the org external id row, issued last;
      const item = putCalls[1].args[0].input.Item as Record<string, unknown>;
      expect(item.description).toBe("");
      const undefinedAttrs = Object.entries(item)
        .filter(([, v]) => v === undefined)
        .map(([k]) => k);
      expect(undefinedAttrs).toEqual([]);
    });

    // RATIFIED decision 228b3cc8, piece 2: uniqueness is now an ATOMIC
    // conditional put, not a Scan-then-Put. A duplicate name must be
    // rejected via the ConditionalCheckFailedException path, and NO org row
    // must ever be written when the reservation Put fails.
    test("throws when organization name already exists (conditional put rejected)", async () => {
      // Reservation put (the FIRST PutCommand in createOrganization) is
      // rejected with a ConditionalCheckFailedException, simulating a name
      // that is already reserved (live or otherwise).
      dynamoMock.on(PutCommand).rejectsOnce(conditionalCheckFailed());

      await expect(
        handler(
          makeEvent(
            "createOrganization",
            { input: { name: "Duplicate" } },
            adminIdentity,
          ),
        ),
      ).rejects.toThrow("already exists");

      // The reservation Put was attempted (and rejected) but the org row
      // Put must NEVER have been reached.
      const putCalls = dynamoMock.commandCalls(PutCommand);
      expect(putCalls).toHaveLength(1);
    });

    // THE GAP (finding 003a9234): a duplicate of a name that already has a
    // LIVE org row but NO NAME# reservation row (e.g. a seeded organisation
    // from before the reservation mechanism covered seeded rows, or any
    // drift between the org rows and the side table) must still be
    // rejected. The reservation GetCommand/PutCommand alone would see no
    // existing reservation and let this through — the row-level Scan
    // (mechanism 3, defence in depth) is what catches it. This is the exact
    // test that would have caught PR 159's gap: a duplicate of a SEEDED
    // name (no reservation row backing it), not merely a duplicate created
    // within the same test run (which always has a reservation row from its
    // own earlier create).
    test("rejects a duplicate of a SEEDED org name that has no NAME# reservation row (row-level defence in depth)", async () => {
      // No reservation row exists for "Default" (as would be the case for
      // a seeded org created before mechanism 1 shipped, or if the seeder
      // and resolver ever drift).
      dynamoMock.on(GetCommand).resolves({ Item: undefined });
      // But a live org row named "Default" already exists (e.g. org-000,
      // seeded by seed-organizations).
      dynamoMock
        .on(ScanCommand, {
          TableName: "test-orgs",
          FilterExpression: "#name = :name AND attribute_not_exists(itemType)",
          ExpressionAttributeNames: { "#name": "name" },
          ExpressionAttributeValues: { ":name": "Default" },
        })
        .resolves({
          Items: [
            {
              orgId: "org-000",
              name: "Default",
              description: "Default organisation",
              createdAt: "2024-01-01T00:00:00Z",
            },
          ],
        });

      await expect(
        handler(
          makeEvent(
            "createOrganization",
            { input: { name: "Default" } },
            adminIdentity,
          ),
        ),
      ).rejects.toThrow('Organization with name "Default" already exists');

      // The reservation Put must NEVER be reached — the row-level check
      // short-circuits before it.
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    // The row-level Scan must exclude NAME# reservation/tombstone rows from
    // its match — those carry `itemType` and must not be mistaken for a
    // live org row sharing the same `name` attribute value.
    test("row-level defence-in-depth Scan filters out itemType-bearing rows (reservation/tombstone), not just live orgs", async () => {
      await handler(
        makeEvent(
          "createOrganization",
          { input: { name: "Fresh Org" } },
          adminIdentity,
        ),
      );

      const scanCalls = dynamoMock.commandCalls(ScanCommand);
      const orgNameScan = scanCalls.find(
        (c) =>
          c.args[0].input.ExpressionAttributeValues?.[":name"] === "Fresh Org",
      );
      expect(orgNameScan).toBeDefined();
      expect(orgNameScan!.args[0].input.FilterExpression).toBe(
        "#name = :name AND attribute_not_exists(itemType)",
      );
    });

    // RACE: two concurrent creates for the same name — the conditional put
    // ensures at most one can win. This test simulates the loser's path by
    // asserting the reservation Put carries the correct
    // ConditionExpression, which is what DynamoDB evaluates atomically
    // server-side to prevent the race (this test cannot exercise real
    // concurrency against a mock, so it pins the CONTRACT: the put must be
    // conditional, not a preceding read-then-write).
    test("reservation put uses attribute_not_exists(orgId) as its ConditionExpression (atomic guard, not Scan-then-Put)", async () => {
      await handler(
        makeEvent(
          "createOrganization",
          { input: { name: "Race Org" } },
          adminIdentity,
        ),
      );

      const putCalls = dynamoMock.commandCalls(PutCommand);
      const reservationCall = putCalls.find(
        (c) =>
          (c.args[0].input.Item as Record<string, unknown>).orgId ===
          "NAME#Race Org",
      );
      expect(reservationCall).toBeDefined();
      expect(reservationCall!.args[0].input.ConditionExpression).toBe(
        "attribute_not_exists(orgId)",
      );
      // The reservation write itself is still a direct conditional Put, not
      // a Scan-then-Put — the uniqueness AUTHORITY remains atomic. (A Scan
      // now runs earlier as a defence-in-depth backstop — finding
      // 003a9234, mechanism 3 — but it is not what makes this Put safe
      // under concurrency; the ConditionExpression assertion above is.)
      const scanCalls = dynamoMock.commandCalls(ScanCommand);
      expect(scanCalls).toHaveLength(1);
      expect(scanCalls[0].args[0].input.FilterExpression).toBe(
        "#name = :name AND attribute_not_exists(itemType)",
      );
    });

    // RATIFIED decision 228b3cc8, piece 3: a tombstoned name (previously
    // used and deleted) must be rejected with a clear, distinguishable
    // message — and must never reach the reservation Put.
    test("rejects a tombstoned name with a clear message and does not attempt the reservation put", async () => {
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "NAME#Retired Org" },
        })
        .resolves({
          Item: {
            orgId: "NAME#Retired Org",
            itemType: "name_tombstone",
            name: "Retired Org",
            createdAt: "2024-01-01T00:00:00Z",
            tombstonedAt: "2024-02-01T00:00:00Z",
          },
        });

      await expect(
        handler(
          makeEvent(
            "createOrganization",
            { input: { name: "Retired Org" } },
            adminIdentity,
          ),
        ),
      ).rejects.toThrow(/previously used and deleted/);

      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    // A LIVE reservation (not yet tombstoned) for the same name must NOT be
    // short-circuited by the tombstone-check message — it must still reach
    // the conditional put path and surface as "already exists" via the
    // ConditionalCheckFailedException route (not the tombstone message).
    test("a live (non-tombstoned) reservation is NOT rejected by the tombstone check; falls through to the conditional put", async () => {
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "NAME#Live Org" },
        })
        .resolves({
          Item: {
            orgId: "NAME#Live Org",
            itemType: "name_reservation",
            name: "Live Org",
            reservedOrgId: "some-other-org-id",
            createdAt: "2024-01-01T00:00:00Z",
          },
        });
      // Reservation put (the FIRST PutCommand) is rejected — the name is
      // already actively reserved.
      dynamoMock.on(PutCommand).rejectsOnce(conditionalCheckFailed());

      await expect(
        handler(
          makeEvent(
            "createOrganization",
            { input: { name: "Live Org" } },
            adminIdentity,
          ),
        ),
      ).rejects.toThrow("already exists");
    });
  });

  describe("deleteOrganization — admin authorization gate (finding b4870abe)", () => {
    // RED: a non-admin caller must be refused BEFORE any AWS call — zero
    // Cognito and zero DynamoDB calls on the refusal path.
    test("refuses a non-admin caller before any Cognito or DynamoDB call", async () => {
      await expect(
        handler(
          makeEvent("deleteOrganization", { orgId: "org-1" }, nonAdminIdentity),
        ),
      ).rejects.toThrow(/UnauthorizedError/);

      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
      expect(cognitoMock.commandCalls(ListUsersCommand)).toHaveLength(0);
    });

    // RED: identity that resolves to no role at all (no cognito:groups
    // claim) must also be refused — fail closed, never fail open.
    test("refuses when identity has no resolvable role", async () => {
      await expect(
        handler(
          makeEvent(
            "deleteOrganization",
            { orgId: "org-1" },
            { sub: "user-2" },
          ),
        ),
      ).rejects.toThrow(/UnauthorizedError/);

      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });

    // RED: identity-resolution failure (no identity object at all, e.g. an
    // IAM/unauthenticated-role invocation path) must refuse, not crash open.
    test("refuses when the event has no identity at all", async () => {
      const event = {
        info: { fieldName: "deleteOrganization" },
        arguments: { orgId: "org-1" },
      };
      await expect(handler(event)).rejects.toThrow(/UnauthorizedError/);

      expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });

    // GREEN: an admin caller still succeeds through the full existing flow.
    test("allows an admin caller through to the existing delete flow", async () => {
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      cognitoMock.on(ListUsersCommand).resolves({ Users: [] });
      dynamoMock.on(DeleteCommand).resolves({});

      const result = await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      expect(result.success).toBe(true);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(2); // org row + external id row;
    });
  });

  describe("deleteOrganization", () => {
    // Orphan-user guard rationale (Issue #14, 2nd bug): the user↔org link lives
    // ONLY in the Cognito `custom:organization` user-pool attribute. Cognito
    // ListUsers supports server-side `Filter` on STANDARD attributes only — a
    // `custom:*` Filter raises InvalidParameterException ("Input fails to
    // satisfy the constraints") in the real service (aws-sdk-client-mock does
    // NOT enforce that constraint, which is exactly what masked the bug). The
    // resolver must therefore PAGINATE ListUsers and match attributes
    // client-side, failing closed on the first match.

    // (b): a delete SUCCEEDS when users exist in the pool but NONE carry
    // custom:organization === the org NAME — the resolver must discriminate on
    // the attribute value, not merely on "any users returned". The org's
    // orgId (a UUID) differs from its name, so a user still carrying the orgId
    // as its attribute value must NOT block the delete (Issue #19).
    test("deletes organization when no user matches the org name, then calls DeleteCommand", async () => {
      // Existence check returns the org row (name differs from orgId).
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      // Users exist but NONE carry custom:organization === 'Operations'.
      // 'other-1' still holds the orgId UUID — proving the guard keys off name.
      cognitoMock.on(ListUsersCommand).resolves({
        Users: [
          {
            Username: "other-1",
            Attributes: [{ Name: "custom:organization", Value: "org-1" }],
          },
          {
            Username: "diff-org",
            Attributes: [
              { Name: "custom:organization", Value: "different-org" },
            ],
          },
          { Username: "no-attr", Attributes: [] },
        ],
      });
      dynamoMock.on(DeleteCommand).resolves({});

      const result = await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      expect(result.success).toBe(true);
      // DeleteCommand ran exactly once.
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(2); // org row + external id row;
    });

    // (c): the ListUsers input must NOT contain a `custom:` attribute Filter —
    // that server-side filter is precisely what Cognito rejects.
    test("does NOT send a custom: attribute Filter to ListUsers", async () => {
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      cognitoMock.on(ListUsersCommand).resolves({ Users: [] });
      dynamoMock.on(DeleteCommand).resolves({});

      await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      const listUsersCalls = cognitoMock.commandCalls(ListUsersCommand);
      expect(listUsersCalls.length).toBeGreaterThanOrEqual(1);
      const listInput = listUsersCalls[0].args[0].input;
      expect(listInput.UserPoolId).toBe("us-east-1_testpool");
      const filterStr =
        listInput.Filter === undefined ? "" : String(listInput.Filter);
      expect(filterStr.includes("custom:")).toBe(false);
    });

    // (a): delete is BLOCKED (fail-closed) when a returned user's
    // custom:organization attribute equals the target org NAME.
    test("throws when a user custom:organization matches the org name, DeleteCommand NOT called", async () => {
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      cognitoMock.on(ListUsersCommand).resolves({
        Users: [
          {
            Username: "still-here-user",
            Attributes: [{ Name: "custom:organization", Value: "Operations" }],
          },
        ],
      });

      await expect(
        handler(
          makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
        ),
      ).rejects.toThrow(/user\(s\) still assigned/);

      // DeleteCommand must NOT have run.
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });

    // (a'): regression for Issue #19 — the guard must key off the org NAME,
    // not the orgId. A user whose custom:organization holds the orgId UUID
    // (which is NEVER what the attribute actually stores) must NOT block the
    // delete; the pre-fix code compared against orgId and would wrongly block
    // here while wrongly allowing the real name-valued case above.
    test("does NOT block on the orgId UUID (custom:organization stores the name, not the id)", async () => {
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      cognitoMock.on(ListUsersCommand).resolves({
        Users: [
          {
            Username: "carries-uuid",
            Attributes: [{ Name: "custom:organization", Value: "org-1" }],
          },
        ],
      });
      dynamoMock.on(DeleteCommand).resolves({});

      const result = await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      expect(result.success).toBe(true);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(2); // org row + external id row;
    });

    // (d): pagination — a match on the SECOND page must still block the delete.
    // Page 1 returns a non-matching user + PaginationToken; page 2 returns the
    // match. The resolver must follow the token and catch it.
    test("paginates ListUsers and blocks the delete on a second-page match", async () => {
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      cognitoMock
        .on(ListUsersCommand)
        .resolvesOnce({
          Users: [
            {
              Username: "other",
              Attributes: [
                { Name: "custom:organization", Value: "different-org" },
              ],
            },
          ],
          PaginationToken: "page-2-token",
        })
        .resolvesOnce({
          Users: [
            {
              Username: "matching-user",
              Attributes: [
                { Name: "custom:organization", Value: "Operations" },
              ],
            },
          ],
        });

      await expect(
        handler(
          makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
        ),
      ).rejects.toThrow(/user\(s\) still assigned/);

      // Both pages were fetched — the PaginationToken from page 1 was followed.
      expect(cognitoMock.commandCalls(ListUsersCommand)).toHaveLength(2);
      // And the delete was blocked.
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });

    test('throws "not found" and does NOT call Cognito when organization does not exist', async () => {
      // Existence check returns no row.
      dynamoMock.on(GetCommand).resolves({ Item: undefined });

      await expect(
        handler(
          makeEvent("deleteOrganization", { orgId: "missing" }, adminIdentity),
        ),
      ).rejects.toThrow("not found");

      // Cognito must NOT be consulted — existence check short-circuits first.
      // Pins the ordering invariant: existence-check → user-count check → delete.
      expect(cognitoMock.commandCalls(ListUsersCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });

    // RATIFIED decision 228b3cc8, piece 3: a successful delete must
    // TOMBSTONE the freed name (flip the reservation row), not merely
    // delete the org row and leave the name free.
    test("tombstones the name reservation row after a successful delete", async () => {
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      cognitoMock.on(ListUsersCommand).resolves({ Users: [] });
      dynamoMock.on(DeleteCommand).resolves({});

      const result = await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      expect(result.success).toBe(true);

      const updateCalls = dynamoMock.commandCalls(UpdateCommand);
      expect(updateCalls).toHaveLength(1);
      const updateInput = updateCalls[0].args[0].input;
      expect(updateInput.Key).toEqual({ orgId: "NAME#Operations" });
      expect(updateInput.ExpressionAttributeValues?.[":tombstone"]).toBe(
        "name_tombstone",
      );
    });

    // If tombstoning fails (e.g. no pre-existing reservation row for an org
    // created before this mechanism shipped), the delete must still be
    // reported as successful — the org row is already gone, and this is a
    // best-effort closure of the reuse gap, not a blocking step.
    test("delete still succeeds even if tombstoning the reservation row fails", async () => {
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      cognitoMock.on(ListUsersCommand).resolves({ Users: [] });
      dynamoMock.on(DeleteCommand).resolves({});
      dynamoMock.on(UpdateCommand).rejects(conditionalCheckFailed());

      const result = await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      expect(result.success).toBe(true);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(2); // org row + external id row;
    });
  });

  // decision 00d40a31 (option A): the UserOrgMembership table is the
  // authoritative user↔org store. A successful delete must sweep any
  // membership rows still pointing at the deleted org NAME via the
  // `orgName-index` GSI — best-effort, logged, never blocking the delete.
  describe("deleteOrganization — membership table cleanup (decision 00d40a31)", () => {
    function happyOrgRow() {
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      cognitoMock.on(ListUsersCommand).resolves({ Users: [] });
      dynamoMock.on(DeleteCommand).resolves({});
    }

    test("queries orgName-index on USER_ORG_MEMBERSHIP_TABLE by the deleted org NAME", async () => {
      happyOrgRow();

      await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      const queries = dynamoMock.commandCalls(QueryCommand);
      expect(queries).toHaveLength(1);
      const input = queries[0].args[0].input;
      expect(input.TableName).toBe("test-user-org-membership");
      expect(input.IndexName).toBe("orgName-index");
      expect(Object.values(input.ExpressionAttributeValues ?? {})).toContain(
        "Operations",
      );
    });

    test("batch-deletes every membership row returned by the index, keyed by sub", async () => {
      happyOrgRow();
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          { sub: "sub-a", orgName: "Operations" },
          { sub: "sub-b", orgName: "Operations" },
        ],
      });

      const result = await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      expect(result.success).toBe(true);
      const batches = dynamoMock.commandCalls(BatchWriteCommand);
      expect(batches).toHaveLength(1);
      const requests =
        batches[0].args[0].input.RequestItems?.["test-user-org-membership"];
      expect(requests).toEqual(
        expect.arrayContaining([
          { DeleteRequest: { Key: { sub: "sub-a" } } },
          { DeleteRequest: { Key: { sub: "sub-b" } } },
        ]),
      );
      expect(requests).toHaveLength(2);
    });

    test("chunks deletes into batches of at most 25 (DynamoDB BatchWriteItem limit)", async () => {
      happyOrgRow();
      const items = Array.from({ length: 30 }, (_, i) => ({
        sub: `sub-${i}`,
        orgName: "Operations",
      }));
      dynamoMock.on(QueryCommand).resolves({ Items: items });

      await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      const batches = dynamoMock.commandCalls(BatchWriteCommand);
      expect(batches).toHaveLength(2);
      const sizes = batches.map(
        (b) =>
          b.args[0].input.RequestItems?.["test-user-org-membership"]?.length,
      );
      expect(Math.max(...(sizes as number[]))).toBeLessThanOrEqual(25);
      expect((sizes as number[]).reduce((a, b) => a + b, 0)).toBe(30);
    });

    test("follows LastEvaluatedKey pagination on the index query", async () => {
      happyOrgRow();
      dynamoMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [{ sub: "sub-a", orgName: "Operations" }],
          LastEvaluatedKey: { sub: "sub-a", orgName: "Operations" },
        })
        .resolvesOnce({ Items: [{ sub: "sub-b", orgName: "Operations" }] });

      await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      const queries = dynamoMock.commandCalls(QueryCommand);
      expect(queries).toHaveLength(2);
      expect(queries[1].args[0].input.ExclusiveStartKey).toEqual({
        sub: "sub-a",
        orgName: "Operations",
      });
      const deleted = dynamoMock
        .commandCalls(BatchWriteCommand)
        .flatMap(
          (b) =>
            b.args[0].input.RequestItems?.["test-user-org-membership"] ?? [],
        );
      expect(deleted).toHaveLength(2);
    });

    test("no membership rows → no BatchWrite, delete still succeeds", async () => {
      happyOrgRow();

      const result = await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      expect(result.success).toBe(true);
      expect(dynamoMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
    });

    test("cleanup is best-effort: a Query failure is logged and the delete still succeeds", async () => {
      happyOrgRow();
      dynamoMock.on(QueryCommand).rejects(new Error("index unavailable"));
      const errSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      try {
        const result = await handler(
          makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
        );
        expect(result.success).toBe(true);
        expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(2); // org row + external id row;
        expect(errSpy).toHaveBeenCalled();
      } finally {
        errSpy.mockRestore();
      }
    });

    test("cleanup is best-effort: a BatchWrite failure is logged and the delete still succeeds", async () => {
      happyOrgRow();
      dynamoMock.on(QueryCommand).resolves({
        Items: [{ sub: "sub-a", orgName: "Operations" }],
      });
      dynamoMock.on(BatchWriteCommand).rejects(new Error("throttled"));
      const errSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      try {
        const result = await handler(
          makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
        );
        expect(result.success).toBe(true);
        expect(errSpy).toHaveBeenCalled();
      } finally {
        errSpy.mockRestore();
      }
    });

    test("invalidates the open streams of every swept sub, after its row is deleted (CIT-463)", async () => {
      happyOrgRow();
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          { sub: "sub-a", orgName: "Operations" },
          { sub: "sub-b", orgName: "Operations" },
        ],
      });
      const order: string[] = [];
      dynamoMock.on(BatchWriteCommand).callsFake(() => {
        order.push("batch-delete");
        return { UnprocessedItems: {} };
      });
      invalidateUserSubscriptionsMock.mockImplementation((sub: string) => {
        order.push(`invalidate:${sub}`);
        return Promise.resolve();
      });

      await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );

      expect(invalidateUserSubscriptionsMock).toHaveBeenCalledTimes(2);
      expect(invalidateUserSubscriptionsMock).toHaveBeenCalledWith("sub-a");
      expect(invalidateUserSubscriptionsMock).toHaveBeenCalledWith("sub-b");
      expect(order[0]).toBe("batch-delete");
    });

    test("a failed invalidation is logged and does not fail the delete (CIT-463)", async () => {
      happyOrgRow();
      dynamoMock.on(QueryCommand).resolves({
        Items: [{ sub: "sub-a", orgName: "Operations" }],
      });
      invalidateUserSubscriptionsMock.mockRejectedValue(
        new Error("appsync down"),
      );
      const errSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      try {
        const result = await handler(
          makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
        );
        expect(result.success).toBe(true);
        expect(errSpy).toHaveBeenCalled();
      } finally {
        errSpy.mockRestore();
      }
    });

    test("does not invalidate a sub whose row delete failed or was left unprocessed (CIT-463)", async () => {
      happyOrgRow();
      dynamoMock.on(QueryCommand).resolves({
        Items: [{ sub: "sub-a", orgName: "Operations" }],
      });
      dynamoMock.on(BatchWriteCommand).rejects(new Error("throttled"));
      const errSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      try {
        await handler(
          makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
        );
        // The row still exists, so the user is still a member: nothing to close.
        expect(invalidateUserSubscriptionsMock).not.toHaveBeenCalled();
      } finally {
        errSpy.mockRestore();
      }
    });

    test("no membership rows → nothing to invalidate (CIT-463)", async () => {
      happyOrgRow();
      await handler(
        makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
      );
      expect(invalidateUserSubscriptionsMock).not.toHaveBeenCalled();
    });

    test("cleanup runs only AFTER the org row is deleted (a blocked delete never touches membership rows)", async () => {
      dynamoMock
        .on(GetCommand, { TableName: "test-orgs", Key: { orgId: "org-1" } })
        .resolves({ Item: { orgId: "org-1", name: "Operations" } });
      cognitoMock.on(ListUsersCommand).resolves({
        Users: [
          {
            Username: "u1",
            Attributes: [{ Name: "custom:organization", Value: "Operations" }],
          },
        ],
      });

      await expect(
        handler(
          makeEvent("deleteOrganization", { orgId: "org-1" }, adminIdentity),
        ),
      ).rejects.toThrow(/still assigned/);

      expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
    });
  });

  test("throws a clear error naming the unknown field", async () => {
    // Dispatch must resolve the real field name from info.fieldName — an
    // unknown field yields 'Unknown field: <name>', never 'Unknown field: undefined'.
    await expect(handler(makeEvent("unknownField", {}))).rejects.toThrow(
      "Unknown field: unknownField",
    );
  });

  // ── CIT-042: Tag policy tests ────────────────────────────────────────

  const memberIdentity = {
    sub: "member-1",
    "custom:organization": "Operations",
    "cognito:groups": ["project_manager"],
  };
  const otherOrgIdentity = {
    sub: "outsider-1",
    "custom:organization": "DifferentOrg",
    "cognito:groups": ["project_manager"],
  };

  /** Stubs the org row `{ orgId: uuid } -> { name }` the resolver reads to map UUID -> name. */
  const stubOrgRow = (orgId: string, name: string): void => {
    dynamoMock
      .on(GetCommand, { TableName: "test-orgs", Key: { orgId } })
      .resolves({ Item: { orgId, name } });
  };

  describe("updateTagPolicy — admin update + read back", () => {
    test("admin creates a tag policy and the stored item is returned", async () => {
      stubOrgRow("org-uuid-123", "Operations");
      const result = await handler(
        makeEvent(
          "updateTagPolicy",
          {
            input: {
              orgId: "org-uuid-123",
              requiredKeys: [
                { key: "team", allowedValues: ["platform", "ml"] },
                { key: "cost-center" },
              ],
            },
          },
          adminIdentity,
        ),
      );

      expect(result).toMatchObject({
        requiredKeys: [
          { key: "team", allowedValues: ["platform", "ml"] },
          { key: "cost-center" },
        ],
        version: 1,
        updatedBy: "admin-1",
      });
      expect(result.updatedAt).toBeDefined();

      // Stored under the org NAME (the tenancy key the enforcement path
      // reads with), never under the UUID.
      const putCalls = dynamoMock.commandCalls(PutCommand);
      const policyPut = putCalls.find(
        (c) =>
          (c.args[0].input.Item as Record<string, unknown>).orgId ===
          "TAG_POLICY#Operations",
      );
      expect(policyPut).toBeDefined();
      expect(
        (policyPut!.args[0].input.Item as Record<string, unknown>).itemType,
      ).toBe("tag_policy");
      expect(
        putCalls.some(
          (c) =>
            (c.args[0].input.Item as Record<string, unknown>).orgId ===
            "TAG_POLICY#org-uuid-123",
        ),
      ).toBe(false);
    });

    test("an update over a legacy UUID-keyed row continues its version and writes the canonical key", async () => {
      const warnSpy = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      stubOrgRow("org-uuid-123", "Operations");
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "TAG_POLICY#org-uuid-123" },
        })
        .resolves({
          Item: {
            orgId: "TAG_POLICY#org-uuid-123",
            itemType: "tag_policy",
            policy: {
              requiredKeys: [{ key: "team" }],
              version: 3,
              updatedBy: "admin-0",
              updatedAt: "2026-10-04T06:00:00Z",
            },
          },
        });

      const result = await handler(
        makeEvent(
          "updateTagPolicy",
          {
            input: {
              orgId: "org-uuid-123",
              requiredKeys: [{ key: "team" }, { key: "cost-center" }],
            },
          },
          adminIdentity,
        ),
      );

      expect(result.version).toBe(4);
      const policyPut = dynamoMock
        .commandCalls(PutCommand)
        .find(
          (c) =>
            (c.args[0].input.Item as Record<string, unknown>).orgId ===
            "TAG_POLICY#Operations",
        );
      expect(policyPut).toBeDefined();
      // canonical row does not exist yet → create-if-absent, not a version match
      expect(policyPut!.args[0].input.ConditionExpression).toBe(
        "attribute_not_exists(orgId)",
      );
      expect(
        warnSpy.mock.calls.some((c) =>
          String(c[0]).includes("legacy_key_read"),
        ),
      ).toBe(true);
      warnSpy.mockRestore();
    });

    test("refuses to write a policy for an organisation that does not exist", async () => {
      await expect(
        handler(
          makeEvent(
            "updateTagPolicy",
            {
              input: {
                orgId: "org-missing",
                requiredKeys: [{ key: "team" }],
              },
            },
            adminIdentity,
          ),
        ),
      ).rejects.toThrow(/ValidationError.*organization/i);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });
  });

  describe("updateTagPolicy — authorization", () => {
    test("non-admin update is refused and no DDB write occurs", async () => {
      await expect(
        handler(
          makeEvent(
            "updateTagPolicy",
            {
              input: {
                orgId: "org-uuid-123",
                requiredKeys: [{ key: "team" }],
              },
            },
            nonAdminIdentity,
          ),
        ),
      ).rejects.toThrow(/UnauthorizedError/);

      // No PutCommand for the TAG_POLICY key should have been sent
      const putCalls = dynamoMock.commandCalls(PutCommand);
      const policyPut = putCalls.find(
        (c) =>
          (c.args[0].input.Item as Record<string, unknown>).orgId ===
          "TAG_POLICY#org-uuid-123",
      );
      expect(policyPut).toBeUndefined();
    });
  });

  describe("updateTagPolicy — validation errors", () => {
    test("rejects a policy with 11 required keys", async () => {
      const keys = Array.from({ length: 11 }, (_, i) => ({
        key: `key-${i}`,
      }));
      await expect(
        handler(
          makeEvent(
            "updateTagPolicy",
            { input: { orgId: "org-1", requiredKeys: keys } },
            adminIdentity,
          ),
        ),
      ).rejects.toThrow(/at most 10/);
    });

    test("rejects a policy with a key longer than 64 characters", async () => {
      await expect(
        handler(
          makeEvent(
            "updateTagPolicy",
            {
              input: {
                orgId: "org-1",
                requiredKeys: [{ key: "a".repeat(65) }],
              },
            },
            adminIdentity,
          ),
        ),
      ).rejects.toThrow(/1–64 characters/);
    });
  });

  describe("getTagPolicy — member read", () => {
    test("authenticated org member can read the tag policy", async () => {
      // Stub: org row exists so membership check can find the org name
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "org-uuid-123" },
        })
        .resolves({
          Item: { orgId: "org-uuid-123", name: "Operations" },
        });
      // Stub: the TAG_POLICY item exists
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "TAG_POLICY#Operations" },
        })
        .resolves({
          Item: {
            orgId: "TAG_POLICY#Operations",
            itemType: "tag_policy",
            policy: {
              requiredKeys: [{ key: "team", allowedValues: ["platform"] }],
              version: 1,
              updatedBy: "admin-1",
              updatedAt: "2026-10-04T06:00:00Z",
            },
          },
        });

      const result = await handler(
        makeEvent("getTagPolicy", { orgId: "org-uuid-123" }, memberIdentity),
      );

      expect(result).toMatchObject({
        requiredKeys: [{ key: "team", allowedValues: ["platform"] }],
        version: 1,
      });
    });

    test("returns null when no policy is configured (allow all)", async () => {
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "org-uuid-123" },
        })
        .resolves({
          Item: { orgId: "org-uuid-123", name: "Operations" },
        });
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "TAG_POLICY#Operations" },
        })
        .resolves({ Item: undefined });

      const result = await handler(
        makeEvent("getTagPolicy", { orgId: "org-uuid-123" }, memberIdentity),
      );

      expect(result).toBeNull();
    });
  });

  describe("getTagPolicy — key resolution", () => {
    test("an admin read resolves the org name and reads the canonical key", async () => {
      stubOrgRow("org-uuid-123", "Operations");
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "TAG_POLICY#Operations" },
        })
        .resolves({
          Item: {
            orgId: "TAG_POLICY#Operations",
            itemType: "tag_policy",
            policy: { requiredKeys: [{ key: "team" }], version: 2 },
          },
        });

      const result = await handler(
        makeEvent("getTagPolicy", { orgId: "org-uuid-123" }, adminIdentity),
      );

      expect(result).toMatchObject({ version: 2 });
    });

    test("falls back to the legacy UUID key and logs a deprecation warning", async () => {
      const warnSpy = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      stubOrgRow("org-uuid-123", "Operations");
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "TAG_POLICY#org-uuid-123" },
        })
        .resolves({
          Item: {
            orgId: "TAG_POLICY#org-uuid-123",
            itemType: "tag_policy",
            policy: { requiredKeys: [{ key: "team" }], version: 5 },
          },
        });

      const result = await handler(
        makeEvent("getTagPolicy", { orgId: "org-uuid-123" }, memberIdentity),
      );

      expect(result).toMatchObject({ version: 5 });
      expect(
        warnSpy.mock.calls.some((c) =>
          String(c[0]).includes("legacy_key_read"),
        ),
      ).toBe(true);
      warnSpy.mockRestore();
    });

    test("an admin read of an unknown organisation returns null", async () => {
      const result = await handler(
        makeEvent("getTagPolicy", { orgId: "org-missing" }, adminIdentity),
      );
      expect(result).toBeNull();
    });
  });

  describe("getTagPolicy — non-member refused", () => {
    test("non-member of the target org is refused", async () => {
      dynamoMock
        .on(GetCommand, {
          TableName: "test-orgs",
          Key: { orgId: "org-uuid-123" },
        })
        .resolves({
          Item: { orgId: "org-uuid-123", name: "Operations" },
        });

      await expect(
        handler(
          makeEvent(
            "getTagPolicy",
            { orgId: "org-uuid-123" },
            otherOrgIdentity,
          ),
        ),
      ).rejects.toThrow(/UnauthorizedError/);
    });
  });
});
