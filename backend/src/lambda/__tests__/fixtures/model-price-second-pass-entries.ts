/**
 * CIT-827: the models the second pass priced by alias, and the ones it left out.
 *
 * An entry is here only when an ATTRIBUTE of the model's Price List items names
 * the catalog model: the item's `usagetype` (without its region prefix and its
 * `-input-tokens` or `-output-tokens` ending) is the model id's distinctive
 * part, and the item's `provider` attribute is the id's provider. A name that
 * merely looks like the id is no evidence. The prices below are what the real
 * items held on 2026-12-15 (region us-west-2); the map file holds none.
 */

export interface SecondPassEntry {
  modelId: string;
  catalogName: string;
  /** The `model` attribute of the Price List items. */
  priceListName: string;
  /** The `provider` attribute of those items. */
  provider: string;
  /** The `usagetype` of the items between `USW2-` and `-input-tokens`. */
  usagetypeStem: string;
  inputPer1k: number;
  outputPer1k: number;
}

export interface LeftOut {
  modelId: string;
  reason: string;
}

export const SECOND_PASS_ENTRIES: SecondPassEntry[] = [
  {
    modelId: "google.gemma-3-12b-it",
    catalogName: "Gemma 3 12B IT",
    priceListName: "Gemma 3 12B",
    provider: "Google",
    usagetypeStem: "Gemma-3-12B-IT",
    inputPer1k: 0.00009,
    outputPer1k: 0.00029,
  },
  {
    modelId: "google.gemma-3-27b-it",
    catalogName: "Gemma 3 27B PT",
    priceListName: "Gemma 3 27B",
    provider: "Google",
    usagetypeStem: "Gemma-3-27B-IT",
    inputPer1k: 0.00023,
    outputPer1k: 0.00038,
  },
  {
    modelId: "google.gemma-3-4b-it",
    catalogName: "Gemma 3 4B IT",
    priceListName: "Gemma 3 4B",
    provider: "Google",
    usagetypeStem: "Gemma-3-4B-IT",
    inputPer1k: 0.00004,
    outputPer1k: 0.00008,
  },
  {
    modelId: "meta.llama3-1-70b-instruct-v1:0",
    catalogName: "Llama 3.1 70B Instruct",
    priceListName: "Llama 3.1 70B",
    provider: "Meta",
    usagetypeStem: "Llama3-1-70B",
    inputPer1k: 0.00072,
    outputPer1k: 0.00072,
  },
  {
    modelId: "meta.llama3-1-8b-instruct-v1:0",
    catalogName: "Llama 3.1 8B Instruct",
    priceListName: "Llama 3.1 8B",
    provider: "Meta",
    usagetypeStem: "Llama3-1-8B",
    inputPer1k: 0.00022,
    outputPer1k: 0.00022,
  },
  {
    modelId: "meta.llama3-3-70b-instruct-v1:0",
    catalogName: "Llama 3.3 70B Instruct",
    priceListName: "Llama 3.3 70B",
    provider: "Meta",
    usagetypeStem: "Llama3-3-70B",
    inputPer1k: 0.00072,
    outputPer1k: 0.00072,
  },
  {
    modelId: "meta.llama3-70b-instruct-v1:0",
    catalogName: "Llama 3 70B Instruct",
    priceListName: "Llama 3 70B",
    provider: "Meta",
    usagetypeStem: "Llama3-70B",
    inputPer1k: 0.00265,
    outputPer1k: 0.0035,
  },
  {
    modelId: "meta.llama3-8b-instruct-v1:0",
    catalogName: "Llama 3 8B Instruct",
    priceListName: "Llama 3 8B",
    provider: "Meta",
    usagetypeStem: "Llama3-8B",
    inputPer1k: 0.0003,
    outputPer1k: 0.0006,
  },
  {
    modelId: "meta.llama4-maverick-17b-instruct-v1:0",
    catalogName: "Llama 4 Maverick 17B Instruct",
    priceListName: "Llama 4 Maverick 17B",
    provider: "Meta",
    usagetypeStem: "Llama4-Maverick-17B",
    inputPer1k: 0.00024,
    outputPer1k: 0.00097,
  },
  {
    modelId: "meta.llama4-scout-17b-instruct-v1:0",
    catalogName: "Llama 4 Scout 17B Instruct",
    priceListName: "Llama 4 Scout 17B",
    provider: "Meta",
    usagetypeStem: "Llama4-Scout-17B",
    inputPer1k: 0.00017,
    outputPer1k: 0.00066,
  },
  {
    modelId: "mistral.magistral-small-2509",
    catalogName: "Magistral Small 2509",
    priceListName: "Magistral Small 1.2",
    provider: "Mistral",
    usagetypeStem: "Magistral-Small-2509",
    inputPer1k: 0.0005,
    outputPer1k: 0.0015,
  },
  {
    modelId: "mistral.ministral-3-3b-instruct",
    catalogName: "Ministral 3B",
    priceListName: "Ministral 3B 3.0",
    provider: "Mistral",
    usagetypeStem: "Ministral-3-3b-Instruct",
    inputPer1k: 0.0001,
    outputPer1k: 0.0001,
  },
  {
    modelId: "mistral.ministral-3-8b-instruct",
    catalogName: "Ministral 3 8B",
    priceListName: "Ministral 8B 3.0",
    provider: "Mistral",
    usagetypeStem: "Ministral-3-8b-Instruct",
    inputPer1k: 0.00015,
    outputPer1k: 0.00015,
  },
  {
    modelId: "mistral.mistral-7b-instruct-v0:2",
    catalogName: "Mistral 7B Instruct",
    priceListName: "Mistral 7B",
    provider: "Mistral",
    usagetypeStem: "Mistral7B",
    inputPer1k: 0.00015,
    outputPer1k: 0.0002,
  },
  {
    modelId: "mistral.mistral-large-2407-v1:0",
    catalogName: "Mistral Large (24.07)",
    priceListName: "Mistral Large 2407",
    provider: "Mistral",
    usagetypeStem: "MistralLarge2407",
    inputPer1k: 0.002,
    outputPer1k: 0.006,
  },
  {
    modelId: "mistral.mixtral-8x7b-instruct-v0:1",
    catalogName: "Mixtral 8x7B Instruct",
    priceListName: "Mixtral 8x7B",
    provider: "Mistral",
    usagetypeStem: "Mixtral8x7B",
    inputPer1k: 0.00045,
    outputPer1k: 0.0007,
  },
  {
    modelId: "mistral.voxtral-mini-3b-2507",
    catalogName: "Voxtral Mini 3B 2507",
    priceListName: "Voxtral Mini 1.0",
    provider: "Mistral",
    usagetypeStem: "Voxtral-Mini-3B-2507",
    inputPer1k: 0.00004,
    outputPer1k: 0.00004,
  },
  {
    modelId: "nvidia.nemotron-nano-9b-v2",
    catalogName: "NVIDIA Nemotron Nano 9B v2",
    priceListName: "NVIDIA Nemotron Nano 2",
    provider: "Nvidia",
    usagetypeStem: "Nemotron-Nano-9B-V2",
    inputPer1k: 0.00006,
    outputPer1k: 0.00023,
  },
  {
    modelId: "qwen.qwen3-32b-v1:0",
    catalogName: "Qwen3 32B (dense)",
    priceListName: "Qwen3 32B",
    provider: "Qwen",
    usagetypeStem: "Qwen3-32B",
    inputPer1k: 0.00015,
    outputPer1k: 0.0006,
  },
  {
    modelId: "qwen.qwen3-coder-30b-a3b-v1:0",
    catalogName: "Qwen3-Coder-30B-A3B-Instruct",
    priceListName: "Qwen3 Coder 30B A3B",
    provider: "Qwen",
    usagetypeStem: "Qwen3Coder-30B-A3B",
    inputPer1k: 0.00015,
    outputPer1k: 0.0006,
  },
  {
    modelId: "qwen.qwen3-coder-480b-a35b-v1:0",
    catalogName: "Qwen3 Coder 480B A35B Instruct",
    priceListName: "Qwen3 Coder 480B A35B",
    provider: "Qwen",
    usagetypeStem: "Qwen3Coder-480B-A35B",
    inputPer1k: 0.00045,
    outputPer1k: 0.0018,
  },
];

