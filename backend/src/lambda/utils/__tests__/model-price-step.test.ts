/**
 * CIT-835: the price step with items as the installed SDK returns them, and
 * the failure when the reader can take none of the items. A fake pricing client
 * stands in for the API; no test calls AWS.
 */

import { runPriceStep } from "../model-price-step";
import type { PriceListClient } from "../aws-price-list";
import {
  fakePricingClient,
  modelPair,
} from "../../__tests__/fixtures/price-list-fixtures";

const REGION = "us-west-2";
const ALIASES = { schemaVersion: 1 as const, aliases: [] };
const MODELS = [{ modelKey: "prov-good", modelName: "Good" }];

function stepWith(client: unknown) {
  return runPriceStep({
    client: client as PriceListClient,
    region: REGION,
    aliases: ALIASES,
    models: MODELS,
  });
}

/** The first service code answers with `items`, the others with nothing. */
function clientAnswering(items: unknown[]) {
  let first = true;
  return {
    send: jest.fn(async () => {
      const PriceList = first ? items : [];
      first = false;
      return { PriceList };
    }),
  };
}

let warn: jest.SpyInstance;
let error: jest.SpyInstance;

beforeEach(() => {
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  error = jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  error.mockRestore();
});

describe("runPriceStep with the SDK's item type", () => {
  test("items in the SDK's own value type are priced", async () => {
    const result = await stepWith(
      fakePricingClient(
        { AmazonBedrock: [modelPair("Good", "3.0", "15.0")] },
        { itemType: "sdk" },
      ),
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.skippedItems).toBe(0);
    expect(result.lookups.get("prov-good")).toMatchObject({
      status: "matched",
      inputPer1kTokens: 0.003,
    });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("runPriceStep skipped items", () => {
  test("some items of a wrong type: the step is ok and the warning says how many", async () => {
    const result = await stepWith(
      clientAnswering([42, null, ...modelPair("Good", "3.0", "15.0")]),
    );
    expect(result.status).toBe("ok");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/2 of 4 .*wrong type/);
  });

  test("every item of a wrong type: the step fails with reason unreadable_items", async () => {
    const result = await stepWith(clientAnswering([42, null, {}, []]));
    expect(result).toEqual({ status: "failed", reason: "unreadable_items" });
    expect(error).toHaveBeenCalled();
    expect(String(error.mock.calls[0][0])).toMatch(/4 of 4 .*wrong type/);
  });

  test("every item unparseable text: the step fails the same way", async () => {
    const result = await stepWith(clientAnswering(["not json", "{}"]));
    expect(result).toEqual({ status: "failed", reason: "unreadable_items" });
  });

  test("items that parse but hold no model price are not skipped: the step stays ok", async () => {
    const result = await stepWith(
      fakePricingClient({
        AmazonBedrock: [modelPair("Other", "3.0", "15.0")],
      }),
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.lookups.get("prov-good")).toEqual({ status: "none" });
  });
});
