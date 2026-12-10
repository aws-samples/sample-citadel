/**
 * app-config-validator.ts: the one place an app config schema is checked and
 * compiled (Continuum 01a25ce23496).
 *
 * Config schemas are authored by any member of any organisation. Ajv runs the
 * `pattern`, `patternProperties` and `format: "regex"` keywords through the
 * JavaScript RegExp engine, which backtracks: a stored `^(a+)+$` makes one
 * `validate` call run for the full Lambda timeout. So a config schema that
 * uses one of those keywords is refused, and a schema's size and depth are
 * capped, before it is compiled. Both sinks (the registry resolver's
 * `setAppConfigSchema` / `setAppConfigValues` and the publish handler's
 * `validatePublishPreconditions`) call this module and nothing else builds Ajv
 * for a config schema.
 *
 * The walk is deliberately not schema-aware beyond property-name maps: Ajv
 * resolves `$ref` pointers into any part of the document (an unknown keyword,
 * `enum`, `default`), so a keyword hidden there can still be compiled. A key
 * named like a refused keyword is therefore refused wherever it appears,
 * except as a property name under a name map (`properties`, `definitions`,
 * `$defs`, `dependencies`, `dependentSchemas`, `dependentRequired`).
 */
import Ajv from "ajv";
import addFormats from "ajv-formats";

/** Largest accepted schema, as its JSON text length. */
export const MAX_CONFIG_SCHEMA_BYTES = 64 * 1024;
/** Deepest accepted nesting of objects and arrays, the root counting as 1. */
export const MAX_CONFIG_SCHEMA_DEPTH = 64;

/** Keywords whose value is a map from a user-chosen name to a subschema. */
const NAME_MAP_KEYWORDS = new Set([
  "properties",
  "definitions",
  "$defs",
  "dependencies",
  "dependentSchemas",
  "dependentRequired",
]);

/** Keywords that compile their value as a regular expression. */
const REGEX_KEYWORDS = new Set(["pattern", "patternProperties"]);

/** Thrown when a config schema uses a refused keyword or exceeds a cap. */
export class ConfigSchemaRefusedError extends Error {
  constructor(message: string) {
    super(`Invalid JSON Schema: ${message}`);
    this.name = "ConfigSchemaRefusedError";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function refuseKeyword(keyword: string, path: string): never {
  throw new ConfigSchemaRefusedError(
    `keyword ${keyword} is not allowed in app config schemas (at ${path || "/"}). ` +
      "It makes the validator run a backtracking regular expression. " +
      "Remove it and use type, enum, minLength, maxLength or a standard format instead.",
  );
}

function walk(node: unknown, depth: number, path: string): void {
  if (depth > MAX_CONFIG_SCHEMA_DEPTH) {
    throw new ConfigSchemaRefusedError(
      `schema is nested deeper than ${MAX_CONFIG_SCHEMA_DEPTH} levels`,
    );
  }
  if (Array.isArray(node)) {
    node.forEach((child, i) => walk(child, depth + 1, `${path}/${i}`));
    return;
  }
  if (!isPlainObject(node)) return;

  for (const [key, value] of Object.entries(node)) {
    const here = `${path}/${key}`;
    if (REGEX_KEYWORDS.has(key)) refuseKeyword(key, here);
    if (key === "format" && value === "regex") {
      refuseKeyword('format: "regex"', here);
    }
    if (NAME_MAP_KEYWORDS.has(key) && isPlainObject(value)) {
      // The names under a name map are data; only the subschemas are walked.
      if (depth + 1 > MAX_CONFIG_SCHEMA_DEPTH) {
        throw new ConfigSchemaRefusedError(
          `schema is nested deeper than ${MAX_CONFIG_SCHEMA_DEPTH} levels`,
        );
      }
      for (const [name, sub] of Object.entries(value)) {
        walk(sub, depth + 2, `${here}/${name}`);
      }
      continue;
    }
    walk(value, depth + 1, here);
  }
}

/**
 * Refuses a schema that uses `pattern`, `patternProperties` or
 * `format: "regex"`, nests deeper than MAX_CONFIG_SCHEMA_DEPTH, or is larger
 * than MAX_CONFIG_SCHEMA_BYTES. Never compiles anything. Throws
 * ConfigSchemaRefusedError, whose message names the keyword or the cap.
 */
export function assertConfigSchemaAllowed(schema: unknown): void {
  // Depth first: it bounds the recursion, so the stringify below cannot
  // overflow the stack on a hostile document.
  walk(schema, 1, "");
  const size = JSON.stringify(schema)?.length ?? 0;
  if (size > MAX_CONFIG_SCHEMA_BYTES) {
    throw new ConfigSchemaRefusedError(
      `schema is larger than ${MAX_CONFIG_SCHEMA_BYTES} bytes`,
    );
  }
}

function newAjv(allErrors: boolean): Ajv {
  // ajv 8 compat: config schemas were accepted and stored under ajv 6, which
  // ignored unknown keywords and validated `format` built in. strictSchema:
  // false plus addFormats keeps those stored schemas compiling.
  const ajv = new Ajv({ allErrors, strictSchema: false });
  addFormats(ajv);
  return ajv;
}

/**
 * Store-time check for `setAppConfigSchema`: the schema must be a JSON
 * object, pass assertConfigSchemaAllowed, and pass the JSON Schema
 * meta-schema. Throws an Error whose message starts `Invalid JSON Schema`.
 */
export function validateConfigSchemaDocument(schema: unknown): void {
  if (!isPlainObject(schema)) {
    throw new Error("Invalid JSON Schema: schema must be a JSON object");
  }
  assertConfigSchemaAllowed(schema);
  const ajv = newAjv(false);
  if (!ajv.validateSchema(schema)) {
    const errors =
      ajv.errors?.map((e) => e.message).join("; ") ||
      "unknown validation error";
    throw new Error(`Invalid JSON Schema: ${errors}`);
  }
}

/**
 * Validates `values` against a stored config schema. Returns null when the
 * values are valid, else the error text (`path: message; ...`). Throws
 * ConfigSchemaRefusedError, without compiling, when the stored schema uses a
 * refused keyword or exceeds a cap.
 */
export function validateConfigValues(
  schema: unknown,
  values: unknown,
): string | null {
  assertConfigSchemaAllowed(schema);
  const validate = newAjv(true).compile(schema as object);
  if (validate(values)) return null;
  return (
    (validate.errors || [])
      .map((e) => {
        const path =
          e.instancePath ||
          ((e.params as { missingProperty?: string }).missingProperty ?? "");
        return `${path ? path + ": " : ""}${e.message}`;
      })
      .join("; ") || "unknown validation error"
  );
}
