/**
 * CIT-823: each entry of the shipped alias map prices its catalog model.
 *
 * The fixture file holds the real Price List items (us-west-2) of every Price
 * List model name the map points to, as the API returned them on 2026-12-15.
 * A fake pricing client answers with exactly that model's items; no test calls
 * AWS. The expected prices are written out here, not read from the map.
 */

import fixtureItems from "../../__tests__/fixtures/model-price-alias-items.json";
import { fakePricingClient } from "../../__tests__/fixtures/price-list-fixtures";
import { SECOND_PASS_ENTRIES } from "../../__tests__/fixtures/model-price-second-pass-entries";
import { modelKeyFromId } from "../../model-catalog-sync";
import { loadPriceAliases } from "../model-price-aliases";
import { runPriceStep } from "../model-price-step";

interface Entry {
  modelId: string;
  catalogName: string;
  priceListName: string;
  inputPer1k: number;
  outputPer1k: number;
}

const ENTRIES: Entry[] = [
  {
    modelId: "deepseek.r1-v1:0",
    catalogName: "DeepSeek-R1",
    priceListName: "R1",
    inputPer1k: 0.00135,
    outputPer1k: 0.0054,
  },
  {
    modelId: "deepseek.v3-v1:0",
    catalogName: "DeepSeek-V3.1",
    priceListName: "DeepSeek V3.1",
    inputPer1k: 0.00058,
    outputPer1k: 0.00168,
  },
  {
    modelId: "mistral.pixtral-large-2502-v1:0",
    catalogName: "Pixtral Large (25.02)",
    priceListName: "Pixtral Large 25.02",
    inputPer1k: 0.002,
    outputPer1k: 0.006,
  },
  {
    modelId: "openai.gpt-5.4",
    catalogName: "GPT 5.4",
    priceListName: "OpenAI GPT-5.4",
    inputPer1k: 0.00275,
    outputPer1k: 0.0165,
  },
  {
    modelId: "openai.gpt-5.5",
    catalogName: "GPT 5.5",
    priceListName: "OpenAI GPT-5.5",
    inputPer1k: 0.0055,
    outputPer1k: 0.033,
  },
  {
    modelId: "openai.gpt-5.6-luna",
    catalogName: "GPT-5.6 Luna",
    priceListName: "OpenAI GPT-5.6 Luna",
    inputPer1k: 0.00022,
    outputPer1k: 0.00132,
  },
  {
    modelId: "openai.gpt-5.6-sol",
    catalogName: "GPT-5.6 Sol",
    priceListName: "OpenAI GPT-5.6 Sol",
    inputPer1k: 0.0055,
    outputPer1k: 0.033,
  },
  {
    modelId: "openai.gpt-5.6-terra",
    catalogName: "GPT-5.6 Terra",
    priceListName: "OpenAI GPT-5.6 Terra",
    inputPer1k: 0.0022,
    outputPer1k: 0.0132,
  },
  {
    modelId: "openai.gpt-6-astra",
    catalogName: "GPT-6 Astra",
    priceListName: "OpenAI GPT-6 Astra",
    inputPer1k: 0.011,
    outputPer1k: 0.055,
  },
  {
    modelId: "openai.gpt-6.1-sol",
    catalogName: "GPT-6.1 Sol",
    priceListName: "OpenAI GPT-6.1 Sol",
    inputPer1k: 0.0022,
    outputPer1k: 0.011,
  },
  {
    modelId: "openai.gpt-6.1-terra",
    catalogName: "GPT-6.1 Terra",
    priceListName: "OpenAI GPT-6.1 Terra",
    inputPer1k: 0.0011,
    outputPer1k: 0.0055,
  },
  {
    modelId: "openai.gpt-6.2-astra",
    catalogName: "GPT-6.2 Astra",
    priceListName: "OpenAI GPT-6.2 Astra",
    inputPer1k: 0.0088,
    outputPer1k: 0.044,
  },
  {
    modelId: "openai.gpt-6.2-sol",
    catalogName: "GPT-6.2 Sol",
    priceListName: "OpenAI GPT-6.2 Sol",
    inputPer1k: 0.0022,
    outputPer1k: 0.011,
  },
  {
    modelId: "openai.gpt-6.3-astra",
    catalogName: "GPT-6.3 Astra",
    priceListName: "OpenAI GPT-6.3 Astra",
    inputPer1k: 0.0088,
    outputPer1k: 0.044,
  },
];

const items = fixtureItems as Record<string, string[]>;

describe("the shipped alias map prices the catalog models it names", () => {
  test.each(ENTRIES)(
    "$modelId ($catalogName) gets exactly the input and output price of $priceListName",
    async (entry) => {
      const client = fakePricingClient({
        AmazonBedrockFoundationModels: [items[entry.priceListName]],
      });
      const result = await runPriceStep({
        client,
        region: "us-west-2",
        aliases: loadPriceAliases(),
        models: [
          {
            modelKey: modelKeyFromId(entry.modelId),
            modelName: entry.catalogName,
          },
        ],
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.lookups.get(modelKeyFromId(entry.modelId))).toEqual({
        status: "matched",
        inputPer1kTokens: entry.inputPer1k,
        outputPer1kTokens: entry.outputPer1k,
        currency: "USD",
      });
    },
  );

  test("the map holds one entry for each model above and for each second-pass model, and no other", () => {
    const aliases = loadPriceAliases().aliases;
    expect(aliases.map((a) => [a.modelKey, a.model, a.variant]).sort()).toEqual(
      [...ENTRIES, ...SECOND_PASS_ENTRIES]
        .map((e) => [modelKeyFromId(e.modelId), e.priceListName, undefined])
        .sort(),
    );
  });

  test("each fixture holds items of its own Price List name only", () => {
    expect(Object.keys(items).sort()).toEqual(
      ENTRIES.map((e) => e.priceListName).sort(),
    );
    for (const [name, list] of Object.entries(items)) {
      for (const raw of list) {
        const model = JSON.parse(raw).product.attributes.model as string;
        expect(model.trim().toLowerCase()).toBe(name.toLowerCase());
      }
    }
  });
});
