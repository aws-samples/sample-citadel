/**
 * Builders for AWS Price List `GetProducts` answers and a fake pricing client
 * (CIT-816). No test that uses these makes an AWS call: the fake client is a
 * plain object with a `send` method.
 *
 * The item shape follows what the API returned when it was probed read-only
 * (docs/MODEL_SELECTION.md, "Price List API"): one JSON string per product,
 * with `product.attributes` and `terms.OnDemand.<offer>.priceDimensions`.
 */

import { GetProductsCommand, PricingClient } from "@aws-sdk/client-pricing";
import { HttpResponse } from "@smithy/protocol-http";
import { Readable } from "node:stream";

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

/**
 * Items the way the installed SDK hands them over (CIT-835). The SDK reads each
 * `PriceList` entry into its own lazy JSON string object (`typeof` is
 * "object", not "string"). This runs the real client's deserializer over a
 * canned HTTP answer, so the value type is the SDK's own and not a copy of it.
 * It calls the base client's `send` directly, which a test that mocks
 * PricingClient does not replace, and no request leaves the process: the
 * request handler is a stub.
 */
export async function itemsAsSdkReturns(items: string[]): Promise<unknown[]> {
  const body = JSON.stringify({ PriceList: items });
  const client = new PricingClient({
    region: "us-east-1",
    credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "x" },
    maxAttempts: 1,
    requestHandler: {
      handle: async () => ({
        response: new HttpResponse({
          statusCode: 200,
          headers: { "content-type": "application/x-amz-json-1.1" },
          body: Readable.from([Buffer.from(body)]),
        }),
      }),
    } as never,
  });
  // The base client's `send`, which a test may have replaced on PricingClient.
  const baseSend = Object.getPrototypeOf(PricingClient.prototype).send as (
    this: PricingClient,
    command: GetProductsCommand,
  ) => Promise<unknown>;
  const output = await baseSend.call(
    client,
    new GetProductsCommand({ ServiceCode: "AmazonBedrock" }),
  );
  return (output as { PriceList?: unknown[] }).PriceList ?? [];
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
 * `itemType: "sdk"` returns the items as the installed SDK does (see
 * `itemsAsSdkReturns`); the default returns the plain strings.
 */
export function fakePricingClient(
  pages: Record<string, string[][]>,
  fake: { itemType?: "string" | "sdk" } = {},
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
        PriceList:
          fake.itemType === "sdk" ? await itemsAsSdkReturns(page) : page,
        NextToken: index + 1 < list.length ? String(index + 1) : undefined,
      };
    },
  );
  return { send, calls };
}
