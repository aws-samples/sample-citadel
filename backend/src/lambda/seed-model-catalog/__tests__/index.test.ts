/**
 * Unit tests for seed-model-catalog Lambda (CloudFormation Custom Resource).
 * Exercises the exported seedModelCatalog function directly (no CFN plumbing):
 * baseline catalog + config Puts, idempotency conditions, and error handling.
 */

import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";

import { seedModelCatalog } from "../index";

// Mock the low-level client so the module-scope DynamoDBClient never creates
// a real NodeHttpHandler with keep-alive sockets, preventing open-handle
// warnings during teardown.
const ddbClientMock = mockClient(DynamoDBClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const CATALOG_TABLE = "citadel-model-catalog-test";
const CONFIG_TABLE = "citadel-model-config-test";

function makeDoc(): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(new DynamoDBClient({}));
}

describe("seed-model-catalog Lambda", () => {
  beforeEach(() => {
    ddbMock.reset();
  });

  afterAll(() => {
    ddbMock.restore();
    ddbClientMock.restore();
  });

  test("seeds catalog item with modelKey and attribute_not_exists condition", async () => {
    ddbMock.on(PutCommand).resolves({});

    await seedModelCatalog(makeDoc(), CATALOG_TABLE, CONFIG_TABLE);

    const catalogPut = ddbMock
      .commandCalls(PutCommand)
      .find((c) => c.args[0].input.TableName === CATALOG_TABLE);
    expect(catalogPut).toBeDefined();

    const input = catalogPut!.args[0].input;
    expect(input.Item!.modelKey).toBe("anthropic-claude-sonnet-5");
    expect(input.ConditionExpression).toContain("attribute_not_exists");
  });

  test('seeds catalog item with baseline pricing fields and pricingSource "placeholder" per 1k tokens', async () => {
    ddbMock.on(PutCommand).resolves({});

    await seedModelCatalog(makeDoc(), CATALOG_TABLE, CONFIG_TABLE);

    const catalogPut = ddbMock
      .commandCalls(PutCommand)
      .find((c) => c.args[0].input.TableName === CATALOG_TABLE);
    const item = catalogPut!.args[0].input.Item!;
    expect(item.inputPer1kTokens).toEqual(expect.any(Number));
    expect(item.outputPer1kTokens).toEqual(expect.any(Number));
    expect(item.currency).toEqual(expect.any(String));
    expect(item.inputPer1kTokens).toBe(0.003);
    expect(item.outputPer1kTokens).toBe(0.015);
    expect(item.pricingSource).toBe("placeholder");
    expect(item.pricingUpdatedAt).toEqual(expect.any(String));
  });

  test("seeds config item with scope=platform and globalDefaultKey", async () => {
    ddbMock.on(PutCommand).resolves({});

    await seedModelCatalog(makeDoc(), CATALOG_TABLE, CONFIG_TABLE);

    const configPut = ddbMock
      .commandCalls(PutCommand)
      .find((c) => c.args[0].input.TableName === CONFIG_TABLE);
    expect(configPut).toBeDefined();

    const input = configPut!.args[0].input;
    expect(input.Item!.scope).toBe("platform");
    expect(input.Item!.globalDefaultKey).toBe("anthropic-claude-sonnet-5");
    // Regression guard: `scope` is a DynamoDB reserved word, so the condition
    // must use an escaped #scope alias. aws-sdk-client-mock does not validate
    // reserved words, so assert the escaped form explicitly.
    expect(input.ConditionExpression).toBe("attribute_not_exists(#scope)");
    expect(input.ExpressionAttributeNames).toEqual({ "#scope": "scope" });
  });

  test("swallows ConditionalCheckFailedException so re-runs never clobber operator changes", async () => {
    const conditionalError = new Error("The conditional request failed");
    conditionalError.name = "ConditionalCheckFailedException";
    ddbMock.on(PutCommand).rejects(conditionalError);

    // Should not throw — idempotent behavior on re-deploy.
    await expect(
      seedModelCatalog(makeDoc(), CATALOG_TABLE, CONFIG_TABLE),
    ).resolves.not.toThrow();
  });

  test("re-throws non-ConditionalCheckFailedException errors", async () => {
    ddbMock.on(PutCommand).rejects(new Error("InternalServerError"));

    await expect(
      seedModelCatalog(makeDoc(), CATALOG_TABLE, CONFIG_TABLE),
    ).rejects.toThrow("InternalServerError");
  });
});
