/**
 * Model Catalog Sync — EventBridge-scheduled discovery Lambda.
 *
 * Keeps the model-catalog table current with what Bedrock actually exposes in
 * this account/region. Runs daily: it discovers new invokable foundation
 * models, refreshes API-derived metadata on known ones (preserving the
 * operator-owned `status`), and marks entries Bedrock no longer returns as
 * `deprecated`.
 *
 * This handler is entirely DATA-DRIVEN from the Bedrock API — it contains no
 * model-id or model-family literals. Capabilities the API does not expose
 * (tool use, system-prompt, Converse support) are layered on via a small
 * overlay keyed by PROVIDER NAME only, with a conservative default fallback.
 */

import {
  BedrockClient,
  ListFoundationModelsCommand,
  ListInferenceProfilesCommand,
} from "@aws-sdk/client-bedrock";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { publishEvent, createProjectEvent, EventTypes } from "../utils/events";
import {
  loadModelPriceTable,
  tablePriceFor,
  TABLE_PRICING_SOURCE,
  type ModelPriceTable,
} from "./utils/model-price-table";

const bedrock = new BedrockClient({});
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const CATALOG_TABLE = process.env.MODEL_CATALOG_TABLE!;

interface ProviderCaps {
  supportsTools: boolean;
  supportsSystemPrompt: boolean;
  supportsConverse: boolean;
}

/**
 * Capability overlay keyed by lowercase provider name. The Bedrock
 * ListFoundationModels API does not report tool/system-prompt/Converse
 * support, so we layer known provider-family behaviour on top of the
 * API-derived fields. Keyed by PROVIDER only — never by model id/family.
 */
const PROVIDER_CAPABILITIES: Record<string, ProviderCaps> = {
  anthropic: {
    supportsTools: true,
    supportsSystemPrompt: true,
    supportsConverse: true,
  },
  mistral: {
    supportsTools: true,
    supportsSystemPrompt: true,
    supportsConverse: true,
  },
  meta: {
    supportsTools: true,
    supportsSystemPrompt: true,
    supportsConverse: true,
  },
  amazon: {
    supportsTools: true,
    supportsSystemPrompt: true,
    supportsConverse: true,
  },
  cohere: {
    supportsTools: true,
    supportsSystemPrompt: true,
    supportsConverse: true,
  },
  ai21: {
    supportsTools: true,
    supportsSystemPrompt: true,
    supportsConverse: true,
  },
  openai: {
    supportsTools: true,
    supportsSystemPrompt: true,
    supportsConverse: true,
  },
  deepseek: {
    supportsTools: false,
    supportsSystemPrompt: true,
    supportsConverse: true,
  },
  stability: {
    supportsTools: false,
    supportsSystemPrompt: false,
    supportsConverse: false,
  },
};

/** Conservative fallback for providers not in the overlay. */
const DEFAULT_CAPS: ProviderCaps = {
  supportsTools: false,
  supportsSystemPrompt: true,
  supportsConverse: true,
};

interface ProviderPricing {
  inputPer1kTokens: number;
  outputPer1kTokens: number;
  currency: string;
}

/** pricingSource of a price that has no dated source behind it. */
export const PLACEHOLDER_PRICING_SOURCE = "placeholder";

/**
 * Sources an earlier sync (`synced_default`) or the deployment seed (`seed`)
 * wrote while the placeholder figures below were stored as per-1k prices
 * although they are per-million numbers (CIT-709). A row with one of these
 * sources and exactly those figures is corrected by the sync, once.
 */
const LEGACY_PLACEHOLDER_SOURCES = new Set(["synced_default", "seed"]);

/** Per-million figures; the catalog stores per 1k tokens. */
interface PerMillionPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  currency: string;
}

/** Converts a per-million price to the catalog's per-1k unit. */
function perMillionToPer1k(perMillion: number): number {
  return Number((perMillion / 1000).toPrecision(12));
}

function toPer1k(p: PerMillionPricing): ProviderPricing {
  return {
    inputPer1kTokens: perMillionToPer1k(p.inputPerMillion),
    outputPer1kTokens: perMillionToPer1k(p.outputPerMillion),
    currency: p.currency,
  };
}

