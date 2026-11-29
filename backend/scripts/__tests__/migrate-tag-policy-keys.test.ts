/**
 * Tests for backend/scripts/migrate-tag-policy-keys.ts.
 *
 * Covers: dry-run writes nothing and names what it would write, apply copies
 * the row under the org-name key conditionally and keeps the legacy row,
 * name-keyed / orphan rows are skipped, and two legacy rows that resolve to
 * one name are reported as a conflict instead of picking a winner.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  DeleteCommand,
  GetCommand,
  PutCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import { runMigration, planRekey } from "../migrate-tag-policy-keys";

const ddbMock = mockClient(DynamoDBDocumentClient);
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = "test-orgs";

const policy = {
  requiredKeys: [{ key: "team" }],
  version: 2,
  updatedBy: "admin-1",
  updatedAt: "2026-10-04T06:00:00Z",
};
const legacyRow = (uuid: string) => ({
  orgId: `TAG_POLICY#${uuid}`,
  itemType: "tag_policy",
  policy,
});

function stubOrgs(orgs: Record<string, string>): void {
  for (const [orgId, name] of Object.entries(orgs)) {
    ddbMock.on(GetCommand, { TableName: TABLE, Key: { orgId } }).resolves({
      Item: { orgId, name },
    });
  }
}

function conditionalCheckFailed(): Error {
  const err = new Error("The conditional request failed");
  err.name = "ConditionalCheckFailedException";
  return err;
}

describe("migrate-tag-policy-keys", () => {
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(PutCommand).resolves({});
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  test("dry-run (default) writes nothing and prints what it would rewrite", async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [legacyRow("uuid-1")] });
    stubOrgs({ "uuid-1": "Operations" });

    const summary = await runMigration(docClient, TABLE, false);

    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(summary.found).toBe(1);
    expect(summary.rewritten).toBe(1);
    const printed = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).toContain("[DRY-RUN] would write TAG_POLICY#Operations");
    expect(printed).toContain("sample: TAG_POLICY#uuid-1");
  });

  test("apply copies the row under the org-name key with a create-only condition", async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [legacyRow("uuid-1")] });
    stubOrgs({ "uuid-1": "Operations" });

    const summary = await runMigration(docClient, TABLE, true);

    const puts = ddbMock.commandCalls(PutCommand);
    expect(puts).toHaveLength(1);
    expect(puts[0].args[0].input.Item).toEqual({
      orgId: "TAG_POLICY#Operations",
      itemType: "tag_policy",
      policy,
    });
    expect(puts[0].args[0].input.ConditionExpression).toBe(
      "attribute_not_exists(orgId)",
    );
    // The legacy row is kept: nothing is ever deleted.
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
    expect(summary.rewritten).toBe(1);
  });

  test("an existing canonical row is left untouched (idempotent re-run)", async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [legacyRow("uuid-1")] });
    stubOrgs({ "uuid-1": "Operations" });
    ddbMock.on(PutCommand).rejects(conditionalCheckFailed());

    const summary = await runMigration(docClient, TABLE, true);

    expect(summary.alreadyPresent).toBe(1);
    expect(summary.rewritten).toBe(0);
    expect(summary.errors).toBe(0);
  });

  test("skips rows whose key suffix is not an organisation row", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [
        {
          orgId: "TAG_POLICY#Operations",
          itemType: "tag_policy",
          policy,
        },
      ],
    });

    const summary = await runMigration(docClient, TABLE, true);

    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(summary.skipped).toBe(1);
  });

  test("two legacy rows that resolve to the same name are a conflict and are not written", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [legacyRow("uuid-1"), legacyRow("uuid-2")],
    });
    stubOrgs({ "uuid-1": "Operations", "uuid-2": "Operations" });

    const summary = await runMigration(docClient, TABLE, true);

    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(summary.conflicts).toBe(2);
  });

  test("planRekey does not treat a NAME# or TAG_POLICY# row as an organisation", async () => {
    ddbMock
      .on(GetCommand, { TableName: TABLE, Key: { orgId: "uuid-9" } })
      .resolves({
        Item: { orgId: "uuid-9", itemType: "name_reservation", name: "X" },
      });

    const plan = await planRekey(docClient, TABLE, [legacyRow("uuid-9")]);

    expect(plan[0].action).toBe("skip-not-uuid-keyed");
  });
});
