/**
 * AWS Price List API reader for the model catalog sync (CIT-816).
 *
 * The Price List Query API (`pricing:GetProducts`) holds Bedrock model prices
 * under three service codes. A price item carries the model's display name
 * (attribute `model`), the region, a token kind (`inferenceType`), and a unit
 * and a USD price per unit. It carries no Bedrock model id, so the sync joins
 * on the model name (see model-price-aliases.ts).
 *
 * Rules this module enforces, so the sync never invents a price:
 *   - Only plain on-demand input and output token prices are candidates. Flex,
 *     priority, batch, cache, long-context, provisioned and customisation items
 *     are not.
 *   - A model is priced only when each token kind has exactly ONE candidate for
 *     the wanted variant. None, several, or a refused item gives no price.
 *   - Numbers are parsed strictly: plain decimal digits only (no sign, no
 *     exponent, no NaN or Infinity, no spaces), USD only, one price dimension
 *     per item, unit "1K tokens" or "1M tokens". Anything else is a refused
 *     candidate, which blocks the model instead of being skipped.
 *   - Paging is bounded (MAX_PRICE_LIST_CALLS), every call has a timeout, and
 *     the whole read has a time budget. An error, an empty answer, the call cap
 *     or the budget fails the read as a whole: the caller keeps every price.
 *
 * The client is injected: tests pass a fake, the sync passes a PricingClient.
 */

import { GetProductsCommand } from "@aws-sdk/client-pricing";
import type { PriceVariant } from "./model-price-aliases";

/**
 * Region of the Price List endpoint. It is not the region of the prices: the
 * API answers only from a few regions (us-east-1, ap-south-1, eu-central-1) and
 * is queried here with a `regionCode` filter for the catalog's own region. The
 * region is pinned in code so a stray environment value cannot move the call.
 */
export const PRICE_LIST_REGION = "us-east-1";

/** Service codes that hold Bedrock model prices. */
export const PRICE_LIST_SERVICE_CODES = [
  "AmazonBedrock",
  "AmazonBedrockFoundationModels",
  "AmazonBedrockService",
] as const;

/** Most `GetProducts` calls one read makes, over all service codes. */
export const MAX_PRICE_LIST_CALLS = 30;

/** `MaxResults` of each call (the API allows up to 100). */
export const PRICE_LIST_PAGE_SIZE = 100;

/** Longest one call may take. */
export const PRICE_LIST_CALL_TIMEOUT_MS = 15_000;

/** Longest the whole price read may take; past it the sync skips pricing. */
export const PRICE_STEP_BUDGET_MS = 90_000;

export type PriceListFailureReason =
  | "timeout"
  | "call_cap"
  | "empty"
  | "client_error"
  /** The API returned items and the reader skipped every one of them. */
  | "unreadable_items";

export class PriceListError extends Error {
  readonly reason: PriceListFailureReason;
  cause?: unknown;
  constructor(
    reason: PriceListFailureReason,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = "PriceListError";
    this.reason = reason;
    this.cause = cause;
  }
}