/**
 * Placeholder prices per million tokens, keyed by lowercase provider name —
 * mirrors PROVIDER_CAPABILITIES. The Bedrock ListFoundationModels API does
 * NOT expose pricing. None of these figures has a dated source, so every row
 * priced from this table is written with pricingSource "placeholder" and the
 * cost API reports it. They are never an operator price: they are applied
 * ONLY when a catalog row has no pricing yet (see the preserve-like-status
 * merge below), and an operator-set price is never overwritten by a sync.
 * A dated price table the owner supplies (utils/model-price-table.ts, CIT-779)
 * replaces them for the models it lists.
 */
const PLACEHOLDER_PRICING_PER_MILLION: Record<string, PerMillionPricing> = {
  anthropic: { inputPerMillion: 3, outputPerMillion: 15, currency: "USD" },
  mistral: { inputPerMillion: 2, outputPerMillion: 6, currency: "USD" },
  meta: { inputPerMillion: 1, outputPerMillion: 3, currency: "USD" },
  amazon: { inputPerMillion: 0.8, outputPerMillion: 1.6, currency: "USD" },
  cohere: { inputPerMillion: 1.5, outputPerMillion: 2, currency: "USD" },
  ai21: { inputPerMillion: 2, outputPerMillion: 2, currency: "USD" },
  openai: { inputPerMillion: 5, outputPerMillion: 15, currency: "USD" },
  deepseek: { inputPerMillion: 0.5, outputPerMillion: 1.5, currency: "USD" },
  stability: { inputPerMillion: 0, outputPerMillion: 0, currency: "USD" },
};

/** Conservative fallback pricing for providers not in the overlay — never left unpriced. */
const DEFAULT_PLACEHOLDER_PER_MILLION: PerMillionPricing = {
  inputPerMillion: 1,
  outputPerMillion: 3,
  currency: "USD",
};

function placeholderPerMillionFor(provider: string): PerMillionPricing {
  return (
    PLACEHOLDER_PRICING_PER_MILLION[provider] || DEFAULT_PLACEHOLDER_PER_MILLION
  );
}

/** True when a catalog row already carries a complete, usable pricing set. */
function hasPricing(entry: Record<string, unknown>): boolean {
  return (
    typeof entry.inputPer1kTokens === "number" &&
    typeof entry.outputPer1kTokens === "number" &&
    typeof entry.currency === "string" &&
    (entry.currency as string).length > 0
  );
}

/**
 * Pricing fields to merge onto a catalog row. Order of precedence:
 * operator > table > placeholder.
 *
 * - A row with no pricing gets the table's price for the model, else the
 *   flagged provider placeholder.
 * - A row whose source is `table` or `placeholder` gets the table's price
 *   when the table lists the model (a newer table replaces an older one); when
 *   it does not, the row keeps what it has.
 * - A row with a legacy source (`synced_default`, `seed`) and exactly the
 *   figures the old writer stored is corrected (see legacyPricingCorrection),
 *   and goes straight to the table's price when the table lists the model.
 * - Every other priced row (an `operator` price, a priced row with no source,
 *   an unknown source) is left alone.
 *
 * The caller spreads the result after the existing fields, so an empty object
 * preserves the row exactly like `status`.
 */
function pricingOverlayFor(
  modelKey: string,
  provider: string,
  existing: Record<string, unknown> | undefined,
  now: string,
  table: ModelPriceTable,
): Partial<
  ProviderPricing & { pricingSource: string; pricingUpdatedAt: string }
> {
  const fromTable = tablePriceFor(table, modelKey, provider);
  if (!existing || !hasPricing(existing)) {
    return (
      fromTable ?? {
        ...toPer1k(placeholderPerMillionFor(provider)),
        pricingSource: PLACEHOLDER_PRICING_SOURCE,
        pricingUpdatedAt: now,
      }
    );
  }
  const source = existing.pricingSource;
  if (
    source === TABLE_PRICING_SOURCE ||
    source === PLACEHOLDER_PRICING_SOURCE
  ) {
    return fromTable ?? {};
  }
  const correction = legacyPricingCorrection(provider, existing, now);
  if (Object.keys(correction).length > 0 && fromTable) return fromTable;
  return correction;
}

