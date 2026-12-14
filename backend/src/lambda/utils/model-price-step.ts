/**
 * The price step of the daily model-catalog sync (CIT-816).
 *
 * Reads the Price List API once, then resolves a price for every catalog model
 * the sync is about to write. It never throws: any failure (API error, empty
 * answer, call cap, time budget) returns `status: "failed"`, and the sync then
 * leaves every price as it is and publishes no refresh metric.
 */

import {
  buildPriceCatalog,
  fetchPriceList,
  lookupPrice,
  PriceListError,
  type FetchPriceListOptions,
  type PriceListClient,
  type PriceLookup,
} from "./aws-price-list";
import { priceTargetFor, type PriceAliasMap } from "./model-price-aliases";

export interface PriceStepModel {
  modelKey: string;
  /** The model name Bedrock reports (ListFoundationModels `modelName`). */
  modelName?: string;
}

export interface PriceStepInput {
  client: PriceListClient;
  region: string;
  aliases: PriceAliasMap;
  models: readonly PriceStepModel[];
  fetchOptions?: Partial<Omit<FetchPriceListOptions, "region">>;
}

export type PriceStepResult =
  | {
      status: "ok";
      /** One lookup per model key; a key with no name to join on is `none`. */
      lookups: ReadonlyMap<string, PriceLookup>;
      calls: number;
      skippedItems: number;
    }
  | { status: "failed"; reason: string };

export async function runPriceStep(
  input: PriceStepInput,
): Promise<PriceStepResult> {
  try {
    const fetched = await fetchPriceList(input.client, {
      ...input.fetchOptions,
      region: input.region,
    });
    const catalog = buildPriceCatalog(fetched.items, input.region);
    const lookups = new Map<string, PriceLookup>();
    for (const model of input.models) {
      const target = priceTargetFor(
        model.modelKey,
        model.modelName,
        input.aliases,
      );
      lookups.set(
        model.modelKey,
        target
          ? lookupPrice(catalog, target.model, target.variant)
          : { status: "none" },
      );
    }
    return {
      status: "ok",
      lookups,
      calls: fetched.calls,
      skippedItems: catalog.skippedItems,
    };
  } catch (err) {
    if (err instanceof PriceListError) {
      console.error(
        `[model-catalog-sync] price step skipped (${err.reason}): ${err.message}`,
      );
      return { status: "failed", reason: err.reason };
    }
    console.error("[model-catalog-sync] price step failed unexpectedly:", err);
    return { status: "failed", reason: "unexpected" };
  }
}
