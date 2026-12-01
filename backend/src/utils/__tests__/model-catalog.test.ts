/**
 * Unit tests for the shared model-catalog enabled check
 * (utils/model-catalog.ts). This is the single check used by agent-binding
 * modelOverride validation AND workflow node modelOverride validation.
 */
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  assertEnabledCatalogModel,
  ModelCatalogValidationError,
} from "../model-catalog";

const ddbMock = mockClient(DynamoDBDocumentClient);
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

describe("assertEnabledCatalogModel", () => {
  const originalTable = process.env.MODEL_CATALOG_TABLE;

  beforeEach(() => {
    ddbMock.reset();
    process.env.MODEL_CATALOG_TABLE = "citadel-model-catalog-test";
  });

  afterAll(() => {
    if (originalTable === undefined) {
      delete process.env.MODEL_CATALOG_TABLE;
    } else {
      process.env.MODEL_CATALOG_TABLE = originalTable;
    }
  });

  test("resolves for an enabled catalog model (keyed GetItem on modelKey)", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { modelKey: "m-ok", status: "enabled" } });

    await expect(
      assertEnabledCatalogModel(docClient, "m-ok"),
    ).resolves.toBeUndefined();

    const calls = ddbMock.commandCalls(GetCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toEqual({
      TableName: "citadel-model-catalog-test",
      Key: { modelKey: "m-ok" },
    });
  });

  test("throws ModelCatalogValidationError for an unknown model", async () => {
    ddbMock.on(GetCommand).resolves({});

    const err = await assertEnabledCatalogModel(docClient, "m-missing").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModelCatalogValidationError);
    expect((err as Error).message).toBe(
      "Invalid modelOverride 'm-missing': not found in the model catalog",
    );
  });

  test("throws ModelCatalogValidationError for a disabled model", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { modelKey: "m-off", status: "disabled" } });

    const err = await assertEnabledCatalogModel(docClient, "m-off").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModelCatalogValidationError);
    expect((err as Error).message).toBe(
      "Invalid modelOverride 'm-off': model is not enabled",
    );
  });

  test("is a no-op (no read) when MODEL_CATALOG_TABLE is not configured", async () => {
    delete process.env.MODEL_CATALOG_TABLE;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      assertEnabledCatalogModel(docClient, "anything"),
    ).resolves.toBeUndefined();

    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test("propagates a catalog read failure as-is (not a validation error)", async () => {
    ddbMock.on(GetCommand).rejects(new Error("ddb down"));

    const err = await assertEnabledCatalogModel(docClient, "m-x").catch(
      (e: unknown) => e,
    );
    expect(err).not.toBeInstanceOf(ModelCatalogValidationError);
    expect((err as Error).message).toBe("ddb down");
  });
});
