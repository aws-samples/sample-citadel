/**
 * CIT-816: reading model prices from the AWS Price List API.
 * A fake pricing client stands in for the API; no test calls AWS.
 */

import {
  PRICE_LIST_REGION,
  PRICE_LIST_SERVICE_CODES,
  MAX_PRICE_LIST_CALLS,
  PRICE_LIST_PAGE_SIZE,
  PriceListError,
  buildPriceCatalog,
  fetchPriceList,
  lookupPrice,
  type PriceListClient,
} from "../aws-price-list";
import {
  fakePricingClient,
  itemsAsSdkReturns,
  modelPair,
  priceItem,
} from "../../__tests__/fixtures/price-list-fixtures";

const REGION = "us-west-2";

function catalogOf(...items: string[][]) {
  return buildPriceCatalog(items.flat(), REGION);
}

describe("constants", () => {
  test("the pricing endpoint region is pinned to us-east-1", () => {
    expect(PRICE_LIST_REGION).toBe("us-east-1");
  });

  test("the three service codes that hold Bedrock model prices are queried", () => {
    expect([...PRICE_LIST_SERVICE_CODES]).toEqual([
      "AmazonBedrock",
      "AmazonBedrockFoundationModels",
      "AmazonBedrockService",
    ]);
  });

  test("paging is capped at 30 calls", () => {
    expect(MAX_PRICE_LIST_CALLS).toBe(30);
  });
});

