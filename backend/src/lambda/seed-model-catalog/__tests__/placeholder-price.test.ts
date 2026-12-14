/**
 * CIT-816: the deployment seed prices its one catalog row with the flagged
 * placeholder only. Prices come from the AWS Price List API through the daily
 * catalog sync, so the seed reads no price table. No AWS call.
 */

import * as fs from "fs";
import * as path from "path";

jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: jest.fn() }));
jest.mock("@aws-sdk/lib-dynamodb", () => ({
  DynamoDBDocumentClient: { from: jest.fn() },
  PutCommand: jest.fn(),
}));

import { SEED_MODEL_CATALOG_ITEM } from "../index";

describe("the seeded catalog row", () => {
  test("carries the flagged placeholder price, 3 and 15 USD per million", () => {
    expect(SEED_MODEL_CATALOG_ITEM.pricingSource).toBe("placeholder");
    expect(SEED_MODEL_CATALOG_ITEM.inputPer1kTokens).toBe(0.003);
    expect(SEED_MODEL_CATALOG_ITEM.outputPer1kTokens).toBe(0.015);
    expect(SEED_MODEL_CATALOG_ITEM.currency).toBe("USD");
    expect(
      Number.isNaN(Date.parse(SEED_MODEL_CATALOG_ITEM.pricingUpdatedAt)),
    ).toBe(false);
  });

  test("the seed source reads no price table", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "..", "index.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/model-price-table|model-prices\.json/);
  });
});