/**
 * One-time correction (CIT-709) of a row an older sync or the seed wrote
 * with per-million figures in the per-1k fields. It applies only when the
 * row's pricingSource is a legacy placeholder source AND its prices equal the
 * figures that writer stored for the provider, so an edited price is never
 * overwritten. After the rewrite the source is "placeholder", which no longer
 * matches, so the correction does not repeat.
 */
function legacyPricingCorrection(
  provider: string,
  existing: Record<string, unknown>,
  now: string,
): Partial<
  ProviderPricing & { pricingSource: string; pricingUpdatedAt: string }
> {
  const source = existing.pricingSource;
  if (typeof source !== "string" || !LEGACY_PLACEHOLDER_SOURCES.has(source)) {
    return {};
  }
  const legacy = placeholderPerMillionFor(provider);
  if (
    existing.inputPer1kTokens !== legacy.inputPerMillion ||
    existing.outputPer1kTokens !== legacy.outputPerMillion ||
    existing.currency !== legacy.currency
  ) {
    console.warn(
      `[model-catalog-sync] ${String(existing.modelKey)}: legacy pricing source "${source}" with a value the old sync did not write; left unchanged, reported as placeholder`,
    );
    return {};
  }
  return {
    ...toPer1k(legacy),
    pricingSource: PLACEHOLDER_PRICING_SOURCE,
    pricingUpdatedAt: now,
  };
}

