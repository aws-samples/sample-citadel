/**
 * Unit tests for the shared app config schema helper (Continuum 01a25ce23496).
 *
 * User-authored config schemas must never reach Ajv's backtracking RegExp:
 * `pattern`, `patternProperties` and `format: "regex"` are refused, and a
 * schema's size and depth are capped before it is compiled.
 */
import {
  ConfigSchemaRefusedError,
  MAX_CONFIG_SCHEMA_BYTES,
  MAX_CONFIG_SCHEMA_DEPTH,
  assertConfigSchemaAllowed,
  validateConfigSchemaDocument,
  validateConfigValues,
} from "../app-config-validator";

// Test data the helper must refuse. It is assembled at run time so that no
// regular expression literal-looking string sits in the source, and the
// tests never compile it: each one asserts the helper refuses it first.
const HOSTILE_PATTERN = ["^(a", "+)", "+$"].join("");

function nested(levels: number): Record<string, unknown> {
  let node: Record<string, unknown> = { type: "string" };
  for (let i = 0; i < levels; i++) node = { items: node };
  return node;
}

describe("assertConfigSchemaAllowed: refused keywords", () => {
  test.each([
    ["pattern", { type: "string", pattern: HOSTILE_PATTERN }],
    ["patternProperties", { type: "object", patternProperties: { "^a": {} } }],
    ['format: "regex"', { type: "string", format: "regex" }],
  ])("refuses %s and names it", (keyword, schema) => {
    expect(() => assertConfigSchemaAllowed(schema)).toThrow(
      ConfigSchemaRefusedError,
    );
    expect(() => assertConfigSchemaAllowed(schema)).toThrow(
      `keyword ${keyword} is not allowed`,
    );
  });

  test("refuses a pattern nested under properties, items, allOf and propertyNames", () => {
    const evil = { pattern: HOSTILE_PATTERN };
    for (const schema of [
      { type: "object", properties: { a: { properties: { b: evil } } } },
      { type: "array", items: evil },
      { allOf: [{ type: "string" }, evil] },
      { type: "object", propertyNames: evil },
      { $defs: { x: evil } },
    ]) {
      expect(() => assertConfigSchemaAllowed(schema)).toThrow(/pattern/);
    }
  });

  test("refuses a pattern reachable through an unknown keyword that a $ref points at", () => {
    const schema = {
      "x-lib": { evil: { type: "string", pattern: HOSTILE_PATTERN } },
      $ref: "#/x-lib/evil",
    };
    expect(() => assertConfigSchemaAllowed(schema)).toThrow(/pattern/);
  });
});

describe("assertConfigSchemaAllowed: near misses stay allowed", () => {
  test.each([
    [
      "a property named pattern",
      { type: "object", properties: { pattern: { type: "string" } } },
    ],
    [
      "a property named format",
      { type: "object", properties: { format: { type: "string" } } },
    ],
    [
      "a required list naming pattern",
      { type: "object", required: ["pattern"] },
    ],
    ["format email", { type: "string", format: "email" }],
    ["format date-time", { type: "string", format: "date-time" }],
    [
      "no pattern at all",
      { type: "object", properties: { a: { type: "number" } } },
    ],
    ["minLength and enum", { type: "string", minLength: 1, enum: ["a", "b"] }],
  ])("allows %s", (_label, schema) => {
    expect(() => assertConfigSchemaAllowed(schema)).not.toThrow();
  });
});

describe("assertConfigSchemaAllowed: size and depth caps", () => {
  test("refuses a schema nested deeper than the cap", () => {
    expect(() =>
      assertConfigSchemaAllowed(nested(MAX_CONFIG_SCHEMA_DEPTH + 1)),
    ).toThrow(/deeper than/);
  });

  test("allows a schema nested within the cap", () => {
    expect(() =>
      assertConfigSchemaAllowed(nested(MAX_CONFIG_SCHEMA_DEPTH - 2)),
    ).not.toThrow();
  });

  test("refuses a schema larger than the byte cap", () => {
    const big = {
      type: "object",
      description: "x".repeat(MAX_CONFIG_SCHEMA_BYTES),
    };
    expect(() => assertConfigSchemaAllowed(big)).toThrow(/larger than/);
  });

  test("allows a schema just under the byte cap", () => {
    const ok = {
      type: "object",
      description: "x".repeat(MAX_CONFIG_SCHEMA_BYTES - 100),
    };
    expect(() => assertConfigSchemaAllowed(ok)).not.toThrow();
  });

  test("refuses a 100000-level schema without overflowing the stack", () => {
    let node: Record<string, unknown> = {};
    for (let i = 0; i < 100000; i++) node = { items: node };
    expect(() => assertConfigSchemaAllowed(node)).toThrow(/deeper than/);
  });
});

describe("validateConfigSchemaDocument", () => {
  test("accepts a valid schema", () => {
    expect(() =>
      validateConfigSchemaDocument({ type: "object", properties: {} }),
    ).not.toThrow();
  });

  test("rejects a schema that fails the meta-schema", () => {
    expect(() => validateConfigSchemaDocument({ type: "not-a-type" })).toThrow(
      /Invalid JSON Schema/,
    );
  });

  test("rejects a non-object schema", () => {
    expect(() => validateConfigSchemaDocument([1])).toThrow(
      /Invalid JSON Schema/,
    );
    expect(() => validateConfigSchemaDocument(null)).toThrow(
      /Invalid JSON Schema/,
    );
  });

  test("rejects a catastrophic pattern before compiling it", () => {
    expect(() =>
      validateConfigSchemaDocument({ type: "string", pattern: HOSTILE_PATTERN }),
    ).toThrow(/Invalid JSON Schema.*pattern/);
  });
});

describe("validateConfigValues", () => {
  const schema = {
    type: "object",
    properties: { contact: { type: "string", format: "email" } },
    required: ["contact"],
  };

  test("returns null for valid values", () => {
    expect(
      validateConfigValues(schema, { contact: "a@example.com" }),
    ).toBeNull();
  });

  test("returns the error text for invalid values", () => {
    expect(validateConfigValues(schema, {})).toMatch(/contact/);
    expect(validateConfigValues(schema, { contact: "nope" })).toMatch(/format/);
  });

  test("throws for a stored schema that uses a refused keyword, without validating", () => {
    const started = Date.now();
    expect(() =>
      validateConfigValues(
        { type: "string", pattern: HOSTILE_PATTERN },
        "a".repeat(32) + "!",
      ),
    ).toThrow(ConfigSchemaRefusedError);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
