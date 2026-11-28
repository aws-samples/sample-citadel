/**
 * Rule-parity tests for the TypeScript port of
 * arbiter/common/agent_config_contract.py. The corpus mirrors
 * arbiter/common/__tests__/test_agent_config_contract.py so the two
 * implementations accept and reject the same shapes.
 */
import {
  agentConfigProblem,
  canDeriveToolSchema,
  ensureAgentCacheRowContract,
  missingAgentConfigParts,
} from "../agent-config-contract";

const OBJECT = { type: "object", properties: { q: { type: "string" } } };
const OPENAPI = {
  openapi: "3.0.0",
  info: { title: "x" },
  paths: { "/x": { post: { requestBody: { content: {} } } } },
};

function corpus(): Record<string, unknown> {
  let nested: unknown = OBJECT;
  for (let i = 0; i < 6; i++) nested = { inputSchema: nested };
  return {
    object: OBJECT,
    "object-empty-properties": { type: "object" },
    "properties-no-type": { properties: { q: { type: "string" } } },
    "type-string": { type: "string" },
    "type-array": { type: "array", items: {} },
    "empty-dict": {},
    "unknown-keys-only": { foo: "bar" },
    "properties-not-a-dict": { properties: ["q"] },
    none: null,
    undef: undefined,
    list: [{ type: "object" }],
    number: 7,
    bool: true,
    "json-string-object": JSON.stringify(OBJECT),
    "json-string-list": "[1, 2]",
    "json-string-type-string": '{"type": "string"}',
    "json-string-garbage": "{not json",
    "empty-string": "",
    openapi: OPENAPI,
    swagger: { swagger: "2.0", paths: {} },
    "paths-only": { paths: {} },
    "function-wrapper": {
      type: "function",
      function: { name: "f", parameters: OBJECT },
    },
    "function-wrapper-no-type": {
      function: { name: "f", parameters: OBJECT },
    },
    "function-wrapper-bad-parameters": {
      type: "function",
      function: { name: "f", parameters: [1] },
    },
    "function-wrapper-string-parameters": {
      function: { parameters: JSON.stringify(OBJECT) },
    },
    "function-without-parameters-with-type": {
      type: "object",
      function: { name: "f" },
    },
    "inputSchema-wrapper": { name: "t", inputSchema: OBJECT },
    "input_schema-wrapper": { name: "t", input_schema: OBJECT },
    "inputSchema-string": { inputSchema: JSON.stringify(OBJECT) },
    "inputSchema-bad-inner": { inputSchema: { type: "string" } },
    "inputSchema-ignored-when-object": { type: "object", inputSchema: 5 },
    "parameters-wrapper": { parameters: OBJECT },
    "parameters-string": { parameters: JSON.stringify(OBJECT) },
    "parameters-bad-inner": { parameters: { type: "string" } },
    "too-deeply-nested": nested,
  };
}

const ACCEPTED = [
  "object",
  "object-empty-properties",
  "properties-no-type",
  "json-string-object",
  "openapi",
  "swagger",
  "paths-only",
  "function-wrapper",
  "function-wrapper-no-type",
  "function-wrapper-string-parameters",
  "inputSchema-wrapper",
  "input_schema-wrapper",
  "inputSchema-string",
  "parameters-wrapper",
  "parameters-string",
  "function-without-parameters-with-type",
];

const REJECTED = [
  "type-string",
  "type-array",
  "empty-dict",
  "unknown-keys-only",
  "properties-not-a-dict",
  "none",
  "undef",
  "list",
  "number",
  "bool",
  "json-string-list",
  "json-string-type-string",
  "json-string-garbage",
  "empty-string",
  "function-wrapper-bad-parameters",
  "inputSchema-bad-inner",
  "parameters-bad-inner",
  "too-deeply-nested",
];

describe("canDeriveToolSchema", () => {
  test.each(ACCEPTED)("accepts %s", (label) => {
    expect(canDeriveToolSchema(corpus()[label])).toBe(true);
  });

  test.each(REJECTED)("rejects %s", (label) => {
    expect(canDeriveToolSchema(corpus()[label])).toBe(false);
  });

  test("accepts a wrapper chain at exactly the depth cap and rejects one deeper", () => {
    let atCap: unknown = OBJECT;
    for (let i = 0; i < 4; i++) atCap = { inputSchema: atCap };
    let overCap: unknown = OBJECT;
    for (let i = 0; i < 5; i++) overCap = { inputSchema: overCap };
    expect(canDeriveToolSchema(atCap)).toBe(true);
    expect(canDeriveToolSchema(overCap)).toBe(false);
  });

  test("never mutates its input", () => {
    const schema = { function: { parameters: { properties: { q: {} } } } };
    const before = JSON.stringify(schema);
    canDeriveToolSchema(schema);
    expect(JSON.stringify(schema)).toBe(before);
  });

  test("never throws on odd values", () => {
    for (const odd of [Symbol("x"), () => 1, new Date(), 3.5, BigInt(1)]) {
      expect(() => canDeriveToolSchema(odd)).not.toThrow();
    }
  });
});

