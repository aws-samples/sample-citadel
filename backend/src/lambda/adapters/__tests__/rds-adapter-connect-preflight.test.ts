/**
 * RdsAdapter.preflight (CONNECT_EXISTING): refuses platform names, wildcards,
 * a missing identifier and instances without the organisation ownership tag.
 */
import { RDSClient, DescribeDBInstancesCommand } from "@aws-sdk/client-rds";
import { mockClient } from "aws-sdk-client-mock";
import { RdsAdapter } from "../rds-adapter";

const rdsMock = mockClient(RDSClient);

function mockInstance(tagMap: Record<string, string>) {
  rdsMock.on(DescribeDBInstancesCommand).resolves({
    DBInstances: [
      {
        DBInstanceIdentifier: "tenant-db",
        DBInstanceArn: "arn:aws:rds:us-east-1:123456789012:db:tenant-db",
        TagList: Object.entries(tagMap).map(([Key, Value]) => ({ Key, Value })),
      },
    ],
  });
}

describe("RdsAdapter connect preflight", () => {
  const adapter = new RdsAdapter("postgres");

  beforeEach(() => {
    rdsMock.reset();
  });

  describe("preflight", () => {
    const ctx = {
      dataStoreId: "ds-1",
      orgId: "org-1",
      provisionMode: "CONNECT_EXISTING",
    };

    it("allows an instance carrying this organisation's ownership tag", async () => {
      mockInstance({ "citadel:orgId": "org-1" });
      await expect(
        adapter.preflight!({ dbInstanceIdentifier: "tenant-db" }, ctx),
      ).resolves.toBeUndefined();
    });

    it("refuses a platform instance named citadel-* without calling AWS", async () => {
      await expect(
        adapter.preflight!({ dbInstanceIdentifier: "citadel-core" }, ctx),
      ).rejects.toThrow(/ownership/i);
      expect(rdsMock.calls()).toHaveLength(0);
    });

    it("refuses a missing identifier (would widen the connect grant to db:*)", async () => {
      await expect(adapter.preflight!({}, ctx)).rejects.toThrow(
        /ownership|invalid/i,
      );
      expect(rdsMock.calls()).toHaveLength(0);
    });

    it.each([
      "*",
      "tenant-*",
      "arn:aws:rds:us-east-1:123456789012:db:x",
      "a?b",
    ])("refuses wildcard or ARN-style identifier %s", async (id) => {
      await expect(
        adapter.preflight!({ dbInstanceIdentifier: id }, ctx),
      ).rejects.toThrow(/ownership|invalid/i);
      expect(rdsMock.calls()).toHaveLength(0);
    });

    it("refuses an untagged instance", async () => {
      mockInstance({ Team: "x" });
      await expect(
        adapter.preflight!({ dbInstanceIdentifier: "tenant-db" }, ctx),
      ).rejects.toThrow(/ownership/i);
    });

    it("refuses an instance tagged for another organisation", async () => {
      mockInstance({ "citadel:orgId": "org-other" });
      await expect(
        adapter.preflight!({ dbInstanceIdentifier: "tenant-db" }, ctx),
      ).rejects.toThrow(/ownership/i);
    });

    it("does not touch AWS for CREATE_NEW", async () => {
      await expect(
        adapter.preflight!(
          { dbInstanceIdentifier: "tenant-db" },
          { ...ctx, provisionMode: "CREATE_NEW" },
        ),
      ).resolves.toBeUndefined();
      expect(rdsMock.calls()).toHaveLength(0);
    });
  });
});
