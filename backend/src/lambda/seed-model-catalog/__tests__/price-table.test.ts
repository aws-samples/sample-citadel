/**
 * CIT-779: the deployment seed prices its one catalog row from the owner's
 * dated table when the table lists that model, else from the placeholder.
 * No AWS call.
 */

jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: jest.fn() }));
jest.mock("@aws-sdk/lib-dynamodb", () => ({
  DynamoDBDocumentClient: { from: jest.fn() },
  PutCommand: jest.fn(),
}));

import { buildSeedModelCatalogItem, SEED_MODEL_CATALOG_ITEM } from "../index";
import type { ModelPriceTable } from "../../utils/model-price-table";

const EMPTY: ModelPriceTable = {
  schemaVersion: 1,
  asOf: null,
  source: null,
  currency: "USD",
  models: [],
  providers: [],
};

describe("buildSeedModelCatalogItem", () => {
  test("a table that lists the seeded model prices the row from the table, dated asOf", () => {
    const item = buildSeedModelCatalogItem(
      {
        ...EMPTY,
        asOf: "2026-12-01",
        source: "Owner price sheet",
        models: [
          {
            modelKey: "anthropic-claude-sonnet-5",
            inputPerMillion: 4,
            outputPerMillion: 20,
          },
        ],
      },
      "2026-12-14T00:00:00.000Z",
    );
    expect(item.pricingSource).toBe("table");
    expect(item.inputPer1kTokens).toBe(0.004);
    expect(item.outputPer1kTokens).toBe(0.02);
    expect(item.pricingUpdatedAt).toBe("2026-12-01");
    expect(item.modelKey).toBe("anthropic-claude-sonnet-5");
  });

  test("a table that does not list the seeded model leaves the flagged placeholder", () => {
    const item = buildSeedModelCatalogItem(EMPTY, "2026-12-14T00:00:00.000Z");
    expect(item.pricingSource).toBe("placeholder");
    expect(item.inputPer1kTokens).toBe(0.003);
    expect(item.outputPer1kTokens).toBe(0.015);
    expect(item.pricingUpdatedAt).toBe("2026-12-14T00:00:00.000Z");
  });

  test("the exported seed item, built from the shipped (empty) table, is the placeholder", () => {
    expect(SEED_MODEL_CATALOG_ITEM.pricingSource).toBe("placeholder");
  });
});
