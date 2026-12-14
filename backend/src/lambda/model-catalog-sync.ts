/**
 * Model Catalog Sync — EventBridge-scheduled discovery Lambda.
 *
 * Keeps the model-catalog table current with what Bedrock actually exposes in
 * this account/region. Runs daily: it discovers new invokable foundation
 * models, refreshes API-derived metadata on known ones (preserving the
 * operator-owned `status`), and marks entries Bedrock no longer returns as
 * `deprecated`. It also reads model prices from the AWS Price List API (a price
 * step with its own failure rules, CIT-816).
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
import { PricingClient } from "@aws-sdk/client-pricing";
import { publishEvent, createProjectEvent, EventTypes } from "../utils/events";
import {
  PRICE_LIST_REGION,
  type FetchPriceListOptions,
  type PriceListClient,
  type PriceLookup,
} from "./utils/aws-price-list";
import {
  loadPriceAliases,
  type PriceAliasMap,
} from "./utils/model-price-aliases";
import { runPriceStep, type PriceStepResult } from "./utils/model-price-step";
import { publishModelPricesRefreshed } from "./utils/price-refresh-metrics";
import {
  AWS_PRICE_LIST_PRICING_SOURCE,
  AWS_PRICE_LIST_STALE_PRICING_SOURCE,
} from "./utils/pricing-source";

const bedrock = new BedrockClient({});
// The Price List endpoint is not in the catalog's region: it answers only from
// a few regions, so its region is pinned in code (utils/aws-price-list.ts).
const sdkPricingClient = new PricingClient({
  region: PRICE_LIST_REGION,
  maxAttempts: 2,
});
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
 * The AWS Price List API replaces them for the models it prices uniquely
 * (utils/aws-price-list.ts, CIT-816).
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

type PricingOverlay = Partial<
  ProviderPricing & { pricingSource: string; pricingUpdatedAt: string }
>;

/** The catalog row fields of a price the API returned, or undefined. */
function apiPriceFrom(
  lookup: PriceLookup | undefined,
  now: string,
): PricingOverlay | undefined {
  if (!lookup || lookup.status !== "matched") return undefined;
  return {
    inputPer1kTokens: lookup.inputPer1kTokens,
    outputPer1kTokens: lookup.outputPer1kTokens,
    currency: lookup.currency,
    pricingSource: AWS_PRICE_LIST_PRICING_SOURCE,
    pricingUpdatedAt: now,
  };
}

/**
 * Pricing fields to merge onto a catalog row. Order of precedence:
 * operator > AWS Price List > placeholder. A price is never guessed: it comes
 * from the API's answer, or the row keeps what it has.
 *
 * - A row with no pricing gets the API's price for the model, else the flagged
 *   provider placeholder.
 * - A `placeholder` row gets the API's price when the API prices the model
 *   uniquely; otherwise it is left as it is.
 * - An `aws_price_list` or `aws_price_list_stale` row gets the API's current
 *   price when the model matches. When the API answered but the model has no
 *   match, several matches or a refused item, the row keeps its last price and
 *   is marked `aws_price_list_stale`. When the price step failed, it is left
 *   untouched.
 * - A row with a legacy source (`synced_default`, `seed`) and exactly the
 *   figures the old writer stored is corrected (see legacyPricingCorrection),
 *   and goes straight to the API's price when the API prices the model.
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
  step: PriceStepResult,
): PricingOverlay {
  const fromApi = apiPriceFrom(
    step.status === "ok" ? step.lookups.get(modelKey) : undefined,
    now,
  );
  if (!existing || !hasPricing(existing)) {
    return (
      fromApi ?? {
        ...toPer1k(placeholderPerMillionFor(provider)),
        pricingSource: PLACEHOLDER_PRICING_SOURCE,
        pricingUpdatedAt: now,
      }
    );
  }
  const source = existing.pricingSource;
  if (source === PLACEHOLDER_PRICING_SOURCE) return fromApi ?? {};
  if (
    source === AWS_PRICE_LIST_PRICING_SOURCE ||
    source === AWS_PRICE_LIST_STALE_PRICING_SOURCE
  ) {
    if (fromApi) return fromApi;
    if (step.status === "ok" && source === AWS_PRICE_LIST_PRICING_SOURCE) {
      return { pricingSource: AWS_PRICE_LIST_STALE_PRICING_SOURCE };
    }
    return {};
  }
  const correction = legacyPricingCorrection(provider, existing, now);
  if (Object.keys(correction).length > 0 && fromApi) return fromApi;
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

/** Test seams of the sync. The handler passes none, so the defaults apply. */
export interface SyncDeps {
  /** Replaces the SDK pricing client. */
  pricingClient?: PriceListClient;
  /** Replaces the repo's alias map. */
  priceAliases?: PriceAliasMap;
  /** Region whose prices are read; defaults to the Lambda's own region. */
  priceRegion?: string;
  /** Time cap, call timeout, call cap and clock of the price read. */
  priceListOptions?: Partial<Omit<FetchPriceListOptions, "region">>;
  /** Replaces the CloudWatch publisher of the refresh metric. */
  publishPriceMetric?: (pricedRows: number) => Promise<void>;
}

