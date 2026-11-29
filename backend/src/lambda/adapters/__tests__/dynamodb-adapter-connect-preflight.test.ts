/**
 * DynamoDBAdapter.preflight (CONNECT_EXISTING): refuses platform (citadel-*)
 * tables, wildcard / ARN style names and tables without the organisation
 * ownership tag.
 */
import {
  DynamoDBClient,
  DescribeTableCommand,
  ListTagsOfResourceCommand,
} from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBAdapter } from "../dynamodb-adapter";

const dynamoMock = mockClient(DynamoDBClient);

const REAL_ARN = "arn:aws:dynamodb:us-east-1:123456789012:table/tenant-table";

function tags(map: Record<string, string>) {
  return {
    Tags: Object.entries(map).map(([Key, Value]) => ({ Key, Value })),
  };
}

function mockExistingTable(tagMap: Record<string, string>) {
  dynamoMock.on(DescribeTableCommand).resolves({
    Table: { TableArn: REAL_ARN, TableStatus: "ACTIVE" },
  });
  dynamoMock.on(ListTagsOfResourceCommand).resolves(tags(tagMap));
}

describe("DynamoDBAdapter connect preflight", () => {
  const adapter = new DynamoDBAdapter();

  beforeEach(() => {
    dynamoMock.reset();
  });

  describe("preflight", () => {
    const ctx = {
      dataStoreId: "ds-1",
      orgId: "org-1",
      provisionMode: "CONNECT_EXISTING",
    };

    it("allows a table carrying this organisation's ownership tag", async () => {
      mockExistingTable({ "citadel:orgId": "org-1" });
      await expect(
        adapter.preflight!({ tableName: "tenant-table" }, ctx),
      ).resolves.toBeUndefined();
    });

    it("refuses a platform table named citadel-* without calling AWS", async () => {
      await expect(
        adapter.preflight!({ tableName: "citadel-worker-state-prod" }, ctx),
      ).rejects.toThrow(/ownership/i);
      expect(dynamoMock.calls()).toHaveLength(0);
    });

    it("refuses the platform prefix regardless of case", async () => {
      await expect(
        adapter.preflight!({ tableName: "Citadel-Agents" }, ctx),
      ).rejects.toThrow(/ownership/i);
      expect(dynamoMock.calls()).toHaveLength(0);
    });

    it.each([
      "*",
      "tenant-*",
      "arn:aws:dynamodb:us-east-1:123456789012:table/other",
      "table/other",
      "a?b",
    ])(
      "refuses wildcard or ARN-style name %s without calling AWS",
      async (name) => {
        await expect(
          adapter.preflight!({ tableName: name }, ctx),
        ).rejects.toThrow(/ownership|invalid/i);
        expect(dynamoMock.calls()).toHaveLength(0);
      },
    );

    it("refuses an untagged table", async () => {
      mockExistingTable({ Team: "x" });
      await expect(
        adapter.preflight!({ tableName: "tenant-table" }, ctx),
      ).rejects.toThrow(/ownership/i);
    });

    it("refuses a table tagged for another organisation", async () => {
      mockExistingTable({ "citadel:orgId": "org-other" });
      await expect(
        adapter.preflight!({ tableName: "tenant-table" }, ctx),
      ).rejects.toThrow(/ownership/i);
    });

    it("refuses when the table cannot be described (fail closed)", async () => {
      const denied = new Error("denied");
      denied.name = "AccessDeniedException";
      dynamoMock.on(DescribeTableCommand).rejects(denied);
      await expect(
        adapter.preflight!({ tableName: "tenant-table" }, ctx),
      ).rejects.toThrow(/ownership/i);
    });

    it("refuses CONNECT_EXISTING with no table name", async () => {
      await expect(adapter.preflight!({}, ctx)).rejects.toThrow(
        /ownership|invalid/i,
      );
    });

    it("does not touch AWS for CREATE_NEW (provision handles conflicts)", async () => {
      await expect(
        adapter.preflight!(
          { tableName: "tenant-table" },
          { ...ctx, provisionMode: "CREATE_NEW" },
        ),
      ).resolves.toBeUndefined();
      expect(dynamoMock.calls()).toHaveLength(0);
    });
  });
});
