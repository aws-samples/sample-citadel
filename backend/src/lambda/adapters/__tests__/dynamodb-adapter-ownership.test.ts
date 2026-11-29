/**
 * DynamoDBAdapter ownership checks.
 *
 *  - deprovision reads the table's tags and deletes only when
 *    citadel:dataStoreId / citadel:orgId match the trusted record AND the
 *    table name equals the name recorded at creation.
 *  - provision never re-tags a pre-existing table.
 *  - preflight (CONNECT_EXISTING) refuses platform (citadel-*) tables,
 *    wildcard / ARN style names, and tables without the org ownership tag.
 */
import {
  DynamoDBClient,
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  ListTagsOfResourceCommand,
  TagResourceCommand,
} from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBAdapter } from "../dynamodb-adapter";
import { ProvisioningError } from "../errors";

const dynamoMock = mockClient(DynamoDBClient);

const REAL_ARN = "arn:aws:dynamodb:us-east-1:123456789012:table/tenant-table";

function tags(map: Record<string, string>) {
  return {
    Tags: Object.entries(map).map(([Key, Value]) => ({ Key, Value })),
  };
}

function trustedConfig(overrides: Record<string, unknown> = {}) {
  return {
    tableName: "tenant-table",
    dataStoreId: "ds-1",
    orgId: "org-1",
    recordedResourceArn:
      "arn:aws:dynamodb:us-east-1:000000000000:table/tenant-table",
    ...overrides,
  };
}

function mockExistingTable(tagMap: Record<string, string>) {
  dynamoMock.on(DescribeTableCommand).resolves({
    Table: { TableArn: REAL_ARN, TableStatus: "ACTIVE" },
  });
  dynamoMock.on(ListTagsOfResourceCommand).resolves(tags(tagMap));
}

