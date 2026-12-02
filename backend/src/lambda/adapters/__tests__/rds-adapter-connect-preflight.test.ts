/**
 * RdsAdapter.preflight (CONNECT_EXISTING): refuses wildcards, a missing
 * identifier, instances without the organisation ownership tag, and a
 * platform name unless the tags name this very datastore.
 */
import { RDSClient, DescribeDBInstancesCommand } from "@aws-sdk/client-rds";
import { mockClient } from "aws-sdk-client-mock";
import { RdsAdapter } from "../rds-adapter";

const rdsMock = mockClient(RDSClient);

function mockInstance(tagMap: Record<string, string>, id = "tenant-db") {
  rdsMock.on(DescribeDBInstancesCommand).resolves({
    DBInstances: [
      {
        DBInstanceIdentifier: id,
        DBInstanceArn: `arn:aws:rds:us-east-1:123456789012:db:${id}`,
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

    it("refuses a platform instance named citadel-* that does not name this datastore", async () => {
      mockInstance({ "citadel:orgId": "org-1" }, "citadel-core");
      await expect(
        adapter.preflight!({ dbInstanceIdentifier: "citadel-core" }, ctx),
      ).rejects.toThrow(/ownership/i);
    });

    it("refuses a platform instance named citadel-* provisioned for another datastore", async () => {
      mockInstance(
        { "citadel:orgId": "org-1", "citadel:dataStoreId": "ds-other" },
        "citadel-core",
      );
      await expect(
        adapter.preflight!({ dbInstanceIdentifier: "citadel-core" }, ctx),
      ).rejects.toThrow(/ownership/i);
    });

    it("allows a platform-named instance whose tags name this datastore and organisation", async () => {
      mockInstance(
        { "citadel:orgId": "org-1", "citadel:dataStoreId": "ds-1" },
        "citadel-postgres-1700",
      );
      await expect(
        adapter.preflight!(
          { dbInstanceIdentifier: "citadel-postgres-1700" },
          ctx,
        ),
      ).resolves.toBeUndefined();
    });

    it("still refuses a platform name on CREATE_NEW (a new resource may not take the platform namespace)", async () => {
      await expect(
        adapter.preflight!(
          { dbInstanceIdentifier: "citadel-core" },
          { ...ctx, provisionMode: "CREATE_NEW" },
        ),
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