/** The part of the SDK's PricingClient this module uses. */
export interface PriceListClient {
  send(
    command: GetProductsCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<
    { PriceList?: readonly unknown[]; NextToken?: string } | undefined
  >;
}

export interface FetchPriceListOptions {
  /** Region whose prices are read, for example us-west-2. */
  region: string;
  callTimeoutMs?: number;
  budgetMs?: number;
  maxCalls?: number;
  /** Clock in milliseconds; tests inject one. */
  now?: () => number;
}

export interface FetchedPriceList {
  items: unknown[];
  calls: number;
}

async function sendWithTimeout(
  client: PriceListClient,
  command: GetProductsCommand,
  timeoutMs: number,
): Promise<{ PriceList?: readonly unknown[]; NextToken?: string } | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new PriceListError(
          "timeout",
          `Price List call timed out after ${timeoutMs} ms`,
        ),
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      client.send(command, { abortSignal: controller.signal }),
      timedOut,
    ]);
  } catch (err) {
    if (err instanceof PriceListError) throw err;
    if (controller.signal.aborted) {
      throw new PriceListError("timeout", "Price List call was aborted", err);
    }
    throw new PriceListError(
      "client_error",
      `Price List call failed: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Reads every price item of the region from the three service codes.
 * Throws PriceListError on any failure; never returns a partial answer.
 */
export async function fetchPriceList(
  client: PriceListClient,
  options: FetchPriceListOptions,
): Promise<FetchedPriceList> {
  const now = options.now ?? Date.now;
  const callTimeoutMs = options.callTimeoutMs ?? PRICE_LIST_CALL_TIMEOUT_MS;
  const maxCalls = options.maxCalls ?? MAX_PRICE_LIST_CALLS;
  const deadline = now() + (options.budgetMs ?? PRICE_STEP_BUDGET_MS);

  const items: unknown[] = [];
  let calls = 0;
  for (const serviceCode of PRICE_LIST_SERVICE_CODES) {
    let nextToken: string | undefined;
    do {
      if (calls >= maxCalls) {
        throw new PriceListError(
          "call_cap",
          `Price List paging exceeded ${maxCalls} calls`,
        );
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        throw new PriceListError(
          "timeout",
          "Price List time budget spent before the read finished",
        );
      }
      calls += 1;
      const answer = await sendWithTimeout(
        client,
        new GetProductsCommand({
          ServiceCode: serviceCode,
          Filters: [
            { Type: "TERM_MATCH", Field: "regionCode", Value: options.region },
          ],
          FormatVersion: "aws_v1",
          MaxResults: PRICE_LIST_PAGE_SIZE,
          NextToken: nextToken,
        }),
        Math.min(callTimeoutMs, remaining),
      );
      for (const item of answer?.PriceList ?? []) items.push(item);
      nextToken = answer?.NextToken || undefined;
    } while (nextToken);
  }
  if (items.length === 0) {
    throw new PriceListError("empty", "Price List answered with no items");
  }
  return { items, calls };
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

type TokenKind = "input" | "output";

type Candidate =
  { valid: true; per1k: number } | { valid: false; reason: string };

export interface PriceCatalog {
  /** key: `<lower-case model name>|<kind>|<variant>` */
  readonly candidates: ReadonlyMap<string, readonly Candidate[]>;
  /** Items that were not parseable at all (not JSON, no product attributes). */
  readonly skippedItems: number;
  /**
   * The part of `skippedItems` whose type was neither a string nor the SDK's
   * lazy JSON string object (a number, null, a plain object, ...).
   */
  readonly wrongTypeItems: number;
}

export type PriceLookup =
  | {
      status: "matched";
      inputPer1kTokens: number;
      outputPer1kTokens: number;
      currency: "USD";
    }
  | { status: "none" | "ambiguous" | "invalid" };

const PLAIN_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const LONG_CONTEXT_RE = /long[_\s-]?(?:ctx|context)/i;
const MODIFIER_RE =
  /(?:^|[^a-z])(?:flex|priority|batch|ultrafast|cache|reserved)(?:[^a-z]|$)/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function nameKey(name: string): string {
  return name.trim().toLowerCase();
}

function candidateKey(
  name: string,
  kind: TokenKind,
  variant: PriceVariant,
): string {
  return `${nameKey(name)}|${kind}|${variant}`;
}

/** Per-1k-token price of one item, or the reason it is refused. */
function parsePrice(item: Record<string, unknown>): Candidate {
  const terms = item.terms;
  const onDemand = isRecord(terms) ? terms.OnDemand : undefined;
  if (!isRecord(onDemand)) return { valid: false, reason: "no on-demand term" };
  const offers = Object.values(onDemand);
  if (offers.length !== 1 || !isRecord(offers[0])) {
    return { valid: false, reason: "not exactly one offer term" };
  }
  const dimensions = isRecord(offers[0].priceDimensions)
    ? Object.values(offers[0].priceDimensions)
    : [];
  if (dimensions.length !== 1 || !isRecord(dimensions[0])) {
    return { valid: false, reason: "not exactly one price dimension" };
  }
  const dimension = dimensions[0];
  const unit = text(dimension.unit).trim().toLowerCase();
  if (unit !== "1k tokens" && unit !== "1m tokens") {
    return { valid: false, reason: "unit is not 1K or 1M tokens" };
  }
  const perUnit = dimension.pricePerUnit;
  if (!isRecord(perUnit)) return { valid: false, reason: "no price" };
  const currencies = Object.keys(perUnit);
  if (currencies.length !== 1 || currencies[0] !== "USD") {
    return { valid: false, reason: "currency is not USD alone" };
  }
  const raw = perUnit.USD;
  if (typeof raw !== "string" || !PLAIN_DECIMAL_RE.test(raw)) {
    return {
      valid: false,
      reason: "price is not a plain non-negative decimal",
    };
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    return {
      valid: false,
      reason: "price is not a finite non-negative number",
    };
  }
  const per1k = unit === "1m tokens" ? value / 1000 : value;
  return { valid: true, per1k: Number(per1k.toPrecision(12)) };
}

/**
 * The JSON text of one Price List item. The SDK hands each item over as its own
 * lazy JSON string object (a `String` object whose `typeof` is "object"), a
 * plain string is accepted too, and any other type has no text (CIT-835).
 */
function priceItemText(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  // The wrapped primitive, which a subclass cannot override.
  if (raw instanceof String) return String.prototype.valueOf.call(raw);
  return undefined;
}

/**
 * Sorts the items of one region into candidates per model name, token kind and
 * variant. Items that are not plain on-demand token prices are left out.
 */
export function buildPriceCatalog(
  items: readonly unknown[],
  region: string,
): PriceCatalog {
  const candidates = new Map<string, Candidate[]>();
  let skippedItems = 0;
  let wrongTypeItems = 0;

  for (const raw of items) {
    const json = priceItemText(raw);
    if (json === undefined) wrongTypeItems += 1;
    let item: unknown;
    try {
      item = json === undefined ? undefined : JSON.parse(json);
    } catch {
      item = undefined;
    }
    const product = isRecord(item) ? item.product : undefined;
    const attributes = isRecord(product) ? product.attributes : undefined;
    if (!isRecord(item) || !isRecord(attributes)) {
      skippedItems += 1;
      continue;
    }

    if (text(attributes.regionCode) !== region) continue;
    const model = text(attributes.model);
    if (nameKey(model) === "") continue;

    const feature = text(attributes.feature).trim().toLowerCase();
    const inferenceType = text(attributes.inferenceType).trim().toLowerCase();
    const kind: TokenKind | undefined =
      inferenceType === "input tokens"
        ? "input"
        : inferenceType === "output tokens"
          ? "output"
          : undefined;
    if (feature !== "on-demand inference" || !kind) continue;

    const tier = text(attributes.service_tier).trim().toLowerCase();
    if (tier !== "" && tier !== "standard") continue;
    const batch = text(attributes.batch).trim().toLowerCase();
    if (batch !== "" && batch !== "false") continue;

    const usage = text(attributes.usagetype);
    const description = firstDescription(item);
    const haystack = `${usage} ${description}`;
    if (LONG_CONTEXT_RE.test(haystack) || MODIFIER_RE.test(haystack)) continue;

    const variant: PriceVariant = /global/i.test(haystack)
      ? "global"
      : "standard";
    const key = candidateKey(model, kind, variant);
    const list = candidates.get(key) ?? [];
    list.push(parsePrice(item));
    candidates.set(key, list);
  }
  return { candidates, skippedItems, wrongTypeItems };
}

function firstDescription(item: Record<string, unknown>): string {
  const terms = item.terms;
  const onDemand = isRecord(terms) ? terms.OnDemand : undefined;
  if (!isRecord(onDemand)) return "";
  for (const offer of Object.values(onDemand)) {
    if (!isRecord(offer) || !isRecord(offer.priceDimensions)) continue;
    for (const dimension of Object.values(offer.priceDimensions)) {
      if (isRecord(dimension)) return text(dimension.description);
    }
  }
  return "";
}

/**
 * The price for one model name and variant. `matched` only when the input kind
 * and the output kind each have exactly one candidate and both are valid.
 */
export function lookupPrice(
  catalog: PriceCatalog,
  modelName: string,
  variant: PriceVariant,
): PriceLookup {
  const input =
    catalog.candidates.get(candidateKey(modelName, "input", variant)) ?? [];
  const output =
    catalog.candidates.get(candidateKey(modelName, "output", variant)) ?? [];
  if (input.length > 1 || output.length > 1) return { status: "ambiguous" };
  if (input.length === 0 || output.length === 0) return { status: "none" };
  const [i] = input;
  const [o] = output;
  if (!i.valid || !o.valid) return { status: "invalid" };
  return {
    status: "matched",
    inputPer1kTokens: i.per1k,
    outputPer1kTokens: o.per1k,
    currency: "USD",
  };
}