describe("DynamoDBAdapter ownership", () => {
  const adapter = new DynamoDBAdapter();

  beforeEach(() => {
    dynamoMock.reset();
    dynamoMock.on(DeleteTableCommand).resolves({});
  });

  describe("deprovision", () => {
    it("deletes a table whose tags match the record and whose name equals the recorded name", async () => {
      mockExistingTable({
        "citadel:dataStoreId": "ds-1",
        "citadel:orgId": "org-1",
      });

      await adapter.deprovision!(trustedConfig(), undefined);

      const calls = dynamoMock.commandCalls(DeleteTableCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input.TableName).toBe("tenant-table");
      const tagCalls = dynamoMock.commandCalls(ListTagsOfResourceCommand);
      expect(tagCalls[0].args[0].input.ResourceArn).toBe(REAL_ARN);
    });

    it("refuses when citadel:dataStoreId belongs to another datastore", async () => {
      mockExistingTable({
        "citadel:dataStoreId": "ds-victim",
        "citadel:orgId": "org-1",
      });

      await expect(
        adapter.deprovision!(trustedConfig(), undefined),
      ).rejects.toThrow(/ownership/i);
      expect(dynamoMock.commandCalls(DeleteTableCommand)).toHaveLength(0);
    });

    it("refuses when citadel:orgId belongs to another organisation", async () => {
      mockExistingTable({
        "citadel:dataStoreId": "ds-1",
        "citadel:orgId": "org-victim",
      });

      await expect(
        adapter.deprovision!(trustedConfig(), undefined),
      ).rejects.toThrow(/ownership/i);
      expect(dynamoMock.commandCalls(DeleteTableCommand)).toHaveLength(0);
    });

    it("refuses when the table has no ownership tags", async () => {
      mockExistingTable({ ManagedBy: "citadel" });

      await expect(
        adapter.deprovision!(trustedConfig(), undefined),
      ).rejects.toThrow(/ownership/i);
      expect(dynamoMock.commandCalls(DeleteTableCommand)).toHaveLength(0);
    });

    it("refuses when config.tableName differs from the name recorded at creation, before any AWS call", async () => {
      await expect(
        adapter.deprovision!(
          trustedConfig({ tableName: "citadel-platform-table-prod" }),
          undefined,
        ),
      ).rejects.toThrow(/ownership/i);
      expect(dynamoMock.commandCalls(DeleteTableCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(DescribeTableCommand)).toHaveLength(0);
    });

    it("refuses when no resource was recorded at creation", async () => {
      await expect(
        adapter.deprovision!(
          trustedConfig({ recordedResourceArn: undefined }),
          undefined,
        ),
      ).rejects.toThrow(/ownership/i);
      expect(dynamoMock.commandCalls(DeleteTableCommand)).toHaveLength(0);
    });

    it("refuses (fails closed) when tags cannot be read", async () => {
      const denied = new Error("denied");
      denied.name = "AccessDeniedException";
      dynamoMock.on(DescribeTableCommand).rejects(denied);

      await expect(
        adapter.deprovision!(trustedConfig(), undefined),
      ).rejects.toThrow(/ownership/i);
      expect(dynamoMock.commandCalls(DeleteTableCommand)).toHaveLength(0);
    });

    it("is a no-op when the table is already gone", async () => {
      const gone = new Error("gone");
      gone.name = "ResourceNotFoundException";
      dynamoMock.on(DescribeTableCommand).rejects(gone);

      await expect(
        adapter.deprovision!(trustedConfig(), undefined),
      ).resolves.toBeUndefined();
      expect(dynamoMock.commandCalls(DeleteTableCommand)).toHaveLength(0);
    });

    it("reads every page of tags before deciding", async () => {
      dynamoMock.on(DescribeTableCommand).resolves({
        Table: { TableArn: REAL_ARN },
      });
      dynamoMock
        .on(ListTagsOfResourceCommand)
        .resolvesOnce({ ...tags({ ManagedBy: "citadel" }), NextToken: "n1" })
        .resolvesOnce(
          tags({ "citadel:dataStoreId": "ds-1", "citadel:orgId": "org-1" }),
        );

      await adapter.deprovision!(trustedConfig(), undefined);
      expect(dynamoMock.commandCalls(DeleteTableCommand)).toHaveLength(1);
    });
  });

  describe("provision", () => {
    const cfg = {
      tableName: "tenant-table",
      dataStoreId: "ds-1",
      orgId: "org-1",
    };
    const inUse = () => {
      const e = new Error("exists");
      e.name = "ResourceInUseException";
      return e;
    };

    it("fails on a name conflict with a foreign table and never re-tags it", async () => {
      dynamoMock.on(CreateTableCommand).rejects(inUse());
      mockExistingTable({
        "citadel:dataStoreId": "ds-victim",
        "citadel:orgId": "org-victim",
      });

      await expect(adapter.provision(cfg, undefined)).rejects.toBeInstanceOf(
        ProvisioningError,
      );
      expect(dynamoMock.commandCalls(TagResourceCommand)).toHaveLength(0);
    });

    it("fails on a name conflict with an untagged table and never tags it", async () => {
      dynamoMock.on(CreateTableCommand).rejects(inUse());
      const denied = new Error("denied");
      denied.name = "AccessDeniedException";
      dynamoMock.on(DescribeTableCommand).rejects(denied);

      await expect(adapter.provision(cfg, undefined)).rejects.toBeInstanceOf(
        ProvisioningError,
      );
      expect(dynamoMock.commandCalls(TagResourceCommand)).toHaveLength(0);
    });

    it("treats a conflict with a table already tagged for this datastore as idempotent success, without writing tags", async () => {
      dynamoMock.on(CreateTableCommand).rejects(inUse());
      mockExistingTable({
        "citadel:dataStoreId": "ds-1",
        "citadel:orgId": "org-1",
      });

      const result = await adapter.provision(cfg, undefined);
      expect(result.resourceArn).toContain("table/tenant-table");
      expect(dynamoMock.commandCalls(TagResourceCommand)).toHaveLength(0);
    });
  });
});
