/**
 * Model price table (CIT-779).
 *
 * The owner supplies a dated table of model prices and the repo keeps it in
 * `backend/src/data/model-prices.json`. The model catalog sync and the
 * deployment seed read it, so a price with a source and a date replaces the
 * flagged placeholder. The file is bundled into the Lambda; the Lambda makes
 * no AWS call to read it.
 *
 * Precedence when pricing a catalog row: operator > table > placeholder. This
 * module covers the table part only; the callers apply the precedence.
 *
 * File format (docs/MODEL_SELECTION.md, "Price table"):
 *   schemaVersion  1
 *   asOf           YYYY-MM-DD, the day the prices were true (null when empty)
 *   source         where the prices came from (null when empty)
 *   currency       ISO 4217 code shaped as three capitals
 *   models[]       { modelKey, inputPerMillion, outputPerMillion }
 *   providers[]    { provider, inputPerMillion, outputPerMillion }
 * Prices are per million tokens; the catalog stores per 1k tokens.
 */

import shippedTable from "../../data/model-prices.json";
import { TABLE_PRICING_SOURCE } from "./pricing-source";

/** pricingSource of a price that comes from this table. */
export { TABLE_PRICING_SOURCE };

/** The sync logs a warning when the table's asOf is older than this. */
export const TABLE_WARN_AGE_DAYS = 180;

