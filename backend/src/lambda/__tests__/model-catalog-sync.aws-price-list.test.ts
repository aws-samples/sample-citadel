/**
 * CIT-816: the daily catalog sync prices catalog rows from the AWS Price List
 * API. A fake pricing client stands in for the API and the Bedrock, DynamoDB,
 * pricing and CloudWatch SDK clients are mocked: no test calls AWS.
 *
 * Order of precedence: operator > AWS Price List > placeholder. A model the API
 * does not price uniquely never gets a guessed price: it keeps its last price
 * and is marked placeholder (never had an API price) or stale (had one).
 */

import { mockClient } from "aws-sdk-client-mock";
import {
  BedrockClient,
  ListFoundationModelsCommand,
  ListInferenceProfilesCommand,
} from "@aws-sdk/client-bedrock";
import { PricingClient } from "@aws-sdk/client-pricing";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  fakePricingClient,
  modelPair,
  priceItem,
} from "./fixtures/price-list-fixtures";
import type { PriceListClient } from "../utils/aws-price-list";

jest.mock("../../utils/events", () => {
  const actual = jest.requireActual("../../utils/events");
  return { ...actual, publishEvent: jest.fn().mockResolvedValue(undefined) };
});

const bedrockMock = mockClient(BedrockClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const pricingMock = mockClient(PricingClient);
const cloudWatchMock = mockClient(CloudWatchClient);

let syncModelCatalog: typeof import("../model-catalog-sync").syncModelCatalog;

const OLD_AT = "2026-01-01T00:00:00.000Z";

const MODELS: Array<[string, string]> = [
  ["prov.listed", "Listed Model"],
  ["prov.new", "New Model"],
  ["prov.new-unlisted", "Unlisted Model"],
  ["prov.operator", "Operator Model"],
  ["prov.unsourced", "Unsourced Model"],
  ["prov.legacy", "Legacy Model"],
  ["prov.refresh", "Refresh Model"],
  ["prov.lost", "Lost Model"],
  ["prov.ambiguous", "Ambiguous Model"],
  ["prov.badnum", "Badnum Model"],
  ["prov.already-stale", "Already Stale Model"],
  ["prov.recovered", "Recovered Model"],
  ["prov.alias", "Alias Source Name"],
  ["prov.placeholder-unlisted", "Placeholder Unlisted"],
];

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
  row("prov-listed", "placeholder", 0.003, 0.015),
  row("prov-operator", "operator", 0.001, 0.002),
  row("prov-unsourced", undefined, 0.001, 0.002),
  row("prov-legacy", "synced_default", 3, 15),
  row(
    "prov-refresh",
    "aws_price_list",
    0.001,
    0.005,
    "2026-06-01T00:00:00.000Z",
  ),
  row("prov-lost", "aws_price_list", 0.002, 0.01, "2026-06-01T00:00:00.000Z"),
  row(
    "prov-ambiguous",
    "aws_price_list",
    0.002,
    0.01,
    "2026-06-01T00:00:00.000Z",
  ),
  row("prov-badnum", "aws_price_list", 0.002, 0.01, "2026-06-01T00:00:00.000Z"),
  row(
    "prov-already-stale",
    "aws_price_list_stale",
    0.002,
    0.01,
    "2026-06-01T00:00:00.000Z",
  ),
  row(
    "prov-recovered",
    "aws_price_list_stale",
    0.002,
    0.01,
    "2026-06-01T00:00:00.000Z",
  ),
  row("prov-alias", "placeholder", 0.003, 0.015),
  row("prov-placeholder-unlisted", "placeholder", 0.003, 0.015),
  // Gone from Bedrock but API-priced earlier: deprecated, price untouched.
  row("prov-gone", "aws_price_list", 0.002, 0.01, "2026-06-01T00:00:00.000Z"),
];

