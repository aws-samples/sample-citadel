/**
 * RdsAdapter.provision sizing: instance class allowlist and storage cap.
 */
import { RDSClient, CreateDBInstanceCommand } from "@aws-sdk/client-rds";
import { mockClient } from "aws-sdk-client-mock";
import { RdsAdapter } from "../rds-adapter";
import {
  RDS_ALLOWED_INSTANCE_CLASSES,
  RDS_MAX_ALLOCATED_STORAGE_GIB,
} from "../rds-limits";
import { ProvisioningError } from "../errors";

const rdsMock = mockClient(RDSClient);
const creds = { masterUsername: "dbadmin", masterPassword: "pw-pw-pw-pw-1" };

describe("RdsAdapter", () => {
  const adapter = new RdsAdapter("postgres");

  beforeEach(() => {
    rdsMock.reset();
  });

  describe("provision sizing", () => {
    beforeEach(() => {
      rdsMock.on(CreateDBInstanceCommand).resolves({
        DBInstance: {
          DBInstanceArn: "arn:aws:rds:us-east-1:123456789012:db:tenant-db",
        },
      });
    });
    const base = {
      dbInstanceIdentifier: "tenant-db",
      dataStoreId: "ds-1",
      orgId: "org-1",
    };

    it("refuses an instance class outside the allowlist without calling CreateDBInstance", async () => {
      await expect(
        adapter.provision(
          { ...base, dbInstanceClass: "db.r6g.16xlarge" },
          creds,
        ),
      ).rejects.toBeInstanceOf(ProvisioningError);
      expect(rdsMock.commandCalls(CreateDBInstanceCommand)).toHaveLength(0);
    });

    it("refuses allocated storage above the cap", async () => {
      await expect(
        adapter.provision(
          { ...base, allocatedStorage: RDS_MAX_ALLOCATED_STORAGE_GIB + 1 },
          creds,
        ),
      ).rejects.toBeInstanceOf(ProvisioningError);
      expect(rdsMock.commandCalls(CreateDBInstanceCommand)).toHaveLength(0);
    });

    it.each([0, -5, 1.5, Number.NaN, "100" as unknown as number])(
      "refuses non-positive-integer storage %p",
      async (storage) => {
        await expect(
          adapter.provision({ ...base, allocatedStorage: storage }, creds),
        ).rejects.toBeInstanceOf(ProvisioningError);
        expect(rdsMock.commandCalls(CreateDBInstanceCommand)).toHaveLength(0);
      },
    );

    it.each(["postgres", "mysql"] as const)(
      "creates the %s instance with storage encryption and the managed key",
      async (engine) => {
        await new RdsAdapter(engine).provision(base, creds);
        const input = rdsMock.commandCalls(CreateDBInstanceCommand)[0].args[0]
          .input;
        expect(input.StorageEncrypted).toBe(true);
        expect(input.KmsKeyId).toBeUndefined();
      },
    );

    it("accepts the defaults", async () => {
      await adapter.provision(base, creds);
      const input = rdsMock.commandCalls(CreateDBInstanceCommand)[0].args[0]
        .input;
      expect(input.DBInstanceClass).toBe("db.t3.micro");
      expect(input.AllocatedStorage).toBe(20);
    });

    it("accepts every allowlisted class at the storage cap", async () => {
      for (const cls of RDS_ALLOWED_INSTANCE_CLASSES) {
        rdsMock.resetHistory();
        await adapter.provision(
          {
            ...base,
            dbInstanceClass: cls,
            allocatedStorage: RDS_MAX_ALLOCATED_STORAGE_GIB,
          },
          creds,
        );
        expect(rdsMock.commandCalls(CreateDBInstanceCommand)).toHaveLength(1);
      }
    });

    it("keeps the default class inside the allowlist", () => {
      expect(RDS_ALLOWED_INSTANCE_CLASSES).toContain("db.t3.micro");
    });
  });
});