describe("fetchPriceList", () => {
  test("asks each service code for the region with a TERM_MATCH filter and a page size", async () => {
    const client = fakePricingClient({});
    await fetchPriceList(client as unknown as PriceListClient, {
      region: REGION,
    }).catch(() => undefined);
    const codes = client.calls.map((c) => c.serviceCode);
    expect(codes).toEqual([...PRICE_LIST_SERVICE_CODES]);
    for (const call of client.calls) {
      expect(call.commandName).toBe("GetProductsCommand");
      expect(call.maxResults).toBe(PRICE_LIST_PAGE_SIZE);
      expect(call.filters).toEqual([
        { Type: "TERM_MATCH", Field: "regionCode", Value: REGION },
      ]);
    }
  });

  test("follows NextToken across pages and returns every item", async () => {
    const client = fakePricingClient({
      AmazonBedrock: [[priceItem({ model: "A" })], [priceItem({ model: "B" })]],
      AmazonBedrockFoundationModels: [[priceItem({ model: "C" })]],
    });
    const result = await fetchPriceList(client as unknown as PriceListClient, {
      region: REGION,
    });
    expect(result.items).toHaveLength(3);
    expect(result.calls).toBe(4);
    expect(client.calls.map((c) => c.nextToken)).toEqual([
      undefined,
      "1",
      undefined,
      undefined,
    ]);
  });

  test("every call carries an abort signal (a timeout)", async () => {
    const client = fakePricingClient({
      AmazonBedrock: [[priceItem()]],
    });
    await fetchPriceList(client as unknown as PriceListClient, {
      region: REGION,
    });
    expect(client.calls.length).toBeGreaterThan(0);
    for (const call of client.calls) {
      expect(call.abortSignal).toBeInstanceOf(AbortSignal);
    }
  });

  test("a client that never answers fails with reason timeout", async () => {
    const send = jest.fn(() => new Promise(() => undefined));
    const started = Date.now();
    await expect(
      fetchPriceList({ send } as unknown as PriceListClient, {
        region: REGION,
        callTimeoutMs: 25,
      }),
    ).rejects.toMatchObject({ name: "PriceListError", reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("a spent time budget stops paging with reason timeout", async () => {
    let t = 0;
    const client = fakePricingClient({
      AmazonBedrock: [[priceItem()], [priceItem()], [priceItem()]],
    });
    const slowSend = jest.fn(async (...args: unknown[]) => {
      t += 40;
      return (client.send as unknown as (...a: unknown[]) => Promise<unknown>)(
        ...args,
      );
    });
    await expect(
      fetchPriceList({ send: slowSend } as unknown as PriceListClient, {
        region: REGION,
        budgetMs: 50,
        now: () => t,
      }),
    ).rejects.toMatchObject({ reason: "timeout" });
    expect(slowSend.mock.calls.length).toBeLessThan(3);
  });

  test("a service that never stops paging is cut at the call cap", async () => {
    const send = jest.fn(async () => ({
      PriceList: [priceItem()],
      NextToken: "again",
    }));
    await expect(
      fetchPriceList({ send } as unknown as PriceListClient, {
        region: REGION,
      }),
    ).rejects.toMatchObject({ reason: "call_cap" });
    expect(send).toHaveBeenCalledTimes(MAX_PRICE_LIST_CALLS);
  });

  test("an answer with no items at all fails with reason empty", async () => {
    const client = fakePricingClient({});
    await expect(
      fetchPriceList(client as unknown as PriceListClient, { region: REGION }),
    ).rejects.toMatchObject({ reason: "empty" });
  });

  test("a client error fails with reason client_error and keeps the cause", async () => {
    const boom = new Error("AccessDenied");
    const send = jest.fn().mockRejectedValue(boom);
    const err = await fetchPriceList({ send } as unknown as PriceListClient, {
      region: REGION,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PriceListError);
    expect((err as PriceListError).reason).toBe("client_error");
    expect((err as PriceListError).cause).toBe(boom);
  });

  test("a client that answers nothing (undefined) is an empty answer, not a crash", async () => {
    const send = jest.fn().mockResolvedValue(undefined);
    await expect(
      fetchPriceList({ send } as unknown as PriceListClient, {
        region: REGION,
      }),
    ).rejects.toMatchObject({ reason: "empty" });
  });
});

describe("lookupPrice: exactly one item per token kind", () => {
  test("one input and one output item (1M tokens) give a per-1k price", () => {
    const catalog = catalogOf(modelPair("Claude Test 1", "3.0", "15.0"));
    expect(lookupPrice(catalog, "Claude Test 1", "standard")).toEqual({
      status: "matched",
      inputPer1kTokens: 0.003,
      outputPer1kTokens: 0.015,
      currency: "USD",
    });
  });

  test("a 1K-token unit is already per 1k", () => {
    const catalog = catalogOf(
      modelPair("Old Model", "0.003", "0.015", { unit: "1K tokens" }),
    );
    expect(lookupPrice(catalog, "Old Model", "standard")).toMatchObject({
      status: "matched",
      inputPer1kTokens: 0.003,
      outputPer1kTokens: 0.015,
    });
  });

  test("the lower-case unit spelling 1k tokens is accepted", () => {
    const catalog = catalogOf(
      modelPair("Lower Unit", "0.002", "0.004", { unit: "1k tokens" }),
    );
    expect(lookupPrice(catalog, "Lower Unit", "standard").status).toBe(
      "matched",
    );
  });

  test("the model name matches ignoring case and surrounding spaces", () => {
    const catalog = catalogOf(modelPair("  Claude Test 1 ", "3.0", "15.0"));
    expect(lookupPrice(catalog, "claude TEST 1", "standard").status).toBe(
      "matched",
    );
  });

  test("an unknown model name is none", () => {
    const catalog = catalogOf(modelPair("Claude Test 1", "3.0", "15.0"));
    expect(lookupPrice(catalog, "Claude Test 2", "standard")).toEqual({
      status: "none",
    });
  });

  test("a model with an input item and no output item is none (never a guessed output price)", () => {
    const catalog = catalogOf([
      priceItem({ model: "Embedder", kind: "input", usd: "0.1" }),
    ]);
    expect(lookupPrice(catalog, "Embedder", "standard")).toEqual({
      status: "none",
    });
  });

  test("two input items for the same model and variant are ambiguous", () => {
    const catalog = catalogOf(modelPair("Twin", "3.0", "15.0"), [
      priceItem({ model: "Twin", kind: "input", usd: "3.5" }),
    ]);
    expect(lookupPrice(catalog, "Twin", "standard")).toEqual({
      status: "ambiguous",
    });
  });

  test("the same item from two service pages is still ambiguous, not deduplicated into a guess", () => {
    const pair = modelPair("Twin", "3.0", "15.0");
    const catalog = catalogOf(pair, pair);
    expect(lookupPrice(catalog, "Twin", "standard").status).toBe("ambiguous");
  });

  test("an item for another region is ignored", () => {
    const catalog = catalogOf(
      modelPair("Elsewhere", "3.0", "15.0", { region: "eu-west-1" }),
    );
    expect(lookupPrice(catalog, "Elsewhere", "standard").status).toBe("none");
  });

  test("an item with no model attribute can never be matched", () => {
    const item = JSON.parse(priceItem({ kind: "input" }));
    delete item.product.attributes.model;
    const catalog = buildPriceCatalog([JSON.stringify(item)], REGION);
    expect(lookupPrice(catalog, "Test Model", "standard").status).toBe("none");
  });
});

describe("lookupPrice: only plain on-demand token prices count", () => {
  const variants: Array<[string, Partial<Parameters<typeof priceItem>[0]>]> = [
    ["flex", { inferenceType: "Input tokens flex" }],
    ["priority", { inferenceType: "Input tokens priority" }],
    ["batch", { inferenceType: "input tokens batch" }],
    ["ultrafast", { inferenceType: "Input tokens ultrafast" }],
    ["prompt cache read", { inferenceType: "Prompt cache read input tokens" }],
    ["batch feature", { feature: "Batch Inference" }],
    ["provisioned throughput", { feature: "Provisioned Throughput" }],
    ["no feature", { feature: null }],
    ["service tier flex", { serviceTier: "flex" }],
    ["batch flag", { batch: "true" }],
    [
      "long context (usagetype)",
      { usagetype: "USW2-MP:USW2_input_tokens_long_ctx_standard-Units" },
    ],
    [
      "long context (description)",
      { description: "Input Tokens - Standard, Long Context" },
    ],
  ];

  test.each(variants)(
    "a %s item is not a candidate, so the model has no input price",
    (_name, spec) => {
      const catalog = catalogOf([
        priceItem({ model: "M", kind: "input", ...spec }),
        priceItem({ model: "M", kind: "output" }),
      ]);
      expect(lookupPrice(catalog, "M", "standard")).toEqual({ status: "none" });
    },
  );

  test("a flex item next to the standard item does not make the model ambiguous", () => {
    const catalog = catalogOf(modelPair("M", "3.0", "15.0"), [
      priceItem({
        model: "M",
        kind: "input",
        inferenceType: "Input tokens flex",
        usd: "1.5",
      }),
      priceItem({
        model: "M",
        kind: "output",
        inferenceType: "Output tokens flex",
        usd: "7.5",
      }),
    ]);
    expect(lookupPrice(catalog, "M", "standard")).toMatchObject({
      status: "matched",
      inputPer1kTokens: 0.003,
    });
  });
});

describe("lookupPrice: standard and global variants", () => {
  const catalog = () =>
    catalogOf(
      modelPair("Claude Test 1", "2.2", "11.0"),
      modelPair("Claude Test 1", "2.0", "10.0", {
        usagetype: "USW2-MP:USW2_input_tokens_global_standard-Units",
        description:
          "AWS Marketplace software usage|us-west-2|Tokens - Standard, Global",
      }),
    );

  test("the standard variant is the default and ignores the global items", () => {
    expect(lookupPrice(catalog(), "Claude Test 1", "standard")).toMatchObject({
      status: "matched",
      inputPer1kTokens: 0.0022,
      outputPer1kTokens: 0.011,
    });
  });

  test("the global variant picks only the global items", () => {
    expect(lookupPrice(catalog(), "Claude Test 1", "global")).toMatchObject({
      status: "matched",
      inputPer1kTokens: 0.002,
      outputPer1kTokens: 0.01,
    });
  });

  test("asking for global when the model has no global item is none", () => {
    const only = catalogOf(modelPair("Plain", "3.0", "15.0"));
    expect(lookupPrice(only, "Plain", "global")).toEqual({ status: "none" });
  });
});

describe("lookupPrice: a bad item is refused and never becomes a price", () => {
  const bad: Array<[string, Partial<Parameters<typeof priceItem>[0]>]> = [
    ["NaN", { usd: "NaN" }],
    ["Infinity", { usd: "Infinity" }],
    ["a negative number", { usd: "-1.0" }],
    ["an exponent form", { usd: "1e3" }],
    ["an empty string", { usd: "" }],
    ["text", { usd: "free" }],
    ["a number with spaces", { usd: " 3.0" }],
    ["a unit that is not tokens", { unit: "Requests" }],
    ["a per-hour unit", { unit: "hour" }],
    ["a missing unit", { unit: "" }],
    ["a currency other than USD", { pricePerUnit: { EUR: "3.0" } }],
    [
      "a second currency next to USD",
      { pricePerUnit: { USD: "3.0", EUR: "2.8" } },
    ],
    ["no price at all", { pricePerUnit: {} }],
    ["two price dimensions (tiers)", { dimensions: 2 }],
    ["two offer terms", { offers: 2 }],
  ];

  test.each(bad)("%s on the input item gives invalid", (_name, spec) => {
    const catalog = catalogOf([
      priceItem({ model: "Bad", kind: "input", ...spec }),
      priceItem({ model: "Bad", kind: "output", usd: "15.0" }),
    ]);
    expect(lookupPrice(catalog, "Bad", "standard")).toEqual({
      status: "invalid",
    });
  });

  test("a valid duplicate next to an invalid item does not rescue the model", () => {
    const catalog = catalogOf(modelPair("Bad", "3.0", "15.0"), [
      priceItem({ model: "Bad", kind: "input", usd: "NaN" }),
    ]);
    const result = lookupPrice(catalog, "Bad", "standard");
    expect(result.status).not.toBe("matched");
  });

  test("zero is a valid price (not negative)", () => {
    const catalog = catalogOf(modelPair("Free", "0", "0"));
    expect(lookupPrice(catalog, "Free", "standard")).toMatchObject({
      status: "matched",
      inputPer1kTokens: 0,
      outputPer1kTokens: 0,
    });
  });

  test("a bad item for one model does not touch another model's price", () => {
    const catalog = catalogOf(
      [priceItem({ model: "Bad", kind: "input", usd: "NaN" })],
      modelPair("Good", "3.0", "15.0"),
    );
    expect(lookupPrice(catalog, "Good", "standard").status).toBe("matched");
  });

  test("an item that is not JSON is skipped and counted", () => {
    const catalog = buildPriceCatalog(
      ["not json", "{}", ...modelPair("Good", "3.0", "15.0")],
      REGION,
    );
    expect(catalog.skippedItems).toBe(2);
    expect(lookupPrice(catalog, "Good", "standard").status).toBe("matched");
  });
});

describe("items as the installed SDK returns them (CIT-835)", () => {
  test("the SDK's items are objects, not plain strings", async () => {
    const [item] = await itemsAsSdkReturns([priceItem()]);
    expect(typeof item).toBe("object");
    expect(item).toBeInstanceOf(String);
  });

  test("a price list read through the SDK's deserializer prices the model", async () => {
    const items = await itemsAsSdkReturns(modelPair("Good", "3.0", "15.0"));
    const catalog = buildPriceCatalog(items, REGION);
    expect(catalog.skippedItems).toBe(0);
    expect(catalog.wrongTypeItems).toBe(0);
    expect(lookupPrice(catalog, "Good", "standard")).toEqual({
      status: "matched",
      inputPer1kTokens: 0.003,
      outputPer1kTokens: 0.015,
      currency: "USD",
    });
  });

  test("fetchPriceList keeps the SDK's items and the catalog built from them is priced", async () => {
    const client = fakePricingClient(
      { AmazonBedrock: [modelPair("Good", "3.0", "15.0")] },
      { itemType: "sdk" },
    );
    const fetched = await fetchPriceList(client as unknown as PriceListClient, {
      region: REGION,
    });
    expect(fetched.items).toHaveLength(2);
    expect(typeof fetched.items[0]).toBe("object");
    const catalog = buildPriceCatalog(fetched.items, REGION);
    expect(lookupPrice(catalog, "Good", "standard").status).toBe("matched");
  });

  test("a String object holding the JSON is read like a string", () => {
    const items = modelPair("Good", "3.0", "15.0").map((s) => new String(s));
    const catalog = buildPriceCatalog(items, REGION);
    expect(catalog.skippedItems).toBe(0);
    expect(lookupPrice(catalog, "Good", "standard").status).toBe("matched");
  });

  test("a lazy item whose text is not JSON is skipped as unparseable, not as a wrong type", async () => {
    const items = await itemsAsSdkReturns(["not json"]);
    const catalog = buildPriceCatalog(items, REGION);
    expect(catalog.skippedItems).toBe(1);
    expect(catalog.wrongTypeItems).toBe(0);
  });

  const wrongTypes: Array<[string, unknown]> = [
    ["a number", 42],
    ["null", null],
    ["undefined", undefined],
    ["a boolean", true],
    ["an array", [priceItem()]],
    ["an already parsed object", JSON.parse(priceItem())],
    ["an object that only looks like text", { toString: () => priceItem() }],
  ];

  test.each(wrongTypes)(
    "%s is refused, skipped and counted as a wrong type",
    (_name, raw) => {
      const catalog = buildPriceCatalog(
        [raw, ...modelPair("Good", "3.0", "15.0")],
        REGION,
      );
      expect(catalog.skippedItems).toBe(1);
      expect(catalog.wrongTypeItems).toBe(1);
      expect(lookupPrice(catalog, "Good", "standard").status).toBe("matched");
    },
  );

  test("an unparseable string is skipped but is not a wrong type", () => {
    const catalog = buildPriceCatalog(["not json"], REGION);
    expect(catalog.skippedItems).toBe(1);
    expect(catalog.wrongTypeItems).toBe(0);
  });
});
