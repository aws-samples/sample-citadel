/**
 * Builders for AWS Price List `GetProducts` answers and a fake pricing client
 * (CIT-816). No test that uses these makes an AWS call: the fake client is a
 * plain object with a `send` method.
 *
 * The item shape follows what the API returned when it was probed read-only
 * (docs/MODEL_SELECTION.md, "Price List API"): one JSON string per product,
 * with `product.attributes` and `terms.OnDemand.<offer>.priceDimensions`.
 */

export interface ItemSpec {
  model?: string;
  kind?: "input" | "output";
  /** Value of the `inferenceType` attribute; defaults to "Input tokens" or "Output tokens". */
  inferenceType?: string;
  feature?: string | null;
  usagetype?: string;
  description?: string;
  unit?: string;
  /** The USD price as the API writes it (a string). */
  usd?: string;
  /** Replaces the whole pricePerUnit object. */
  pricePerUnit?: Record<string, string>;
  region?: string;
  serviceTier?: string;
  batch?: string;
  /** Number of price dimensions in the one offer term (default 1). */
  dimensions?: number;
  /** Number of offer terms (default 1). */
  offers?: number;
}

let skuCounter = 0;

/** One GetProducts `PriceList` entry (a JSON string). */
export function priceItem(spec: ItemSpec = {}): string {
  skuCounter += 1;
  const kind = spec.kind ?? "input";
  const sku = `SKU${skuCounter}`;
  const attributes: Record<string, unknown> = {
    regionCode: spec.region ?? "us-west-2",
    servicecode: "AmazonBedrockFoundationModels",
    model: spec.model ?? "Test Model",
    provider: "Test",
    inferenceType:
      spec.inferenceType ??
      (kind === "input" ? "Input tokens" : "Output tokens"),
    usagetype: spec.usagetype ?? `USW2-MP:USW2_${kind}_tokens_standard-Units`,
  };
  if (spec.feature !== null) {
    attributes.feature = spec.feature ?? "On-demand Inference";
  }
  if (spec.serviceTier !== undefined)
    attributes.service_tier = spec.serviceTier;
  if (spec.batch !== undefined) attributes.batch = spec.batch;

  const dimensionCount = spec.dimensions ?? 1;
  const offerCount = spec.offers ?? 1;
  const onDemand: Record<string, unknown> = {};
  for (let o = 0; o < offerCount; o += 1) {
    const offerKey = `${sku}.OFFER${o}`;
    const priceDimensions: Record<string, unknown> = {};
    for (let d = 0; d < dimensionCount; d += 1) {
      const rate = `${offerKey}.RATE${d}`;
      priceDimensions[rate] = {
        unit: spec.unit ?? "1M tokens",
        endRange: "Inf",
        beginRange: "0",
        description:
          spec.description ??
          `AWS Marketplace software usage|us-west-2|${kind === "input" ? "Input" : "Output"} Tokens - Standard`,
        appliesTo: [],
        rateCode: rate,
        pricePerUnit: spec.pricePerUnit ?? { USD: spec.usd ?? "1.0000000000" },
      };
    }
    onDemand[offerKey] = {
      priceDimensions,
      sku,
      effectiveDate: "2026-12-01T00:00:00Z",
      offerTermCode: `OFFER${o}`,
      termAttributes: {},
    };
  }
  return JSON.stringify({
    product: { productFamily: "Amazon Bedrock", attributes, sku },
    serviceCode: "AmazonBedrockFoundationModels",
    terms: { OnDemand: onDemand },
    version: "20261211204013",
    publicationDate: "2026-12-11T20:40:13Z",
  });
}

/** An input item and an output item for one model, 1M-token unit. */
export function modelPair(
  model: string,
  inputUsdPerMillion: string,
  outputUsdPerMillion: string,
  extra: Partial<ItemSpec> = {},
): string[] {
  return [
    priceItem({ model, kind: "input", usd: inputUsdPerMillion, ...extra }),
    priceItem({ model, kind: "output", usd: outputUsdPerMillion, ...extra }),
  ];
}

export interface FakeCall {
  serviceCode?: string;
  nextToken?: string;
  maxResults?: number;
  filters?: Array<{ Type?: string; Field?: string; Value?: string }>;
  abortSignal?: AbortSignal;
  commandName: string;
}

export interface FakePricingClient {
  send: jest.Mock;
  calls: FakeCall[];
}

/**
 * A fake pricing client. `pages[serviceCode]` is the list of pages (each a list
 * of items) the client returns for that service code; every page but the last
 * carries a NextToken. A service code with no entry answers with an empty page.
 */
export function fakePricingClient(
  pages: Record<string, string[][]>,
): FakePricingClient {
  const calls: FakeCall[] = [];
  const send = jest.fn(
    async (
      command: {
        input?: Record<string, unknown>;
        constructor: { name: string };
      },
      options?: { abortSignal?: AbortSignal },
    ) => {
      const input = (command.input ?? {}) as {
        ServiceCode?: string;
        NextToken?: string;
        MaxResults?: number;
        Filters?: FakeCall["filters"];
      };
      calls.push({
        commandName: command.constructor.name,
        serviceCode: input.ServiceCode,
        nextToken: input.NextToken,
        maxResults: input.MaxResults,
        filters: input.Filters,
        abortSignal: options?.abortSignal,
      });
      const list = pages[input.ServiceCode ?? ""] ?? [[]];
      const index = input.NextToken ? Number(input.NextToken) : 0;
      const page = list[index] ?? [];
      return {
        PriceList: page,
        NextToken: index + 1 < list.length ? String(index + 1) : undefined,
      };
    },
  );
  return { send, calls };
}
