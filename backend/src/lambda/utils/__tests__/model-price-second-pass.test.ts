/**
 * CIT-827: price aliases whose proof is an attribute of the Price List item.
 *
 * Each entry of the second pass is priced from that model's real items (us-west-2,
 * as the API returned them on 2026-12-15) through a fake pricing client; no test
 * calls AWS. A second test reads the fixture itself and checks the evidence: the
 * item's usagetype and provider attributes name the catalog model. The models
 * left out have no alias.
 */

import fixtureItems from "../../__tests__/fixtures/model-price-second-pass-items.json";
import {
  LEFT_OUT,
  SECOND_PASS_ENTRIES,
  attributesNameModel,
  distinctivePart,
} from "../../__tests__/fixtures/model-price-second-pass-entries";
import { fakePricingClient } from "../../__tests__/fixtures/price-list-fixtures";
import { modelKeyFromId } from "../../model-catalog-sync";
import { loadPriceAliases } from "../model-price-aliases";
import { runPriceStep } from "../model-price-step";

const items = fixtureItems as Record<string, string[]>;

interface Attributes {
  model: string;
  provider?: string;
  usagetype: string;
  feature?: string;
  inferenceType?: string;
  service_tier?: string;
  batch?: string;
}

function attributesOf(raw: string): Attributes {
  return JSON.parse(raw).product.attributes as Attributes;
}

/** The plain on-demand input or output items, as the join counts them. */
function plainOnDemand(list: string[], kind: "Input" | "Output"): Attributes[] {
  return list
    .map(attributesOf)
    .filter(
      (a) =>
        a.feature === "On-demand Inference" &&
        a.inferenceType === `${kind} tokens` &&
        (a.service_tier === undefined || a.service_tier === "standard") &&
        (a.batch === undefined || a.batch === "false"),
    );
}

describe("the second-pass aliases price the catalog models they name", () => {
  test.each(SECOND_PASS_ENTRIES)(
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

  test("without its alias no entry finds a price by the catalog name", async () => {
    for (const entry of SECOND_PASS_ENTRIES) {
      const client = fakePricingClient({
        AmazonBedrockFoundationModels: [items[entry.priceListName]],
      });
      const result = await runPriceStep({
        client,
        region: "us-west-2",
        aliases: { schemaVersion: 1, aliases: [] },
        models: [
          {
            modelKey: modelKeyFromId(entry.modelId),
            modelName: entry.catalogName,
          },
        ],
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") continue;
      expect(
        result.lookups.get(modelKeyFromId(entry.modelId))?.status,
      ).not.toBe("matched");
    }
  });
});

describe("the proof of each entry is an attribute of its items", () => {
  test.each(SECOND_PASS_ENTRIES)(
    "$modelId: the usagetype and provider of the one input and one output item name it",
    (entry) => {
      const list = items[entry.priceListName];
      const inputs = plainOnDemand(list, "Input");
      const outputs = plainOnDemand(list, "Output");
      expect(inputs).toHaveLength(1);
      expect(outputs).toHaveLength(1);
      expect(inputs[0].usagetype).toBe(
        `USW2-${entry.usagetypeStem}-input-tokens`,
      );
      expect(outputs[0].usagetype).toBe(
        `USW2-${entry.usagetypeStem}-output-tokens`,
      );
      expect(inputs[0].provider).toBe(entry.provider);
      expect(outputs[0].provider).toBe(entry.provider);
      expect(
        attributesNameModel(entry.modelId, entry.provider, entry.usagetypeStem),
      ).toBe(true);
    },
  );

  test("the evidence check refuses a usagetype that only looks like the id", () => {
    // Real Price List values of models this pass left out.
    expect(
      attributesNameModel("amazon.nova-2-lite-v1:0", "", "Nova2.0Lite"),
    ).toBe(false);
    expect(
      attributesNameModel(
        "nvidia.nemotron-nano-12b-v2",
        "Nvidia",
        "Nemotron-Nano-12B-V2-VL-BF16",
      ),
    ).toBe(false);
    expect(
      attributesNameModel(
        "mistral.voxtral-small-24b-2507",
        "Mistral",
        "Voxtral-Mini-24B-2507",
      ),
    ).toBe(false);
    expect(
      attributesNameModel(
        "mistral.mistral-large-2402-v1:0",
        "Mistral",
        "MistralLarge",
      ),
    ).toBe(false);
    expect(attributesNameModel("zai.glm-5.3", "Z AI", "zai.glm5")).toBe(false);
    // The size or the version must agree, not only the family.
    expect(
      attributesNameModel(
        "meta.llama3-1-70b-instruct-v1:0",
        "Meta",
        "Llama3-3-70B",
      ),
    ).toBe(false);
    expect(
      attributesNameModel(
        "meta.llama3-1-70b-instruct-v1:0",
        "Meta",
        "Llama3-1-8B",
      ),
    ).toBe(false);
    // The provider attribute must agree too.
    expect(
      attributesNameModel(
        "meta.llama3-70b-instruct-v1:0",
        "Mistral",
        "Llama3-70B",
      ),
    ).toBe(false);
  });

  test("the distinctive part drops the provider, the version ending and a tuning word", () => {
    expect(distinctivePart("meta.llama3-1-70b-instruct-v1:0")).toBe(
      "llama3-1-70b",
    );
    expect(distinctivePart("google.gemma-3-12b-it")).toBe("gemma-3-12b");
    expect(distinctivePart("mistral.magistral-small-2509")).toBe(
      "magistral-small-2509",
    );
    expect(distinctivePart("qwen.qwen3-32b-v1:0")).toBe("qwen3-32b");
  });

  test("each fixture holds items of its own Price List name only", () => {
    expect(Object.keys(items).sort()).toEqual(
      SECOND_PASS_ENTRIES.map((e) => e.priceListName).sort(),
    );
    for (const [name, list] of Object.entries(items)) {
      for (const raw of list) {
        expect(attributesOf(raw).model.trim().toLowerCase()).toBe(
          name.toLowerCase(),
        );
      }
    }
  });
});

describe("the models the second pass left out", () => {
  test("none of them has an alias", () => {
    const keys = new Set(loadPriceAliases().aliases.map((a) => a.modelKey));
    for (const left of LEFT_OUT) {
      expect(keys.has(modelKeyFromId(left.modelId))).toBe(false);
    }
  });

  test("no model is both added and left out, and each reason is stated", () => {
    const added = new Set(SECOND_PASS_ENTRIES.map((e) => e.modelId));
    for (const left of LEFT_OUT) {
      expect(added.has(left.modelId)).toBe(false);
      expect(left.reason.length).toBeGreaterThan(20);
    }
    expect(SECOND_PASS_ENTRIES.length + LEFT_OUT.length).toBe(32);
  });
});