function apiPages() {
  return {
    AmazonBedrock: [
      [
        ...modelPair("Listed Model", "4", "20"),
        ...modelPair("New Model", "5", "25"),
        ...modelPair("Operator Model", "4", "20"),
        ...modelPair("Unsourced Model", "4", "20"),
        ...modelPair("Legacy Model", "4", "20"),
        ...modelPair("Refresh Model", "4", "20"),
        ...modelPair("Recovered Model", "4", "20"),
        ...modelPair("Gone Model", "4", "20"),
      ],
    ],
    AmazonBedrockFoundationModels: [
      [
        // Two input items for one model: ambiguous.
        ...modelPair("Ambiguous Model", "4", "20"),
        priceItem({ model: "Ambiguous Model", kind: "input", usd: "4.5" }),
        // A refused number for one model.
        priceItem({ model: "Badnum Model", kind: "input", usd: "NaN" }),
        priceItem({ model: "Badnum Model", kind: "output", usd: "20" }),
        // The alias target: standard and global prices.
        ...modelPair("Alias Target", "5", "25"),
        ...modelPair("Alias Target", "4", "20", {
          usagetype: "USW2-MP:USW2_input_tokens_global_standard-Units",
          description:
            "AWS Marketplace software usage|us-west-2|Tokens, Global",
        }),
      ],
    ],
  };
}

const ALIASES = {
  schemaVersion: 1 as const,
  aliases: [
    {
      modelKey: "prov-alias",
      model: "Alias Target",
      variant: "global" as const,
    },
  ],
};

beforeAll(async () => {
  process.env.MODEL_CATALOG_TABLE = "citadel-model-catalog-test";
  ({ syncModelCatalog } = await import("../model-catalog-sync"));
});

beforeEach(() => {
  bedrockMock.reset();
  ddbMock.reset();
  pricingMock.reset();
  cloudWatchMock.reset();
  bedrockMock.on(ListFoundationModelsCommand).resolves({
    modelSummaries: MODELS.map(([modelId, modelName]) => ({
      modelId,
      modelName,
      providerName: "Anthropic",
      outputModalities: ["TEXT"],
    })),
  });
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

function deps(over: Record<string, unknown> = {}) {
  const client = fakePricingClient(apiPages());
  const publishPriceMetric = jest.fn().mockResolvedValue(undefined);
  return {
    client,
    publishPriceMetric,
    options: {
      pricingClient: client as unknown as PriceListClient,
      priceAliases: ALIASES,
      priceRegion: "us-west-2",
      publishPriceMetric,
      ...over,
    },
  };
}

describe("rows priced from the API", () => {
  test("a placeholder row for a model the API prices once per kind is rewritten", async () => {
    const { options } = deps();
    const result = await syncModelCatalog(options);
    const r = putFor("prov-listed")!;
    expect(r.pricingSource).toBe("aws_price_list");
    expect(r.inputPer1kTokens).toBe(0.004);
    expect(r.outputPer1kTokens).toBe(0.02);
    expect(r.currency).toBe("USD");
    expect(r.pricingUpdatedAt).toBe(result.syncedAt);
    expect(r.status).toBe("enabled");
    expect(r.discoveredAt).toBe(OLD_AT);
  });

  test("items in the SDK's own value type are priced exactly as plain strings are (CIT-835)", async () => {
    const plain = deps();
    const plainResult = await syncModelCatalog(plain.options);
    const plainPuts = new Map(
      ddbMock
        .commandCalls(PutCommand)
        .map((c) => c.args[0].input.Item as Record<string, unknown>)
        .map((i) => [i.modelKey, i] as const),
    );
    ddbMock.resetHistory();

    const client = fakePricingClient(apiPages(), { itemType: "sdk" });
    const publishPriceMetric = jest.fn().mockResolvedValue(undefined);
    const result = await syncModelCatalog({
      pricingClient: client as unknown as PriceListClient,
      priceAliases: ALIASES,
      priceRegion: "us-west-2",
      publishPriceMetric,
    });
    const first = (await client.send.mock.results[0].value) as {
      PriceList: unknown[];
    };
    expect(typeof first.PriceList[0]).toBe("object");
    expect(result.pricing).toMatchObject({ status: "ok" });
    expect(result.pricing).toEqual(plainResult.pricing);
    expect((result.pricing as { priced: number }).priced).toBeGreaterThan(0);
    expect(publishPriceMetric).toHaveBeenCalledWith(
      (result.pricing as { priced: number }).priced,
    );
    const r = putFor("prov-listed")!;
    expect(r.pricingSource).toBe("aws_price_list");
    expect(r.inputPer1kTokens).toBe(
      plainPuts.get("prov-listed")!.inputPer1kTokens,
    );
    expect(r.outputPer1kTokens).toBe(0.02);
  });

  test("a newly discovered model the API prices gets the API price", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-new")!;
    expect(r.pricingSource).toBe("aws_price_list");
    expect(r.inputPer1kTokens).toBe(0.005);
    expect(r.outputPer1kTokens).toBe(0.025);
    expect(r.status).toBe("discovered");
  });

  test("a row priced from an older API answer takes the new figures and date", async () => {
    const { options } = deps();
    const result = await syncModelCatalog(options);
    const r = putFor("prov-refresh")!;
    expect(r.inputPer1kTokens).toBe(0.004);
    expect(r.outputPer1kTokens).toBe(0.02);
    expect(r.pricingSource).toBe("aws_price_list");
    expect(r.pricingUpdatedAt).toBe(result.syncedAt);
  });

  test("a legacy row with the old sync's figures goes straight to the API price", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-legacy")!;
    expect(r.pricingSource).toBe("aws_price_list");
    expect(r.inputPer1kTokens).toBe(0.004);
  });

  test("a stale row whose model matches again is priced and no longer stale", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-recovered")!;
    expect(r.pricingSource).toBe("aws_price_list");
    expect(r.inputPer1kTokens).toBe(0.004);
  });

  test("the repo alias map names the API's model and the global variant", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-alias")!;
    expect(r.pricingSource).toBe("aws_price_list");
    expect(r.inputPer1kTokens).toBe(0.004);
    expect(r.outputPer1kTokens).toBe(0.02);
  });

  test("the injected client is the only one used (the SDK pricing client is untouched)", async () => {
    const { options, client } = deps();
    await syncModelCatalog(options);
    expect(client.send).toHaveBeenCalled();
    expect(pricingMock.calls()).toHaveLength(0);
  });
});