/** What the price step did in one run. */
export type PricingSummary =
  | {
      status: "ok";
      /** Rows written with a price read from the API in this run. */
      priced: number;
      /** Rows that had an API price and could not be confirmed (stale). */
      stale: number;
    }
  | { status: "failed"; reason: string };

/**
 * Reconcile the model-catalog table against the live Bedrock inventory.
 * Exported so it can be unit-tested without the scheduled-handler wrapper.
 *
 * The price step runs after the Bedrock list calls and before any catalog
 * write. It cannot fail the sync: on any failure no price is touched, no
 * refresh metric is published, and the Bedrock work finishes.
 */
export async function syncModelCatalog(deps: SyncDeps = {}): Promise<{
  discovered: number;
  updated: number;
  deprecated: number;
  total: number;
  syncedAt: string;
  pricing: PricingSummary;
}> {
  const now = new Date().toISOString();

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

  // 3b. Prices from the AWS Price List API (bounded, never throws).
  const priceRegion = deps.priceRegion ?? process.env.AWS_REGION;
  const priceStep: PriceStepResult = priceRegion
    ? await runPriceStep({
        client: deps.pricingClient ?? sdkPricingClient,
        region: priceRegion,
        aliases: deps.priceAliases ?? loadPriceAliases(),
        models: modelSummaries.flatMap((m) =>
          m.modelId
            ? [{ modelKey: modelKeyFromId(m.modelId), modelName: m.modelName }]
            : [],
        ),
        fetchOptions: deps.priceListOptions,
      })
    : { status: "failed", reason: "no_region" };
  let pricedRows = 0;
  let staleRows = 0;
  const countPriced = (overlay: PricingOverlay) => {
    if (overlay.pricingSource === AWS_PRICE_LIST_PRICING_SOURCE) pricedRows++;
    if (overlay.pricingSource === AWS_PRICE_LIST_STALE_PRICING_SOURCE) {
      staleRows++;
    }
  };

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
        priceStep,
      );
      countPriced(pricingOverlay);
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
        priceStep,
      );
      countPriced(pricingOverlay);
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

  // 7. The staleness signal: one refresh datapoint per run that read the API
  // and wrote the catalog. A failed price step publishes nothing, and the
  // citadel-model-prices-stale alarm treats the absence as the failure.
  if (priceStep.status === "ok") {
    try {
      await (deps.publishPriceMetric ?? publishModelPricesRefreshed)(
        pricedRows,
      );
    } catch (err) {
      console.error("[model-catalog-sync] price metric not published:", err);
    }
  }
  const pricing: PricingSummary =
    priceStep.status === "ok"
      ? { status: "ok", priced: pricedRows, stale: staleRows }
      : { status: "failed", reason: priceStep.reason };

  // 8. Emit a summary event and return it with the price outcome.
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
  return { ...summary, pricing };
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
