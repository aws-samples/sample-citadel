/**
 * TDD Tests for RdsAdapter.deprovision
 *
 * When an RDS data store is deleted and was provisioned (CREATE_NEW mode),
 * the underlying RDS instance should be deleted.
 */
import {
  RDSClient,
  DeleteDBInstanceCommand,
  DescribeDBInstancesCommand,
} from "@aws-sdk/client-rds";
import { mockClient } from "aws-sdk-client-mock";
import { MOCK_SCOPED_CREDENTIALS } from "./helpers/mock-credentials";

const rdsMock = mockClient(RDSClient);

import { RdsAdapter } from "../rds-adapter";

import { markScopedCredentials } from "../credential-guard";
describe("RdsAdapter.deprovision", () => {
  const adapter = new RdsAdapter("postgres");

  const OWNED_CONFIG = {
    dbInstanceIdentifier: "my-rds-instance",
    dataStoreId: "ds-1",
    orgId: "org-1",
    recordedResourceArn:
      "arn:aws:rds:us-east-1:123456789012:db:my-rds-instance",
  };

  beforeEach(() => {
    rdsMock.reset();
    rdsMock.on(DescribeDBInstancesCommand).resolves({
      DBInstances: [
        {
          DBInstanceIdentifier: "my-rds-instance",
          TagList: [
            { Key: "citadel:dataStoreId", Value: "ds-1" },
            { Key: "citadel:orgId", Value: "org-1" },
          ],
        },
      ],
    });
  });

  test("deprovision method exists", () => {
    expect(adapter.deprovision).toBeDefined();
    expect(typeof adapter.deprovision).toBe("function");
  });

  test("calls DeleteDBInstanceCommand with the instance identifier", async () => {
    rdsMock.on(DeleteDBInstanceCommand).resolves({});

    await adapter.deprovision!(OWNED_CONFIG, MOCK_SCOPED_CREDENTIALS);

    const calls = rdsMock.commandCalls(DeleteDBInstanceCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.DBInstanceIdentifier).toBe("my-rds-instance");
    expect(calls[0].args[0].input.SkipFinalSnapshot).toBe(true);
  });

  test("succeeds gracefully if instance already deleted", async () => {
    const notFoundError = new Error("DB instance not found");
    notFoundError.name = "DBInstanceNotFoundFault";
    rdsMock.on(DeleteDBInstanceCommand).rejects(notFoundError);

    await expect(
      adapter.deprovision!(OWNED_CONFIG, MOCK_SCOPED_CREDENTIALS),
    ).resolves.toBeUndefined();
  });

  test("uses scoped credentials when provided", async () => {
    rdsMock.on(DeleteDBInstanceCommand).resolves({});

    await adapter.deprovision!(
      OWNED_CONFIG,
      markScopedCredentials({
        accessKeyId: "AKIA...",
        secretAccessKey: "secret",
        sessionToken: "token",
      }),
    );

    const calls = rdsMock.commandCalls(DeleteDBInstanceCommand);
    expect(calls).toHaveLength(1);
  });

  test("propagates unexpected errors", async () => {
    const internalError = new Error("Internal failure");
    internalError.name = "InternalServerError";
    rdsMock.on(DeleteDBInstanceCommand).rejects(internalError);

    await expect(
      adapter.deprovision!(OWNED_CONFIG, MOCK_SCOPED_CREDENTIALS),
    ).rejects.toThrow("Internal failure");
  });
});