export interface ModelPriceEntry {
  modelKey: string;
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface ProviderPriceEntry {
  provider: string;
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface ModelPriceTable {
  schemaVersion: 1;
  asOf: string | null;
  source: string | null;
  currency: string;
  models: ModelPriceEntry[];
  providers: ProviderPriceEntry[];
}

/** The catalog row fields a table price sets. */
export interface TablePrice {
  inputPer1kTokens: number;
  outputPer1kTokens: number;
  currency: string;
  pricingSource: typeof TABLE_PRICING_SOURCE;
  pricingUpdatedAt: string;
}

const MODEL_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_PROVIDER_LENGTH = 100;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const CURRENCY_RE = /^[A-Z]{3}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_SOURCE_LENGTH = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

const TOP_KEYS = [
  "schemaVersion",
  "asOf",
  "source",
  "currency",
  "models",
  "providers",
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPrice(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** Parses YYYY-MM-DD as a real calendar day at 00:00 UTC; null if it is not one. */
function parseDay(value: string): number | null {
  const m = DATE_RE.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d
  ) {
    return null;
  }
  return ms;
}

/**
 * A provider is the catalog row's own `provider` value: the Bedrock provider
 * name in lower case (model-catalog-sync.ts), which can contain spaces
 * ("mistral ai"). Accept exactly the strings the sync can write: 1 to 100
 * characters, already lower case and trimmed, no control characters.
 */
function isValidProvider(id: string): boolean {
  return (
    id.length > 0 &&
    id.length <= MAX_PROVIDER_LENGTH &&
    id === id.toLowerCase().trim() &&
    !CONTROL_CHAR_RE.test(id)
  );
}

function checkEntries(
  raw: unknown,
  field: "models" | "providers",
  idField: "modelKey" | "provider",
  isValidId: (id: string) => boolean,
  problems: string[],
): void {
  if (!Array.isArray(raw)) {
    problems.push(`${field} must be an array`);
    return;
  }
  const seen = new Set<string>();
  raw.forEach((entry, i) => {
    const at = `${field}[${i}]`;
    if (!isRecord(entry)) {
      problems.push(`${at} must be an object`);
      return;
    }
    for (const key of Object.keys(entry)) {
      if (
        key !== idField &&
        key !== "inputPerMillion" &&
        key !== "outputPerMillion"
      ) {
        problems.push(`${at} has an unknown field ${key}`);
      }
    }
    const id = entry[idField];
    if (typeof id !== "string" || !isValidId(id)) {
      problems.push(`${at}.${idField} is missing or not a valid ${idField}`);
    } else if (seen.has(id)) {
      problems.push(`${at} is a duplicate ${idField} ${id}`);
    } else {
      seen.add(id);
    }
    if (!isPrice(entry.inputPerMillion)) {
      problems.push(`${at}.inputPerMillion must be a number of 0 or more`);
    }
    if (!isPrice(entry.outputPerMillion)) {
      problems.push(`${at}.outputPerMillion must be a number of 0 or more`);
    }
  });
}

/**
 * Validates a parsed table and returns it typed. Throws one Error that lists
 * every problem found. `now` is used only to refuse an asOf in the future.
 */
export function validateModelPriceTable(
  raw: unknown,
  now: Date = new Date(),
): ModelPriceTable {
  if (!isRecord(raw)) {
    throw new Error("model price table must be an object");
  }
  const problems: string[] = [];

  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.includes(key)) problems.push(`unknown field ${key}`);
  }
  if (raw.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  if (typeof raw.currency !== "string" || !CURRENCY_RE.test(raw.currency)) {
    problems.push("currency must be three capital letters, for example USD");
  }

  checkEntries(
    raw.models,
    "models",
    "modelKey",
    (id) => MODEL_KEY_RE.test(id),
    problems,
  );
  checkEntries(
    raw.providers,
    "providers",
    "provider",
    isValidProvider,
    problems,
  );

  const hasPrices =
    (Array.isArray(raw.models) && raw.models.length > 0) ||
    (Array.isArray(raw.providers) && raw.providers.length > 0);

  const asOf = raw.asOf;
  if (asOf === null || asOf === undefined) {
    if (hasPrices) problems.push("asOf is required when the table has prices");
  } else if (typeof asOf !== "string" || parseDay(asOf) === null) {
    problems.push("asOf must be a real calendar day written YYYY-MM-DD");
  } else if ((parseDay(asOf) as number) > now.getTime()) {
    problems.push("asOf is in the future");
  }

  const source = raw.source;
  if (source === null || source === undefined) {
    if (hasPrices) {
      problems.push("source is required when the table has prices");
    }
  } else if (
    typeof source !== "string" ||
    source.trim().length === 0 ||
    source.length > MAX_SOURCE_LENGTH
  ) {
    problems.push(
      `source must be text of 1 to ${MAX_SOURCE_LENGTH} characters, not only spaces`,
    );
  }

  if (problems.length > 0) {
    throw new Error(`invalid model price table: ${problems.join("; ")}`);
  }
  return {
    schemaVersion: 1,
    asOf: (asOf as string | null | undefined) ?? null,
    source: (source as string | null | undefined) ?? null,
    currency: raw.currency as string,
    models: raw.models as ModelPriceEntry[],
    providers: raw.providers as ProviderPriceEntry[],
  };
}

/** Whole days from the table's asOf to `now`; null when the table has no asOf. */
export function tableAgeDays(
  table: ModelPriceTable,
  now: Date = new Date(),
): number | null {
  if (!table.asOf) return null;
  const day = parseDay(table.asOf);
  if (day === null) return null;
  return Math.floor((now.getTime() - day) / DAY_MS);
}

const EMPTY_TABLE: ModelPriceTable = {
  schemaVersion: 1,
  asOf: null,
  source: null,
  currency: "USD",
  models: [],
  providers: [],
};

/**
 * Validates `raw` (the shipped file by default). An invalid table is logged and
 * loads as an empty table, so every price stays a flagged placeholder instead of
 * the sync failing or a bad price being used. A table older than
 * TABLE_WARN_AGE_DAYS loads, with one warning.
 */
export function loadModelPriceTable(
  raw: unknown = shippedTable,
  now: Date = new Date(),
): ModelPriceTable {
  let table: ModelPriceTable;
  try {
    table = validateModelPriceTable(raw, now);
  } catch (err) {
    console.error(
      "[model-price-table] table refused, using placeholders:",
      err instanceof Error ? err.message : String(err),
    );
    return EMPTY_TABLE;
  }
  const age = tableAgeDays(table, now);
  if (age !== null && age > TABLE_WARN_AGE_DAYS) {
    console.warn(
      `[model-price-table] prices as of ${table.asOf} are older than ${TABLE_WARN_AGE_DAYS} days; ask the owner for a new table`,
    );
  }
  return table;
}

function perMillionToPer1k(perMillion: number): number {
  return Number((perMillion / 1000).toPrecision(12));
}

/**
 * The table's price for a catalog row: the model's own entry, else its
 * provider's entry, else undefined (the row keeps its placeholder).
 */
export function tablePriceFor(
  table: ModelPriceTable,
  modelKey: string,
  provider: string,
): TablePrice | undefined {
  if (!table.asOf) return undefined;
  const entry =
    table.models.find((m) => m.modelKey === modelKey) ??
    (provider
      ? table.providers.find((p) => p.provider === provider)
      : undefined);
  if (!entry) return undefined;
  return {
    inputPer1kTokens: perMillionToPer1k(entry.inputPerMillion),
    outputPer1kTokens: perMillionToPer1k(entry.outputPerMillion),
    currency: table.currency,
    pricingSource: TABLE_PRICING_SOURCE,
    pricingUpdatedAt: table.asOf,
  };
}
