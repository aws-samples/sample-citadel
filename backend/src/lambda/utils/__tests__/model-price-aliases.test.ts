/**
 * CIT-816: the repo's alias map. It names, for a catalog model key, the model
 * name the Price List API uses and which price variant (standard or global)
 * applies. It holds no prices.
 */

import * as fs from "fs";
import * as path from "path";
import shippedAliases from "../../../data/model-price-aliases.json";
import {
  loadPriceAliases,
  priceTargetFor,
  validatePriceAliases,
} from "../model-price-aliases";

describe("the shipped alias file", () => {
  test("is valid and holds no price field", () => {
    const map = validatePriceAliases(shippedAliases);
    expect(map.schemaVersion).toBe(1);
    expect(JSON.stringify(shippedAliases)).not.toMatch(
      /permillion|per1k|price"|usd/i,
    );
  });

  test("the retired price table file is gone from the repo", () => {
    const dataDir = path.join(__dirname, "..", "..", "..", "data");
    expect(fs.existsSync(path.join(dataDir, "model-prices.json"))).toBe(false);
    expect(
      fs.existsSync(path.join(__dirname, "..", "model-price-table.ts")),
    ).toBe(false);
  });
});

describe("validatePriceAliases", () => {
  const ok = {
    schemaVersion: 1,
    aliases: [
      { modelKey: "prov-llama-3-8b", model: "Llama 3 8B" },
      { modelKey: "prov-claude-x", model: "Claude X", variant: "global" },
    ],
  };

  test("accepts a valid map", () => {
    expect(validatePriceAliases(ok).aliases).toHaveLength(2);
  });

  test.each([
    ["a non-object", 5],
    ["a wrong schemaVersion", { ...ok, schemaVersion: 2 }],
    ["an unknown top-level field", { ...ok, prices: [] }],
    ["aliases that are not an array", { ...ok, aliases: {} }],
    [
      "an alias with an unknown field",
      { ...ok, aliases: [{ modelKey: "a-b", model: "M", inputPerMillion: 1 }] },
    ],
    [
      "a model key that is not a slug",
      { ...ok, aliases: [{ modelKey: "Not A Slug", model: "M" }] },
    ],
    [
      "an empty model name",
      { ...ok, aliases: [{ modelKey: "a-b", model: "  " }] },
    ],
    [
      "a model name with a control character",
      { ...ok, aliases: [{ modelKey: "a-b", model: "M\nX" }] },
    ],
    [
      "an unknown variant",
      { ...ok, aliases: [{ modelKey: "a-b", model: "M", variant: "cheap" }] },
    ],
    [
      "a duplicate model key",
      {
        ...ok,
        aliases: [
          { modelKey: "a-b", model: "M" },
          { modelKey: "a-b", model: "N" },
        ],
      },
    ],
  ])("refuses %s", (_name, raw) => {
    expect(() => validatePriceAliases(raw)).toThrow(/price alias/i);
  });
});

describe("loadPriceAliases", () => {
  test("an invalid map is logged and loads as empty, so no alias is applied", () => {
    const spy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const map = loadPriceAliases({ schemaVersion: 9 });
    expect(map.aliases).toEqual([]);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("priceTargetFor", () => {
  const map = validatePriceAliases({
    schemaVersion: 1,
    aliases: [
      { modelKey: "prov-llama-3-8b", model: "Llama 3 8B" },
      { modelKey: "prov-claude-x", model: "Claude X", variant: "global" },
    ],
  });

  test("an alias names the API's model name and variant", () => {
    expect(priceTargetFor("prov-claude-x", "Claude X Instruct", map)).toEqual({
      model: "Claude X",
      variant: "global",
    });
  });

  test("an alias without a variant means standard", () => {
    expect(
      priceTargetFor("prov-llama-3-8b", "Llama 3 8B Instruct", map),
    ).toEqual({ model: "Llama 3 8B", variant: "standard" });
  });

  test("without an alias the Bedrock model name is the join key, standard variant", () => {
    expect(priceTargetFor("prov-other", "Other Model", map)).toEqual({
      model: "Other Model",
      variant: "standard",
    });
  });

  test("without an alias and without a Bedrock model name there is no target", () => {
    expect(priceTargetFor("prov-other", undefined, map)).toBeUndefined();
    expect(priceTargetFor("prov-other", "  ", map)).toBeUndefined();
  });
});