describe("agentConfigProblem", () => {
  test("returns undefined for a complete config", () => {
    expect(agentConfigProblem("a1", "does things", OBJECT)).toBeUndefined();
  });

  test.each([undefined, null, "", "   ", 5])(
    "rejects blank or non-string name %p",
    (name) => {
      expect(agentConfigProblem(name, "d", OBJECT)).toMatch(/name/);
    },
  );

  test.each([undefined, null, "", "  ", 5])(
    "rejects blank or non-string description %p",
    (description) => {
      expect(agentConfigProblem("a1", description, OBJECT)).toMatch(
        /description/,
      );
    },
  );

  test("rejects a schema the supervisor cannot derive a tool from", () => {
    expect(agentConfigProblem("a1", "d", { type: "string" })).toMatch(/schema/);
  });
});

describe("missingAgentConfigParts", () => {
  test("is empty for a complete config object", () => {
    expect(
      missingAgentConfigParts({ name: "n", description: "d", schema: OBJECT }),
    ).toEqual([]);
  });

  test.each([undefined, null, "x", 7, [1]])(
    "reports config for non-object %p",
    (config) => {
      expect(missingAgentConfigParts(config)).toEqual(["config"]);
    },
  );

  test("names each missing or underivable part", () => {
    expect(
      missingAgentConfigParts({ name: " ", description: "", schema: {} }),
    ).toEqual(["name", "description", "schema"]);
  });

  test("rejects a non-empty schema the supervisor cannot use", () => {
    expect(
      missingAgentConfigParts({
        name: "n",
        description: "d",
        schema: { foo: "bar" },
      }),
    ).toEqual(["schema"]);
  });
});

describe("ensureAgentCacheRowContract", () => {
  const complete = {
    agentId: "a1",
    name: "Agent One",
    state: "active",
    config: { name: "a1", description: "d", schema: OBJECT },
  };

  test("leaves a complete row untouched and adds no configStatus", () => {
    const out = ensureAgentCacheRowContract({ ...complete });
    expect(out).toEqual(complete);
    expect("configStatus" in out).toBe(false);
  });

  test("keeps a complete writer-set configStatus of complete", () => {
    const out = ensureAgentCacheRowContract({
      ...complete,
      configStatus: "complete",
    });
    expect(out.configStatus).toBe("complete");
  });

  test.each([
    ["missing", undefined],
    ["null", null],
    ["non-JSON string", "just prose"],
    ["JSON array string", "[1,2]"],
    ["array", [1]],
    ["number", 3],
  ])("defaults a %s config to '{}' and flags it incomplete", (_l, config) => {
    const out = ensureAgentCacheRowContract({ ...complete, config });
    expect(out.config).toBe("{}");
    expect(out.configStatus).toBe("incomplete");
  });

  test("keeps a JSON-object string config as is", () => {
    const config = JSON.stringify(complete.config);
    const out = ensureAgentCacheRowContract({ ...complete, config });
    expect(out.config).toBe(config);
    expect(out.configStatus).toBeUndefined();
  });

  test("flags an object config whose schema is underivable", () => {
    const out = ensureAgentCacheRowContract({
      ...complete,
      config: { name: "a1", description: "d", schema: { type: "string" } },
    });
    expect(out.configStatus).toBe("incomplete");
  });

  test("keeps writer-set incomplete even when the config looks complete", () => {
    const out = ensureAgentCacheRowContract({
      ...complete,
      configStatus: "incomplete",
    });
    expect(out.configStatus).toBe("incomplete");
  });

  test.each([undefined, null, "", "   ", 4])(
    "falls back to agentId when name is %p",
    (name) => {
      expect(ensureAgentCacheRowContract({ ...complete, name }).name).toBe(
        "a1",
      );
    },
  );

  test.each([undefined, null, "", "  ", 4])(
    "falls back to inactive when state is %p",
    (state) => {
      expect(ensureAgentCacheRowContract({ ...complete, state }).state).toBe(
        "inactive",
      );
    },
  );

  test("does not mutate the input row", () => {
    const input = { ...complete, config: undefined, name: "", state: "" };
    const snapshot = { ...input };
    ensureAgentCacheRowContract(input);
    expect(input).toEqual(snapshot);
  });
});