describe("rows the API must not touch", () => {
  test("an operator price is never overwritten, even for a model the API prices", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-operator")!;
    expect(r.pricingSource).toBe("operator");
    expect(r.inputPer1kTokens).toBe(0.001);
    expect(r.outputPer1kTokens).toBe(0.002);
    expect(r.pricingUpdatedAt).toBe(OLD_AT);
  });

  test("a priced row with no source is not overwritten", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-unsourced")!;
    expect(r.inputPer1kTokens).toBe(0.001);
    expect(r.pricingSource).toBeUndefined();
  });

  test("a row Bedrock no longer lists is deprecated and its price is not touched", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-gone")!;
    expect(r.status).toBe("deprecated");
    expect(r.pricingSource).toBe("aws_price_list");
    expect(r.inputPer1kTokens).toBe(0.002);
  });
});

describe("no match, several matches or a refused number: never a guess", () => {
  test("a new model the API does not list keeps the flagged provider placeholder", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-new-unlisted")!;
    expect(r.pricingSource).toBe("placeholder");
    expect(r.inputPer1kTokens).toBe(0.003);
    expect(r.outputPer1kTokens).toBe(0.015);
  });

  test("a placeholder row the API does not list stays exactly as it is", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-placeholder-unlisted")!;
    expect(r.pricingSource).toBe("placeholder");
    expect(r.inputPer1kTokens).toBe(0.003);
    expect(r.pricingUpdatedAt).toBe(OLD_AT);
  });

  test.each([
    ["prov-lost", "the API lists no such model"],
    ["prov-ambiguous", "the API lists two input prices"],
    ["prov-badnum", "an item has a number that is refused"],
  ])(
    "%s (%s): the last API price stays and the row is marked stale",
    async (key) => {
      const { options } = deps();
      await syncModelCatalog(options);
      const r = putFor(key)!;
      expect(r.inputPer1kTokens).toBe(0.002);
      expect(r.outputPer1kTokens).toBe(0.01);
      expect(r.pricingUpdatedAt).toBe("2026-06-01T00:00:00.000Z");
      expect(r.pricingSource).toBe("aws_price_list_stale");
    },
  );

  test("a row that is already stale is written back with its figures unchanged", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const r = putFor("prov-already-stale")!;
    expect(r.pricingSource).toBe("aws_price_list_stale");
    expect(r.inputPer1kTokens).toBe(0.002);
    expect(r.pricingUpdatedAt).toBe("2026-06-01T00:00:00.000Z");
  });

  test("no row anywhere gets a price that is not in the API answer or already on the row", async () => {
    const { options } = deps();
    await syncModelCatalog(options);
    const allowed = new Set([0.004, 0.005, 0.02, 0.025, 0.003, 0.015]);
    for (const c of ddbMock.commandCalls(PutCommand)) {
      const item = c.args[0].input.Item as Record<string, unknown>;
      const existing = EXISTING.find((e) => e.modelKey === item.modelKey);
      const fromRow = existing
        ? [existing.inputPer1kTokens, existing.outputPer1kTokens]
        : [];
      for (const v of [item.inputPer1kTokens, item.outputPer1kTokens]) {
        expect(allowed.has(v as number) || fromRow.includes(v)).toBe(true);
      }
    }
  });
});