export const LEFT_OUT: LeftOut[] = [
  {
    modelId: "amazon.nova-2-lite-v1:0",
    reason:
      "The items name it Nova2.0Lite and carry no provider attribute. The id has version 2, the items 2.0; treating them as equal is a guess about a name, not a match of an attribute.",
  },
  {
    modelId: "amazon.nova-2-sonic-v1:0",
    reason:
      "No Price List item names it, and the two Sonic models in the API have no on-demand token items.",
  },
  {
    modelId: "meta.llama3-1-70b-instruct-v1:0:128k",
    reason:
      "The id names the 128k context variant. No usagetype in the Price List holds 128k, and Bedrock lists the id as provisioned only, so the on-demand pair of the base model is not shown to apply.",
  },
  {
    modelId: "meta.llama3-1-8b-instruct-v1:0:128k",
    reason:
      "The id names the 128k context variant. No usagetype in the Price List holds 128k, and Bedrock lists the id as provisioned only, so the on-demand pair of the base model is not shown to apply.",
  },
  {
    modelId: "meta.llama3-3-70b-instruct-v1:0:128k",
    reason:
      "The id names the 128k context variant. No usagetype in the Price List holds 128k, and Bedrock lists the id with no inference type, so the on-demand pair of the base model is not shown to apply.",
  },
  {
    modelId: "mistral.mistral-large-2402-v1:0",
    reason:
      "The undated item is MistralLarge and the dated one is MistralLarge2407. No usagetype holds 2402, so nothing says the undated item is the 2402 model.",
  },
  {
    modelId: "mistral.voxtral-small-24b-2507",
    reason:
      "The on-demand items of Voxtral Small 1.0 have the usagetype Voxtral-Mini-24B-2507, which says mini and contradicts the id. Only items without the on-demand feature carry the exact id.",
  },
  {
    modelId: "nvidia.nemotron-nano-12b-v2",
    reason:
      "The on-demand usagetype is Nemotron-Nano-12B-V2-VL-BF16. It has the qualifiers VL and BF16 that the id lacks. Only items without the on-demand feature carry the exact id.",
  },
  {
    modelId: "openai.gpt-6-luna",
    reason:
      "Every GPT-6 on-demand item has the usagetype USW2-MP:USW2_input_tokens_standard-Units, which names no model. Two Price List models (GPT-6 Luna and Daybreak Blue: GPT-6 Luna) would match by name alone.",
  },
  {
    modelId: "openai.gpt-6-sol",
    reason:
      "Every GPT-6 on-demand item has the usagetype USW2-MP:USW2_input_tokens_standard-Units, which names no model. Two Price List models (GPT-6 Sol and Daybreak Blue: GPT-6 Sol) would match by name alone.",
  },
  {
    modelId: "zai.glm-5.3",
    reason:
      "The GLM items name zai.glm5 and zai.glm-4.7. No usagetype holds 5.3; the names differ by the version only.",
  },
];

const TUNING_WORDS = new Set(["instruct", "it"]);

function compact(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * The distinctive part of a model id: family, version and size without the
 * provider prefix, the `-vN:N` version ending and a trailing tuning word.
 */
export function distinctivePart(modelId: string): string {
  const rest = modelId
    .slice(modelId.indexOf(".") + 1)
    .replace(/-v\d+:\d+$/, "");
  const words = rest.split("-").filter((w) => w.length > 0);
  while (words.length > 0 && TUNING_WORDS.has(words[words.length - 1])) {
    words.pop();
  }
  return words.join("-");
}

/**
 * True when an item's attributes name the catalog model: the provider
 * attribute is the id's provider and the usagetype stem is the id's distinctive
 * part (or the whole id), ignoring case and separators only.
 */
export function attributesNameModel(
  modelId: string,
  provider: string,
  usagetypeStem: string,
): boolean {
  if (compact(provider) !== compact(modelId.slice(0, modelId.indexOf(".")))) {
    return false;
  }
  const stem = compact(usagetypeStem);
  const rest = modelId
    .slice(modelId.indexOf(".") + 1)
    .replace(/-v\d+:\d+$/, "");
  return stem === compact(distinctivePart(modelId)) || stem === compact(rest);
}
