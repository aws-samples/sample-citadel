/**
 * DynamoDBAdapter.deprovision
 *
 * When a DynamoDB data store is deleted and was provisioned (CREATE_NEW mode),
 * the underlying DynamoDB table is deleted, but only after the ownership
 * checks in dynamodb-adapter-ownership.test.ts pass. This file covers the
 * plumbing around a legitimate delete.
 */
import {
  DynamoDBClient,
  DeleteTableCommand,
  DescribeTableCommand,
  ListTagsOfResourceCommand,
} from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { MOCK_SCOPED_CREDENTIALS } from "./helpers/mock-credentials";

const dynamoMock = mockClient(DynamoDBClient);

import { DynamoDBAdapter } from "../dynamodb-adapter";

import { markScopedCredentials } from "../credential-guard";

const OWNED_CONFIG = {
  tableName: "my-table",
  dataStoreId: "ds-1",
  orgId: "org-1",
  recordedResourceArn: "arn:aws:dynamodb:us-east-1:000000000000:table/my-table",
};

describe("DynamoDBAdapter.deprovision", () => {
  const adapter = new DynamoDBAdapter();

  beforeEach(() => {
    dynamoMock.reset();
    dynamoMock.on(DescribeTableCommand).resolves({
      Table: {
        TableArn: "arn:aws:dynamodb:us-east-1:123456789012:table/my-table",
      },
    });
    dynamoMock.on(ListTagsOfResourceCommand).resolves({
      Tags: [
        { Key: "citadel:dataStoreId", Value: "ds-1" },
        { Key: "citadel:orgId", Value: "org-1" },
      ],
    });
  });

  test("deprovision method exists", () => {
    expect(adapter.deprovision).toBeDefined();
    expect(typeof adapter.deprovision).toBe("function");
  });

  test("calls DeleteTableCommand with the table name", async () => {
    dynamoMock.on(DeleteTableCommand).resolves({});

    await adapter.deprovision!(OWNED_CONFIG, MOCK_SCOPED_CREDENTIALS);

    const calls = dynamoMock.commandCalls(DeleteTableCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.TableName).toBe("my-table");
  });

  test("succeeds gracefully if table already deleted before the tag read", async () => {
    const notFoundError = new Error("Table not found");
    notFoundError.name = "ResourceNotFoundException";
    dynamoMock.on(DescribeTableCommand).rejects(notFoundError);

    await expect(
      adapter.deprovision!(OWNED_CONFIG, MOCK_SCOPED_CREDENTIALS),
    ).resolves.toBeUndefined();
  });

  test("succeeds gracefully if table disappears between the tag read and the delete", async () => {
    const notFoundError = new Error("Table not found");
    notFoundError.name = "ResourceNotFoundException";
    dynamoMock.on(DeleteTableCommand).rejects(notFoundError);

    await expect(
      adapter.deprovision!(OWNED_CONFIG, MOCK_SCOPED_CREDENTIALS),
    ).resolves.toBeUndefined();
  });

  test("uses scoped credentials when provided", async () => {
    dynamoMock.on(DeleteTableCommand).resolves({});

    await adapter.deprovision!(
      OWNED_CONFIG,
      markScopedCredentials({
        accessKeyId: "AKIA...",
        secretAccessKey: "secret",
        sessionToken: "token",
      }),
    );

    const calls = dynamoMock.commandCalls(DeleteTableCommand);
    expect(calls).toHaveLength(1);
  });

  test("propagates unexpected delete errors", async () => {
    const internalError = new Error("Internal failure");
    internalError.name = "InternalServerError";
    dynamoMock.on(DeleteTableCommand).rejects(internalError);

    await expect(
      adapter.deprovision!(OWNED_CONFIG, MOCK_SCOPED_CREDENTIALS),
    ).rejects.toThrow("Internal failure");
  });
});
