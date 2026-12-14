/**
 * CIT-779: the sync prices catalog rows from the dated table the owner
 * supplies. Order of precedence: operator > table > placeholder.
 * No AWS call: SDK clients are mocked and the table is injected.
 */

import { mockClient } from "aws-sdk-client-mock";
import {
  BedrockClient,
  ListFoundationModelsCommand,
  ListInferenceProfilesCommand,
} from "@aws-sdk/client-bedrock";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";

jest.mock("../../utils/events", () => {
  const actual = jest.requireActual("../../utils/events");
  return { ...actual, publishEvent: jest.fn().mockResolvedValue(undefined) };
});

const mockLoadTable = jest.fn();
jest.mock("../utils/model-price-table", () => {
  const actual = jest.requireActual("../utils/model-price-table");
  return { ...actual, loadModelPriceTable: () => mockLoadTable() };
});

const bedrockMock = mockClient(BedrockClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

let syncModelCatalog: typeof import("../model-catalog-sync").syncModelCatalog;

const OLD_AT = "2026-01-01T00:00:00.000Z";

const TABLE = {
  schemaVersion: 1,
  asOf: "2026-12-01",
  source: "Owner price sheet",
  currency: "USD",
  models: [
    { modelKey: "prov-listed", inputPerMillion: 4, outputPerMillion: 20 },
    { modelKey: "prov-operator", inputPerMillion: 4, outputPerMillion: 20 },
    { modelKey: "prov-unsourced", inputPerMillion: 4, outputPerMillion: 20 },
    { modelKey: "prov-legacy", inputPerMillion: 4, outputPerMillion: 20 },
    {
      modelKey: "prov-legacy-edited",
      inputPerMillion: 4,
      outputPerMillion: 20,
    },
    { modelKey: "prov-gone", inputPerMillion: 4, outputPerMillion: 20 },
    { modelKey: "prov-table-same", inputPerMillion: 4, outputPerMillion: 20 },
    {
      modelKey: "prov-table-changed",
      inputPerMillion: 4,
      outputPerMillion: 20,
    },
  ],
  providers: [],
};

const FOUNDATION_MODELS = [
  "prov.new-listed",
  "prov.new-unlisted",
  "prov.listed",
  "prov.operator",
  "prov.unsourced",
  "prov.legacy",
  "prov.legacy-edited",
  "prov.placeholder-unlisted",
  "prov.table-same",
  "prov.table-changed",
  "prov.table-removed",
].map((modelId) => ({
  modelId,
  providerName: "Anthropic",
  outputModalities: ["TEXT"],
}));

function row(
  key: string,
  source: string | undefined,
  input: number,
  output: number,
  at = OLD_AT,
) {
  const r: Record<string, unknown> = {
    modelKey: key,
    provider: "anthropic",
    baseModelId: key,
    status: "enabled",
    discoveredAt: OLD_AT,
    inputPer1kTokens: input,
    outputPer1kTokens: output,
    currency: "USD",
    pricingUpdatedAt: at,
  };
  if (source !== undefined) r.pricingSource = source;
  return r;
}

const EXISTING = [
  // Placeholder row for a model the table lists: rewritten from the table.
  row("prov-listed", "placeholder", 0.003, 0.015),
  // Operator price for a model the table lists: never overwritten.
  row("prov-operator", "operator", 0.001, 0.002),
  // Priced row with no source: not ours to overwrite.
  row("prov-unsourced", undefined, 0.001, 0.002),
  // Legacy figures the old sync wrote, and the table lists the model.
  row("prov-legacy", "synced_default", 3, 15),
  // Legacy source, hand-edited value: left alone even though the table lists it.
  row("prov-legacy-edited", "synced_default", 4.5, 15),
  // Placeholder row, table has no entry: stays as it is.
  row("prov-placeholder-unlisted", "placeholder", 0.003, 0.015),
  // Already priced from this table: same figures, same date.
  row("prov-table-same", "table", 0.004, 0.02, "2026-12-01"),
  // Priced from an older table: updated to this one.
  row("prov-table-changed", "table", 0.001, 0.005, "2026-06-01"),
  // Priced from the table earlier, entry since removed: kept as it is.
  row("prov-table-removed", "table", 0.001, 0.005, "2026-06-01"),
  // Gone from Bedrock, table lists it: deprecated, price untouched.
  { ...row("prov-gone", "placeholder", 0.003, 0.015), status: "enabled" },
];

beforeAll(async () => {
  process.env.MODEL_CATALOG_TABLE = "citadel-model-catalog-test";
  ({ syncModelCatalog } = await import("../model-catalog-sync"));
});

beforeEach(() => {
  mockLoadTable.mockReset();
  mockLoadTable.mockReturnValue(TABLE);
  bedrockMock.reset();
  ddbMock.reset();
  bedrockMock
    .on(ListFoundationModelsCommand)
    .resolves({ modelSummaries: FOUNDATION_MODELS });
  bedrockMock
    .on(ListInferenceProfilesCommand)
    .resolves({ inferenceProfileSummaries: [] });
  ddbMock.on(ScanCommand).resolves({ Items: EXISTING });
  ddbMock.on(PutCommand).resolves({});
});

function putFor(key: string): Record<string, unknown> | undefined {
  return ddbMock
    .commandCalls(PutCommand)
    .map((c) => c.args[0].input.Item as Record<string, unknown>)
    .find((i) => i.modelKey === key);
}

describe("rows priced from the table", () => {
  test("a model the table lists but the catalog has no row for gets a table price", async () => {
    mockLoadTable.mockReturnValue({
      ...TABLE,
      models: [
        ...TABLE.models,
        {
          modelKey: "prov-new-listed",
          inputPerMillion: 4,
          outputPerMillion: 20,
        },
      ],
    });
    await syncModelCatalog();
    const r = putFor("prov-new-listed")!;
    expect(r.pricingSource).toBe("table");
    expect(r.inputPer1kTokens).toBe(0.004);
    expect(r.outputPer1kTokens).toBe(0.02);
    expect(r.currency).toBe("USD");
    expect(r.pricingUpdatedAt).toBe("2026-12-01");
    expect(r.status).toBe("discovered");
  });

  test("a new model the table does not list keeps the provider placeholder, flagged", async () => {
    await syncModelCatalog();
    const r = putFor("prov-new-unlisted")!;
    expect(r.pricingSource).toBe("placeholder");
    expect(r.inputPer1kTokens).toBe(0.003);
    expect(r.outputPer1kTokens).toBe(0.015);
  });

  test("a placeholder row for a listed model is rewritten from the table", async () => {
    await syncModelCatalog();
    const r = putFor("prov-listed")!;
    expect(r.pricingSource).toBe("table");
    expect(r.inputPer1kTokens).toBe(0.004);
    expect(r.outputPer1kTokens).toBe(0.02);
    expect(r.pricingUpdatedAt).toBe("2026-12-01");
    expect(r.status).toBe("enabled");
    expect(r.discoveredAt).toBe(OLD_AT);
  });

  test("a row priced from an older table is updated to the new figures and date", async () => {
    await syncModelCatalog();
    const r = putFor("prov-table-changed")!;
    expect(r.inputPer1kTokens).toBe(0.004);
    expect(r.pricingUpdatedAt).toBe("2026-12-01");
    expect(r.pricingSource).toBe("table");
  });

  test("a row already at the table's figures and date is written back unchanged", async () => {
    await syncModelCatalog();
    const r = putFor("prov-table-same")!;
    expect(r.inputPer1kTokens).toBe(0.004);
    expect(r.outputPer1kTokens).toBe(0.02);
    expect(r.pricingUpdatedAt).toBe("2026-12-01");
  });

  test("a table-priced row whose entry was removed keeps its dated price", async () => {
    await syncModelCatalog();
    const r = putFor("prov-table-removed")!;
    expect(r.inputPer1kTokens).toBe(0.001);
    expect(r.pricingSource).toBe("table");
    expect(r.pricingUpdatedAt).toBe("2026-06-01");
  });

  test("a legacy row with the old sync's figures goes straight to the table price", async () => {
    await syncModelCatalog();
    const r = putFor("prov-legacy")!;
    expect(r.pricingSource).toBe("table");
    expect(r.inputPer1kTokens).toBe(0.004);
    expect(r.pricingUpdatedAt).toBe("2026-12-01");
  });
});

describe("rows the table must not touch", () => {
  test("an operator price is never overwritten, even for a listed model", async () => {
    await syncModelCatalog();
    const r = putFor("prov-operator")!;
    expect(r.pricingSource).toBe("operator");
    expect(r.inputPer1kTokens).toBe(0.001);
    expect(r.outputPer1kTokens).toBe(0.002);
    expect(r.pricingUpdatedAt).toBe(OLD_AT);
  });

  test("a priced row with no source is not overwritten", async () => {
    await syncModelCatalog();
    const r = putFor("prov-unsourced")!;
    expect(r.inputPer1kTokens).toBe(0.001);
    expect(r.pricingSource).toBeUndefined();
  });

  test("a legacy-source row with a hand-edited value is not overwritten", async () => {
    await syncModelCatalog();
    const r = putFor("prov-legacy-edited")!;
    expect(r.inputPer1kTokens).toBe(4.5);
    expect(r.pricingSource).toBe("synced_default");
  });

  test("a placeholder row the table does not list is left as it is", async () => {
    await syncModelCatalog();
    const r = putFor("prov-placeholder-unlisted")!;
    expect(r.pricingSource).toBe("placeholder");
    expect(r.inputPer1kTokens).toBe(0.003);
    expect(r.pricingUpdatedAt).toBe(OLD_AT);
  });

  test("a row Bedrock no longer lists is deprecated and its price is not rewritten", async () => {
    await syncModelCatalog();
    const r = putFor("prov-gone")!;
    expect(r.status).toBe("deprecated");
    expect(r.pricingSource).toBe("placeholder");
    expect(r.inputPer1kTokens).toBe(0.003);
  });
});

describe("with an empty table (as shipped) the sync behaves as before", () => {
  test("every unpriced new row gets the placeholder and a listed placeholder row stays", async () => {
    mockLoadTable.mockReturnValue({
      ...TABLE,
      asOf: null,
      source: null,
      models: [],
    });
    await syncModelCatalog();
    expect(putFor("prov-new-unlisted")!.pricingSource).toBe("placeholder");
    expect(putFor("prov-listed")!.pricingSource).toBe("placeholder");
    expect(putFor("prov-listed")!.pricingUpdatedAt).toBe(OLD_AT);
  });
});

describe("provider entries", () => {
  test("a provider entry prices a model with no model entry", async () => {
    mockLoadTable.mockReturnValue({
      ...TABLE,
      models: [],
      providers: [
        { provider: "anthropic", inputPerMillion: 6, outputPerMillion: 30 },
      ],
    });
    await syncModelCatalog();
    const r = putFor("prov-new-unlisted")!;
    expect(r.pricingSource).toBe("table");
    expect(r.inputPer1kTokens).toBe(0.006);
    expect(r.outputPer1kTokens).toBe(0.03);
  });

  test("a provider whose Bedrock name has a space is priced from its provider entry", async () => {
    const { validateModelPriceTable } = jest.requireActual(
      "../utils/model-price-table",
    );
    // Validated by the real validator, as the shipped file is: a name the
    // sync can write must not be refused.
    mockLoadTable.mockReturnValue(
      validateModelPriceTable(
        {
          ...TABLE,
          models: [],
          providers: [
            { provider: "mistral ai", inputPerMillion: 2, outputPerMillion: 6 },
          ],
        },
        new Date("2026-12-14T12:00:00.000Z"),
      ),
    );
    bedrockMock.on(ListFoundationModelsCommand).resolves({
      modelSummaries: [
        {
          modelId: "prov.spaced-new",
          providerName: "Mistral AI",
          outputModalities: ["TEXT"],
        },
      ],
    });
    await syncModelCatalog();
    const r = putFor("prov-spaced-new")!;
    expect(r.provider).toBe("mistral ai");
    expect(r.pricingSource).toBe("table");
    expect(r.inputPer1kTokens).toBe(0.002);
    expect(r.outputPer1kTokens).toBe(0.006);
  });
});
