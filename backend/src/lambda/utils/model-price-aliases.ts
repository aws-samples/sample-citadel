/**
 * Alias map between catalog models and AWS Price List items (CIT-816).
 *
 * The daily catalog sync joins a catalog model to the Price List API by name:
 * the model name Bedrock reports (ListFoundationModels `modelName`) must equal
 * the item's `model` attribute, ignoring case and surrounding spaces. The API
 * has no attribute that carries the Bedrock model id, and some names differ
 * ("Llama 3 8B Instruct" in Bedrock, "Llama 3 8B" in the API). This file holds
 * the explicit, reviewed exceptions, `backend/src/data/model-price-aliases.json`:
 *
 *   schemaVersion  1
 *   aliases[]      { modelKey, model, variant? }
 *
 * `model` is the name the API uses. `variant` is "standard" (the default) or
 * "global": for some models the API lists a standard price and a price for the
 * global cross-region profile, and a catalog row stores exactly one price.
 *
 * The file holds NO price. A price comes only from the API's answer. A name that
 * is neither equal nor aliased finds no item, so the model keeps its last price
 * and is marked (placeholder or stale); nothing is matched by similarity.
 */

import shippedAliases from "../../data/model-price-aliases.json";

export type PriceVariant = "standard" | "global";

export interface PriceAlias {
  modelKey: string;
  model: string;
  variant?: PriceVariant;
}

export interface PriceAliasMap {
  schemaVersion: 1;
  aliases: PriceAlias[];
}

/** What to look for in the API for one catalog model. */
export interface PriceTarget {
  model: string;
  variant: PriceVariant;
}

const MODEL_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const MAX_MODEL_NAME_LENGTH = 200;
const VARIANTS: readonly string[] = ["standard", "global"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validates a parsed alias map; throws one Error listing every problem. */
export function validatePriceAliases(raw: unknown): PriceAliasMap {
  if (!isRecord(raw)) throw new Error("price alias map must be an object");
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (key !== "schemaVersion" && key !== "aliases") {
      problems.push(`unknown field ${key}`);
    }
  }
  if (raw.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  if (!Array.isArray(raw.aliases)) {
    problems.push("aliases must be an array");
  } else {
    const seen = new Set<string>();
    raw.aliases.forEach((entry: unknown, i: number) => {
      const at = `aliases[${i}]`;
      if (!isRecord(entry)) {
        problems.push(`${at} must be an object`);
        return;
      }
      for (const key of Object.keys(entry)) {
        if (key !== "modelKey" && key !== "model" && key !== "variant") {
          problems.push(`${at} has an unknown field ${key}`);
        }
      }
      const modelKey = entry.modelKey;
      if (typeof modelKey !== "string" || !MODEL_KEY_RE.test(modelKey)) {
        problems.push(`${at}.modelKey is missing or not a model key`);
      } else if (seen.has(modelKey)) {
        problems.push(`${at} is a duplicate modelKey ${modelKey}`);
      } else {
        seen.add(modelKey);
      }
      const model = entry.model;
      if (
        typeof model !== "string" ||
        model.trim().length === 0 ||
        model.length > MAX_MODEL_NAME_LENGTH ||
        CONTROL_CHAR_RE.test(model)
      ) {
        problems.push(
          `${at}.model must be a name of 1 to ${MAX_MODEL_NAME_LENGTH} characters with no control characters`,
        );
      }
      if (
        entry.variant !== undefined &&
        !(typeof entry.variant === "string" && VARIANTS.includes(entry.variant))
      ) {
        problems.push(`${at}.variant must be "standard" or "global"`);
      }
    });
  }
  if (problems.length > 0) {
    throw new Error(`invalid price alias map: ${problems.join("; ")}`);
  }
  return raw as unknown as PriceAliasMap;
}

const EMPTY_ALIASES: PriceAliasMap = { schemaVersion: 1, aliases: [] };

/**
 * Validates `raw` (the shipped file by default). An invalid map is logged and
 * loads as empty, so no alias is applied and no bad name is used.
 */
export function loadPriceAliases(raw: unknown = shippedAliases): PriceAliasMap {
  try {
    return validatePriceAliases(raw);
  } catch (err) {
    console.error(
      "[model-price-aliases] alias map refused, using none:",
      err instanceof Error ? err.message : String(err),
    );
    return EMPTY_ALIASES;
  }
}

/**
 * The API model name and variant to look up for a catalog model: its alias
 * entry, else the name Bedrock reports with the standard variant, else nothing.
 */
export function priceTargetFor(
  modelKey: string,
  bedrockModelName: string | undefined,
  aliases: PriceAliasMap,
): PriceTarget | undefined {
  const alias = aliases.aliases.find((a) => a.modelKey === modelKey);
  if (alias) {
    return { model: alias.model, variant: alias.variant ?? "standard" };
  }
  if (typeof bedrockModelName === "string" && bedrockModelName.trim()) {
    return { model: bedrockModelName, variant: "standard" };
  }
  return undefined;
}
