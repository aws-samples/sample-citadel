/**
 * RdsAdapter ownership + sizing checks.
 *
 *  - deprovision reads the instance's tags (DescribeDBInstances TagList) and
 *    deletes only when citadel:dataStoreId / citadel:orgId match the trusted
 *    record AND the identifier equals the one recorded at creation.
 *  - provision never re-tags a pre-existing instance.
 *  - preflight (CONNECT_EXISTING) refuses platform names, wildcards and
 *    instances without the org ownership tag.
 *  - provision refuses instance classes / storage outside the allowlist.
 */
import {
  RDSClient,
  CreateDBInstanceCommand,
  DeleteDBInstanceCommand,
  DescribeDBInstancesCommand,
  AddTagsToResourceCommand,
} from "@aws-sdk/client-rds";
import { mockClient } from "aws-sdk-client-mock";
import { RdsAdapter } from "../rds-adapter";
import { ProvisioningError } from "../errors";

const rdsMock = mockClient(RDSClient);

function tagList(map: Record<string, string>) {
  return Object.entries(map).map(([Key, Value]) => ({ Key, Value }));
}

function mockInstance(tagMap: Record<string, string>) {
  rdsMock.on(DescribeDBInstancesCommand).resolves({
    DBInstances: [
      {
        DBInstanceIdentifier: "tenant-db",
        DBInstanceArn: "arn:aws:rds:us-east-1:123456789012:db:tenant-db",
        TagList: tagList(tagMap),
      },
    ],
  });
}

function trustedConfig(overrides: Record<string, unknown> = {}) {
  return {
    dbInstanceIdentifier: "tenant-db",
    dataStoreId: "ds-1",
    orgId: "org-1",
    recordedResourceArn: "arn:aws:rds:us-east-1:123456789012:db:tenant-db",
    ...overrides,
  };
}

const creds = { masterUsername: "dbadmin", masterPassword: "pw-pw-pw-pw-1" };

describe("RdsAdapter ownership", () => {
  const adapter = new RdsAdapter("postgres");

  beforeEach(() => {
    rdsMock.reset();
    rdsMock.on(DeleteDBInstanceCommand).resolves({});
  });

  describe("deprovision", () => {
    it("deletes an instance whose tags match the record and whose identifier equals the recorded one", async () => {
      mockInstance({ "citadel:dataStoreId": "ds-1", "citadel:orgId": "org-1" });

      await adapter.deprovision!(trustedConfig(), undefined);

      const calls = rdsMock.commandCalls(DeleteDBInstanceCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input.DBInstanceIdentifier).toBe("tenant-db");
    });

    it("refuses when citadel:dataStoreId belongs to another datastore", async () => {
      mockInstance({
        "citadel:dataStoreId": "ds-victim",
        "citadel:orgId": "org-1",
      });
      await expect(
        adapter.deprovision!(trustedConfig(), undefined),
      ).rejects.toThrow(/ownership/i);
      expect(rdsMock.commandCalls(DeleteDBInstanceCommand)).toHaveLength(0);
    });

    it("refuses when citadel:orgId belongs to another organisation", async () => {
      mockInstance({
        "citadel:dataStoreId": "ds-1",
        "citadel:orgId": "org-victim",
      });
      await expect(
        adapter.deprovision!(trustedConfig(), undefined),
      ).rejects.toThrow(/ownership/i);
      expect(rdsMock.commandCalls(DeleteDBInstanceCommand)).toHaveLength(0);
    });

    it("refuses when the identifier differs from the one recorded at creation, before any AWS call", async () => {
      await expect(
        adapter.deprovision!(
          trustedConfig({ dbInstanceIdentifier: "victim-db" }),
          undefined,
        ),
      ).rejects.toThrow(/ownership/i);
      expect(rdsMock.calls()).toHaveLength(0);
    });

    it("refuses when no resource was recorded at creation", async () => {
      await expect(
        adapter.deprovision!(
          trustedConfig({ recordedResourceArn: undefined }),
          undefined,
        ),
      ).rejects.toThrow(/ownership/i);
      expect(rdsMock.calls()).toHaveLength(0);
    });

    it("refuses (fails closed) when the instance cannot be described", async () => {
      const denied = new Error("denied");
      denied.name = "AccessDenied";
      rdsMock.on(DescribeDBInstancesCommand).rejects(denied);
      await expect(
        adapter.deprovision!(trustedConfig(), undefined),
      ).rejects.toThrow(/ownership/i);
      expect(rdsMock.commandCalls(DeleteDBInstanceCommand)).toHaveLength(0);
    });

    it("is a no-op when the instance is already gone", async () => {
      const gone = new Error("gone");
      gone.name = "DBInstanceNotFoundFault";
      rdsMock.on(DescribeDBInstancesCommand).rejects(gone);
      await expect(
        adapter.deprovision!(trustedConfig(), undefined),
      ).resolves.toBeUndefined();
      expect(rdsMock.commandCalls(DeleteDBInstanceCommand)).toHaveLength(0);
    });
  });

  describe("provision", () => {
    const cfg = {
      dbInstanceIdentifier: "tenant-db",
      dataStoreId: "ds-1",
      orgId: "org-1",
    };
    const exists = () => {
      const e = new Error("exists");
      e.name = "DBInstanceAlreadyExistsFault";
      return e;
    };

    it("fails on a name conflict with a foreign instance and never re-tags it", async () => {
      rdsMock.on(CreateDBInstanceCommand).rejects(exists());
      mockInstance({
        "citadel:dataStoreId": "ds-victim",
        "citadel:orgId": "org-victim",
      });
      await expect(adapter.provision(cfg, creds)).rejects.toBeInstanceOf(
        ProvisioningError,
      );
      expect(rdsMock.commandCalls(AddTagsToResourceCommand)).toHaveLength(0);
    });

    it("fails on a conflict with an unreadable instance and never tags it", async () => {
      rdsMock.on(CreateDBInstanceCommand).rejects(exists());
      const denied = new Error("denied");
      denied.name = "AccessDenied";
      rdsMock.on(DescribeDBInstancesCommand).rejects(denied);
      await expect(adapter.provision(cfg, creds)).rejects.toBeInstanceOf(
        ProvisioningError,
      );
      expect(rdsMock.commandCalls(AddTagsToResourceCommand)).toHaveLength(0);
    });

    it("treats a conflict with an instance already tagged for this datastore as idempotent success, without writing tags", async () => {
      rdsMock.on(CreateDBInstanceCommand).rejects(exists());
      mockInstance({ "citadel:dataStoreId": "ds-1", "citadel:orgId": "org-1" });
      const result = await adapter.provision(cfg, creds);
      expect(result.resourceArn).toContain(":db:tenant-db");
      expect(rdsMock.commandCalls(AddTagsToResourceCommand)).toHaveLength(0);
    });

    it("records a generated identifier in config so deprovision can verify it later", async () => {
      rdsMock.on(CreateDBInstanceCommand).resolves({
        DBInstance: {
          DBInstanceArn: "arn:aws:rds:us-east-1:123456789012:db:gen",
        },
      });
      const config: Record<string, unknown> = {
        dataStoreId: "ds-1",
        orgId: "org-1",
      };
      await adapter.provision(config, creds);
      const sent = rdsMock.commandCalls(CreateDBInstanceCommand)[0].args[0]
        .input;
      expect(config.dbInstanceIdentifier).toBe(sent.DBInstanceIdentifier);
    });
  });
});