describe("a failed price step leaves every price and the Bedrock work finishes", () => {
  function expectPricesUntouched() {
    for (const e of EXISTING) {
      // prov-gone is deprecated, not priced; prov-legacy gets the one-time
      // CIT-709 correction whatever the API does (asserted below).
      if (e.modelKey === "prov-gone" || e.modelKey === "prov-legacy") continue;
      const r = putFor(e.modelKey as string)!;
      expect(r.inputPer1kTokens).toBe(e.inputPer1kTokens);
      expect(r.outputPer1kTokens).toBe(e.outputPer1kTokens);
      expect(r.pricingSource).toBe(e.pricingSource);
      expect(r.pricingUpdatedAt).toBe(e.pricingUpdatedAt);
    }
    expect(putFor("prov-legacy")!.pricingSource).toBe("placeholder");
    expect(putFor("prov-legacy")!.inputPer1kTokens).toBe(0.003);
    // A new row still gets the flagged placeholder, never an API price.
    expect(putFor("prov-new")!.pricingSource).toBe("placeholder");
    expect(putFor("prov-new")!.inputPer1kTokens).toBe(0.003);
  }

  const failures: Array<
    [string, () => unknown, string, Record<string, unknown>]
  > = [
    [
      "the API is unreachable (client error)",
      () => ({ send: jest.fn().mockRejectedValue(new Error("AccessDenied")) }),
      "client_error",
      {},
    ],
    ["the API answers with no items", () => fakePricingClient({}), "empty", {}],
    [
      "the API never answers",
      () => ({ send: jest.fn(() => new Promise(() => undefined)) }),
      "timeout",
      { priceListOptions: { callTimeoutMs: 20 } },
    ],
    [
      "the API answers with items none of which the reader can take (CIT-835)",
      () => ({
        send: jest.fn(async () => ({
          PriceList: [1, null, {}, [], true],
        })),
      }),
      "unreadable_items",
      {},
    ],
    [
      "the API pages without end",
      () => ({
        send: jest.fn(async () => ({
          PriceList: [priceItem()],
          NextToken: "again",
        })),
      }),
      "call_cap",
      {},
    ],
  ];

  test.each(failures)(
    "when %s: prices stay, no refresh metric, the failure is counted",
    async (_name, makeClient, reason, extra) => {
      const publishPriceMetric = jest.fn().mockResolvedValue(undefined);
      const result = await syncModelCatalog({
        pricingClient: makeClient() as PriceListClient,
        priceAliases: ALIASES,
        priceRegion: "us-west-2",
        publishPriceMetric,
        ...extra,
      });
      expectPricesUntouched();
      expect(publishPriceMetric).not.toHaveBeenCalled();
      expect(result.pricing).toMatchObject({ status: "failed", reason });
      // The Bedrock work finished: every listed model was written.
      expect(ddbMock.commandCalls(PutCommand).length).toBeGreaterThanOrEqual(
        MODELS.length,
      );
    },
  );

  test("a spent time budget skips pricing and still finishes the Bedrock work", async () => {
    let t = 0;
    const slow = fakePricingClient(apiPages());
    const send = jest.fn(async (...args: unknown[]) => {
      t += 1000;
      return (slow.send as unknown as (...a: unknown[]) => Promise<unknown>)(
        ...args,
      );
    });
    const publishPriceMetric = jest.fn().mockResolvedValue(undefined);
    const result = await syncModelCatalog({
      pricingClient: { send } as unknown as PriceListClient,
      priceAliases: ALIASES,
      priceRegion: "us-west-2",
      publishPriceMetric,
      priceListOptions: { budgetMs: 1500, now: () => t },
    });
    expect(result.pricing).toMatchObject({
      status: "failed",
      reason: "timeout",
    });
    expectPricesUntouched();
    expect(publishPriceMetric).not.toHaveBeenCalled();
  });

  test("the summary event is unchanged by the price step", async () => {
    const { publishEvent } = jest.requireMock("../../utils/events");
    publishEvent.mockClear();
    const { options } = deps();
    const result = await syncModelCatalog(options);
    const payload = publishEvent.mock.calls[0][0].payload;
    expect(Object.keys(payload).sort()).toEqual(
      ["deprecated", "discovered", "syncedAt", "total", "updated"].sort(),
    );
    expect(payload.discovered).toBe(result.discovered);
  });
});