/** Derive a stable, slug-like partition key from a raw Bedrock model id. */
export function modelKeyFromId(id: string): string {
  return id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Collapse Bedrock output modalities into a single coarse modality bucket. */
function modalityFrom(outputModalities?: string[]): string {
  const mods = outputModalities || [];
  if (mods.includes("TEXT")) return "text";
  if (mods.includes("EMBEDDING")) return "embedding";
  if (mods.includes("IMAGE")) return "image";
  return "other";
}

/**
 * Reconcile the model-catalog table against the live Bedrock inventory.
 * Exported so it can be unit-tested without the scheduled-handler wrapper.
 */
export async function syncModelCatalog(): Promise<{
  discovered: number;
  updated: number;
  deprecated: number;
  total: number;
  syncedAt: string;
}> {
  const now = new Date().toISOString();
  const priceTable = loadModelPriceTable();

  // 1. Foundation models — a single, non-paginated list call.
  const fmResp = await bedrock.send(new ListFoundationModelsCommand({}));
  const modelSummaries = fmResp.modelSummaries || [];

  // 2. Inference profiles — paginated by nextToken.
  // Structural view of the Bedrock summary shapes — only the fields this
  // mapper reads, so we stay decoupled from SDK internals.
  const inferenceProfileSummaries: Array<{
    inferenceProfileId?: string;
    models?: Array<{ modelArn?: string }>;
  }> = [];
  let nextToken: string | undefined;
  do {
    const ipResp = await bedrock.send(
      new ListInferenceProfilesCommand({ nextToken }),
    );
    for (const profile of ipResp.inferenceProfileSummaries || []) {
      inferenceProfileSummaries.push(profile);
    }
    nextToken = ipResp.nextToken;
  } while (nextToken);

  // 3. Map baseModelId -> { regionPrefix -> inferenceProfileId }.
  const regionProfileMap: Record<string, Record<string, string>> = {};
  for (const profile of inferenceProfileSummaries) {
    const profileId: string = profile.inferenceProfileId || "";
    if (!profileId) continue;
    const prefix = profileId.split(".")[0];
    for (const model of profile.models || []) {
      const modelArn: string = model.modelArn || "";
      const baseModelId = modelArn.split("foundation-model/")[1];
      if (!baseModelId) continue;
      if (!regionProfileMap[baseModelId]) regionProfileMap[baseModelId] = {};
      regionProfileMap[baseModelId][prefix] = profileId;
    }
  }

  // 4. Existing catalog rows, keyed by modelKey (scan is paginated).
  // DynamoDB rows are schemaless here; model them as unknown-valued records
  // plus the two operator-owned fields the overlay merge preserves.
  const existingByKey: Record<
    string,
    { status?: string; discoveredAt?: string; [key: string]: unknown }
  > = {};
  let scanStartKey: Record<string, unknown> | undefined;
  do {
    const scanResp = await docClient.send(
      new ScanCommand({
        TableName: CATALOG_TABLE,
        ExclusiveStartKey: scanStartKey,
      }),
    );
    for (const item of scanResp.Items || []) {
      if (item.modelKey) existingByKey[item.modelKey] = item;
    }
    scanStartKey = scanResp.LastEvaluatedKey;
  } while (scanStartKey);

  // 5. Upsert each live foundation model.
  const seenKeys = new Set<string>();
  let discovered = 0;
  let updated = 0;
  let deprecated = 0;

  for (const summary of modelSummaries) {
    const modelId = summary.modelId || "";
    if (!modelId) continue;

    const key = modelKeyFromId(modelId);
    seenKeys.add(key);

    const provider = (summary.providerName || "").toLowerCase();
    const caps = PROVIDER_CAPABILITIES[provider] || DEFAULT_CAPS;
    const modality = modalityFrom(summary.outputModalities);
    const regionProfiles = regionProfileMap[modelId] || {};

    const apiDerived = {
      modelKey: key,
      provider,
      baseModelId: modelId,
      modality,
      invocationMode: modality === "text" ? "converse" : "invoke_model",
      supportsTools: caps.supportsTools,
      supportsSystemPrompt: caps.supportsSystemPrompt,
      supportsStreaming: !!summary.responseStreamingSupported,
      regionProfiles,
    };

    const existing = existingByKey[key];
    if (!existing) {
      const pricingOverlay = pricingOverlayFor(
        key,
        provider,
        undefined,
        now,
        priceTable,
      );
      await docClient.send(
        new PutCommand({
          TableName: CATALOG_TABLE,
          Item: {
            ...apiDerived,
            ...pricingOverlay,
            status: "discovered",
            discoveredAt: now,
          },
        }),
      );
      discovered++;
    } else {
      // Refresh API-derived metadata but PRESERVE the operator-owned status
      // and any pricing already present (operator-set or from a prior sync).
      const pricingOverlay = pricingOverlayFor(
        key,
        provider,
        existing,
        now,
        priceTable,
      );
      await docClient.send(
        new PutCommand({
          TableName: CATALOG_TABLE,
          Item: {
            ...existing,
            ...apiDerived,
            ...pricingOverlay,
            status: existing.status,
            discoveredAt: existing.discoveredAt || now,
          },
        }),
      );
      updated++;
    }
  }

  // 6. Deprecate catalog entries Bedrock no longer returns. Their legacy
  // placeholder prices are corrected too (cost of past calls still reads them).
  for (const [key, entry] of Object.entries(existingByKey)) {
    if (seenKeys.has(key)) continue;
    const entryProvider =
      typeof entry.provider === "string" ? entry.provider.toLowerCase() : "";
    const correction = legacyPricingCorrection(entryProvider, entry, now);
    const becomesDeprecated = entry.status !== "deprecated";
    if (!becomesDeprecated && Object.keys(correction).length === 0) continue;
    await docClient.send(
      new PutCommand({
        TableName: CATALOG_TABLE,
        Item: { ...entry, ...correction, status: "deprecated" },
      }),
    );
    if (becomesDeprecated) deprecated++;
  }

  // 7. Emit a summary event and return it.
  const summary = {
    discovered,
    updated,
    deprecated,
    total: modelSummaries.length,
    syncedAt: now,
  };
  await publishEvent(
    createProjectEvent(EventTypes.MODEL_CATALOG_SYNCED, "catalog", summary),
  );
  return summary;
}

/**
 * EventBridge-scheduled entry point. Takes no event args; lets the Lambda
 * retry policy handle transient failures by re-throwing.
 */
export const handler = async (): Promise<{
  statusCode: number;
  body: string;
}> => {
  try {
    const summary = await syncModelCatalog();
    console.log("[model-catalog-sync] summary:", JSON.stringify(summary));
    return { statusCode: 200, body: JSON.stringify(summary) };
  } catch (err) {
    console.error("model-catalog-sync failed", err);
    throw err;
  }
};
