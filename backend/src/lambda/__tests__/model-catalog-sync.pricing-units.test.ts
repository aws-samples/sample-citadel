/**
 * CIT-709: the catalog's seeded prices were per-million figures stored in
 * per-1k fields, so every cost estimate and budget alert was 1,000x too high.
 *
 * Covers: the worked example that proves the factor, the placeholder marker
 * on every price the sync writes, and the one-time correction of rows an
 * older sync (or the seed) already wrote. No AWS call: SDK clients are mocked.
 */

import { mockClient } from "aws-sdk-client-mock";
import {
  BedrockClient,
  ListFoundationModelsCommand,
  ListInferenceProfilesCommand,
} from "@aws-sdk/client-bedrock";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { PricingClient } from "@aws-sdk/client-pricing";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { computeTokenCost } from "../utils/cost-compute";

jest.mock("../../utils/events", () => {
  const actual = jest.requireActual("../../utils/events");
  return { ...actual, publishEvent: jest.fn().mockResolvedValue(undefined) };
});

const bedrockMock = mockClient(BedrockClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
// The price step (CIT-816) has its own tests. Here the SDK clients it would use
// are mocked so that no run of this file can reach AWS; the mocked pricing
// client answers nothing, so the price step fails and leaves prices as they are.
mockClient(PricingClient);
mockClient(CloudWatchClient);

let syncModelCatalog: typeof import("../model-catalog-sync").syncModelCatalog;

const LEGACY_AT = "2026-01-01T00:00:00.000Z";

const FOUNDATION_MODELS = [
  {
    modelId: "prov.new",
    providerName: "Anthropic",
    outputModalities: ["TEXT"],
  },
  {
    modelId: "prov.synced",
    providerName: "Anthropic",
    outputModalities: ["TEXT"],
  },
  {
    modelId: "prov.seeded",
    providerName: "Anthropic",
    outputModalities: ["TEXT"],
  },
  {
    modelId: "prov.edited",
    providerName: "Anthropic",
    outputModalities: ["TEXT"],
  },
  {
    modelId: "prov.operator",
    providerName: "Anthropic",
    outputModalities: ["TEXT"],
  },
  {
    modelId: "prov.fixed",
    providerName: "Anthropic",
    outputModalities: ["TEXT"],
  },
];

function legacyRow(key: string, source: string, input: number, output: number) {
  return {
    modelKey: key,
    provider: "anthropic",
    baseModelId: key.replace("-", "."),
    status: "enabled",
    discoveredAt: LEGACY_AT,
    inputPer1kTokens: input,
    outputPer1kTokens: output,
    currency: "USD",
    pricingSource: source,
    pricingUpdatedAt: LEGACY_AT,
  };
}

const EXISTING_ITEMS = [
  // Written by the old sync: per-million figures in the per-1k fields.
  legacyRow("prov-synced", "synced_default", 3, 15),
  // Written by the old seed: same figures.
  legacyRow("prov-seeded", "seed", 3, 15),
  // Legacy source but a value the old sync never wrote: someone edited it.
  legacyRow("prov-edited", "synced_default", 4.5, 15),
  // Operator-owned price: never touched.
  legacyRow("prov-operator", "operator", 3, 15),
  // Already corrected by an earlier run of this fix.
  {
    ...legacyRow("prov-fixed", "placeholder", 0.003, 0.015),
    pricingUpdatedAt: "2026-12-12T00:00:00.000Z",
  },
  // Gone from Bedrock, still carrying the legacy figures.
  {
    ...legacyRow("prov-gone", "synced_default", 3, 15),
    modelKey: "prov-gone",
    status: "deprecated",
  },
];

beforeAll(async () => {
  process.env.MODEL_CATALOG_TABLE = "citadel-model-catalog-test";
  ({ syncModelCatalog } = await import("../model-catalog-sync"));
});

beforeEach(() => {
  bedrockMock.reset();
  ddbMock.reset();
  bedrockMock
    .on(ListFoundationModelsCommand)
    .resolves({ modelSummaries: FOUNDATION_MODELS });
  bedrockMock
    .on(ListInferenceProfilesCommand)
    .resolves({ inferenceProfileSummaries: [] });
  ddbMock.on(ScanCommand).resolves({ Items: EXISTING_ITEMS });
  ddbMock.on(PutCommand).resolves({});
});

function puts(): Record<string, unknown>[] {
  return ddbMock
    .commandCalls(PutCommand)
    .map((c) => c.args[0].input.Item as Record<string, unknown>);
}
function putFor(key: string): Record<string, unknown> | undefined {
  return puts().find((i) => i.modelKey === key);
}

describe("CIT-709 worked example: the seeded price is per 1k tokens", () => {
  test("1M input + 1M output tokens at the anthropic placeholder cost 18 USD, not 18,000", async () => {
    await syncModelCatalog();
    const row = putFor("prov-new")!;
    const cost = computeTokenCost(1_000_000, 1_000_000, {
      inputPer1kTokens: row.inputPer1kTokens as number,
      outputPer1kTokens: row.outputPer1kTokens as number,
      currency: row.currency as string,
    });
    // 1,000,000 tokens = 1,000 blocks of 1k. 1,000 x 0.003 + 1,000 x 0.015 = 18.
    expect(row.inputPer1kTokens).toBeCloseTo(0.003, 10);
    expect(row.outputPer1kTokens).toBeCloseTo(0.015, 10);
    expect(cost.tokenCost).toBeCloseTo(18, 6);
    expect(cost.costMicros).toBe(18_000_000);
  });

  test("a brand-new row is marked as a placeholder price", async () => {
    await syncModelCatalog();
    expect(putFor("prov-new")!.pricingSource).toBe("placeholder");
  });
});

describe("CIT-709 one-time correction of rows an older sync wrote", () => {
  test("a synced_default row with the old per-million figures is rewritten per 1k and marked placeholder", async () => {
    await syncModelCatalog();
    const row = putFor("prov-synced")!;
    expect(row.inputPer1kTokens).toBeCloseTo(0.003, 10);
    expect(row.outputPer1kTokens).toBeCloseTo(0.015, 10);
    expect(row.pricingSource).toBe("placeholder");
    expect(row.pricingUpdatedAt).not.toBe(LEGACY_AT);
    expect(row.status).toBe("enabled");
    expect(row.discoveredAt).toBe(LEGACY_AT);
  });

  test("a seed row with the old figures is corrected the same way", async () => {
    await syncModelCatalog();
    const row = putFor("prov-seeded")!;
    expect(row.inputPer1kTokens).toBeCloseTo(0.003, 10);
    expect(row.pricingSource).toBe("placeholder");
  });

  test("a legacy-source row whose value the old sync never wrote is left as it is", async () => {
    await syncModelCatalog();
    const row = putFor("prov-edited")!;
    expect(row.inputPer1kTokens).toBe(4.5);
    expect(row.pricingSource).toBe("synced_default");
  });

  test("an operator price is never changed", async () => {
    await syncModelCatalog();
    const row = putFor("prov-operator")!;
    expect(row.inputPer1kTokens).toBe(3);
    expect(row.outputPer1kTokens).toBe(15);
    expect(row.pricingSource).toBe("operator");
  });

  test("a corrected row is not corrected again (same values, same timestamp)", async () => {
    await syncModelCatalog();
    const row = putFor("prov-fixed")!;
    expect(row.inputPer1kTokens).toBe(0.003);
    expect(row.pricingSource).toBe("placeholder");
    expect(row.pricingUpdatedAt).toBe("2026-12-12T00:00:00.000Z");
  });

  test("a row Bedrock no longer lists is corrected too, and stays deprecated", async () => {
    await syncModelCatalog();
    const row = putFor("prov-gone")!;
    expect(row).toBeDefined();
    expect(row.inputPer1kTokens).toBeCloseTo(0.003, 10);
    expect(row.pricingSource).toBe("placeholder");
    expect(row.status).toBe("deprecated");
  });

  test("the sync summary keeps its shape", async () => {
    const result = await syncModelCatalog();
    // The published summary keeps its five fields; the returned value adds the
    // price step's outcome (CIT-816).
    expect(Object.keys(result).sort()).toEqual(
      [
        "deprecated",
        "discovered",
        "pricing",
        "syncedAt",
        "total",
        "updated",
      ].sort(),
    );
  });
});