describe("without a region", () => {
  test("the price step fails closed with reason no_region and the SDK client is not used", async () => {
    const saved = process.env.AWS_REGION;
    delete process.env.AWS_REGION;
    try {
      const { client, publishPriceMetric } = deps({ priceRegion: undefined });
      const result = await syncModelCatalog({
        pricingClient: client as unknown as PriceListClient,
        priceAliases: ALIASES,
        publishPriceMetric,
      });
      expect(result.pricing).toEqual({ status: "failed", reason: "no_region" });
      expect(client.send).not.toHaveBeenCalled();
      expect(pricingMock.calls()).toHaveLength(0);
      expect(publishPriceMetric).not.toHaveBeenCalled();
    } finally {
      if (saved !== undefined) process.env.AWS_REGION = saved;
    }
  });
});

describe("the staleness signal", () => {
  test("a successful run publishes the number of rows priced from the API once", async () => {
    const { options, publishPriceMetric } = deps();
    const result = await syncModelCatalog(options);
    // listed, new, legacy, refresh, recovered, alias
    expect(publishPriceMetric).toHaveBeenCalledTimes(1);
    expect(publishPriceMetric).toHaveBeenCalledWith(6);
    expect(result.pricing).toMatchObject({ status: "ok", priced: 6 });
  });

  test("the metric is published after the catalog writes", async () => {
    const order: string[] = [];
    ddbMock.on(PutCommand).callsFake(() => {
      order.push("put");
      return {};
    });
    const { options } = deps({
      publishPriceMetric: jest.fn(async () => {
        order.push("metric");
      }),
    });
    await syncModelCatalog(options);
    expect(order[order.length - 1]).toBe("metric");
    expect(order.filter((o) => o === "metric")).toHaveLength(1);
  });

  test("a metric that cannot be published does not fail the sync", async () => {
    const spy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { options } = deps({
      publishPriceMetric: jest.fn().mockRejectedValue(new Error("denied")),
    });
    await expect(syncModelCatalog(options)).resolves.toBeDefined();
    spy.mockRestore();
  });

  test("a failed catalog write raises, so no refresh metric is published", async () => {
    ddbMock.on(PutCommand).rejects(new Error("throttled"));
    const { options, publishPriceMetric } = deps();
    await expect(syncModelCatalog(options)).rejects.toThrow("throttled");
    expect(publishPriceMetric).not.toHaveBeenCalled();
  });
});

describe("the default metric publisher", () => {
  test("puts ModelPricesRefreshed in Citadel/CostReconciler with the environment dimension", async () => {
    const { publishModelPricesRefreshed } =
      await import("../utils/price-refresh-metrics");
    process.env.ENVIRONMENT = "test";
    cloudWatchMock.onAnyCommand().resolves({});
    await publishModelPricesRefreshed(7);
    const calls = cloudWatchMock.calls();
    expect(calls).toHaveLength(1);
    const input = calls[0].args[0].input as {
      Namespace: string;
      MetricData: Array<{
        MetricName: string;
        Value: number;
        Dimensions: Array<{ Name: string; Value: string }>;
      }>;
    };
    expect(input.Namespace).toBe("Citadel/CostReconciler");
    expect(input.MetricData).toHaveLength(1);
    expect(input.MetricData[0].MetricName).toBe("ModelPricesRefreshed");
    expect(input.MetricData[0].Value).toBe(7);
    expect(input.MetricData[0].Dimensions).toEqual([
      { Name: "Environment", Value: "test" },
    ]);
  });

  test("a CloudWatch failure is logged and swallowed", async () => {
    const { publishModelPricesRefreshed } =
      await import("../utils/price-refresh-metrics");
    const spy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    cloudWatchMock.onAnyCommand().rejects(new Error("denied"));
    await expect(publishModelPricesRefreshed(1)).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
