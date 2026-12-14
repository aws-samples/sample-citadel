/**
 * CIT-779: the dated model price table the owner supplies and the repo keeps.
 * Covers the file schema (what is accepted, what is refused), the lookup order
 * (model entry, then provider entry), the staleness helper, and that the file
 * shipped in the repo is valid. No AWS call.
 */

import {
  TABLE_PRICING_SOURCE,
  loadModelPriceTable,
  tablePriceFor,
  tableAgeDays,
  validateModelPriceTable,
  type ModelPriceTable,
} from "../model-price-table";
import shipped from "../../../data/model-prices.json";

const NOW = new Date("2026-12-14T12:00:00.000Z");

function valid(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    asOf: "2026-12-01",
    source: "Owner price sheet, December 2026",
    currency: "USD",
    models: [
      {
        modelKey: "anthropic-claude-sonnet-5",
        inputPerMillion: 3,
        outputPerMillion: 15,
      },
    ],
    providers: [
      { provider: "mistral", inputPerMillion: 2, outputPerMillion: 6 },
    ],
  };
}

describe("validateModelPriceTable: accepted input", () => {
  test("a complete table is accepted and returned typed", () => {
    const table = validateModelPriceTable(valid(), NOW);
    expect(table.asOf).toBe("2026-12-01");
    expect(table.models).toHaveLength(1);
    expect(table.providers).toHaveLength(1);
  });

  test("an empty table may leave asOf and source null", () => {
    const table = validateModelPriceTable(
      { ...valid(), asOf: null, source: null, models: [], providers: [] },
      NOW,
    );
    expect(table.models).toEqual([]);
    expect(table.asOf).toBeNull();
  });

  test("a zero price is accepted (free models)", () => {
    const raw = valid();
    raw.models = [
      { modelKey: "free-model", inputPerMillion: 0, outputPerMillion: 0 },
    ];
    expect(() => validateModelPriceTable(raw, NOW)).not.toThrow();
  });

  test.each(["mistral ai", "ai21 labs", "stability ai"])(
    "a provider name with a space (%s) is accepted and prices a model of that provider",
    (provider) => {
      const table = validateModelPriceTable(
        {
          ...valid(),
          models: [],
          providers: [{ provider, inputPerMillion: 2, outputPerMillion: 6 }],
        },
        NOW,
      );
      const price = tablePriceFor(table, "any-model-key", provider);
      expect(price?.inputPer1kTokens).toBe(0.002);
      expect(price?.outputPer1kTokens).toBe(0.006);
    },
  );

  test("asOf equal to today is accepted", () => {
    expect(() =>
      validateModelPriceTable({ ...valid(), asOf: "2026-12-14" }, NOW),
    ).not.toThrow();
  });
});

describe("validateModelPriceTable: refused input", () => {
  const cases: Array<[string, (raw: Record<string, unknown>) => void, RegExp]> =
    [
      ["wrong schemaVersion", (r) => (r.schemaVersion = 2), /schemaVersion/],
      ["asOf not a date", (r) => (r.asOf = "yesterday"), /asOf/],
      ["asOf not a real calendar day", (r) => (r.asOf = "2026-02-30"), /asOf/],
      ["asOf in the future", (r) => (r.asOf = "2026-12-15"), /asOf.*future/],
      ["asOf missing while prices exist", (r) => (r.asOf = null), /asOf/],
      ["source missing while prices exist", (r) => (r.source = ""), /source/],
      ["source only spaces", (r) => (r.source = "   "), /source/],
      ["currency not ISO 4217 shaped", (r) => (r.currency = "usd"), /currency/],
      [
        "negative price",
        (r) =>
          (r.models = [
            { modelKey: "m", inputPerMillion: -1, outputPerMillion: 1 },
          ]),
        /inputPerMillion/,
      ],
      [
        "price as a string",
        (r) =>
          (r.models = [
            { modelKey: "m", inputPerMillion: "3", outputPerMillion: 1 },
          ]),
        /inputPerMillion/,
      ],
      [
        "NaN price",
        (r) =>
          (r.models = [
            { modelKey: "m", inputPerMillion: 1, outputPerMillion: NaN },
          ]),
        /outputPerMillion/,
      ],
      [
        "missing output price",
        (r) => (r.models = [{ modelKey: "m", inputPerMillion: 1 }]),
        /outputPerMillion/,
      ],
      [
        "modelKey that is not a catalog slug",
        (r) =>
          (r.models = [
            {
              modelKey: "Anthropic.Claude",
              inputPerMillion: 1,
              outputPerMillion: 1,
            },
          ]),
        /modelKey/,
      ],
      [
        "duplicate modelKey",
        (r) =>
          (r.models = [
            { modelKey: "m", inputPerMillion: 1, outputPerMillion: 1 },
            { modelKey: "m", inputPerMillion: 2, outputPerMillion: 2 },
          ]),
        /duplicate.*m/,
      ],
      [
        "duplicate provider",
        (r) =>
          (r.providers = [
            { provider: "p", inputPerMillion: 1, outputPerMillion: 1 },
            { provider: "p", inputPerMillion: 2, outputPerMillion: 2 },
          ]),
        /duplicate.*p/,
      ],
      [
        "uppercase provider",
        (r) =>
          (r.providers = [
            { provider: "Mistral", inputPerMillion: 1, outputPerMillion: 1 },
          ]),
        /provider/,
      ],
      [
        "uppercase provider with a space",
        (r) =>
          (r.providers = [
            { provider: "Mistral AI", inputPerMillion: 1, outputPerMillion: 1 },
          ]),
        /provider/,
      ],
      [
        "provider with a leading space",
        (r) =>
          (r.providers = [
            { provider: " mistral", inputPerMillion: 1, outputPerMillion: 1 },
          ]),
        /provider/,
      ],
      [
        "provider with a control character",
        (r) =>
          (r.providers = [
            { provider: "mis\ntral", inputPerMillion: 1, outputPerMillion: 1 },
          ]),
        /provider/,
      ],
      [
        "provider longer than 100 characters",
        (r) =>
          (r.providers = [
            {
              provider: "a".repeat(101),
              inputPerMillion: 1,
              outputPerMillion: 1,
            },
          ]),
        /provider/,
      ],
      [
        "empty provider",
        (r) =>
          (r.providers = [
            { provider: "", inputPerMillion: 1, outputPerMillion: 1 },
          ]),
        /provider/,
      ],
      [
        "unknown field on an entry (typo)",
        (r) =>
          (r.models = [
            { modelKey: "m", inputPerMilion: 1, outputPerMillion: 1 },
          ]),
        /inputPerMilion/,
      ],
      ["unknown top-level field", (r) => (r.extra = 1), /extra/],
      ["models not an array", (r) => (r.models = {}), /models/],
    ];

  test.each(cases)("%s", (_name, mutate, message) => {
    const raw = valid();
    mutate(raw);
    expect(() => validateModelPriceTable(raw, NOW)).toThrow(message);
  });

  test("a non-object is refused", () => {
    expect(() => validateModelPriceTable(null, NOW)).toThrow(/object/);
    expect(() => validateModelPriceTable([], NOW)).toThrow(/object/);
  });

  test("every problem is listed in one error, not only the first", () => {
    const raw = valid();
    raw.currency = "usd";
    raw.source = "";
    expect(() => validateModelPriceTable(raw, NOW)).toThrow(
      /currency[\s\S]*source|source[\s\S]*currency/,
    );
  });
});

describe("tablePriceFor", () => {
  const table = validateModelPriceTable(valid(), NOW) as ModelPriceTable;

  test("a model entry gives the per-1k price, the table source and asOf", () => {
    const price = tablePriceFor(
      table,
      "anthropic-claude-sonnet-5",
      "anthropic",
    );
    expect(price).toEqual({
      inputPer1kTokens: 0.003,
      outputPer1kTokens: 0.015,
      currency: "USD",
      pricingSource: TABLE_PRICING_SOURCE,
      pricingUpdatedAt: "2026-12-01",
    });
  });

  test("a provider entry covers a model of that provider with no model entry", () => {
    const price = tablePriceFor(table, "mistral-large", "mistral");
    expect(price?.inputPer1kTokens).toBe(0.002);
    expect(price?.outputPer1kTokens).toBe(0.006);
    expect(price?.pricingSource).toBe("table");
  });

  test("a model entry wins over a provider entry", () => {
    const both = validateModelPriceTable(
      {
        ...valid(),
        providers: [
          { provider: "anthropic", inputPerMillion: 9, outputPerMillion: 9 },
        ],
      },
      NOW,
    );
    expect(
      tablePriceFor(both, "anthropic-claude-sonnet-5", "anthropic")
        ?.inputPer1kTokens,
    ).toBe(0.003);
  });

  test("a model and provider the table does not name get no price", () => {
    expect(tablePriceFor(table, "meta-llama", "meta")).toBeUndefined();
  });

  test("an empty provider name never matches a provider entry", () => {
    expect(tablePriceFor(table, "x", "")).toBeUndefined();
  });

  test("the table's own source value is the string `table`", () => {
    expect(TABLE_PRICING_SOURCE).toBe("table");
  });
});

describe("tableAgeDays", () => {
  test("counts whole days from asOf to now", () => {
    const table = validateModelPriceTable(valid(), NOW);
    expect(tableAgeDays(table, NOW)).toBe(13);
  });

  test("is null for a table with no asOf", () => {
    const table = validateModelPriceTable(
      { ...valid(), asOf: null, source: null, models: [], providers: [] },
      NOW,
    );
    expect(tableAgeDays(table, NOW)).toBeNull();
  });
});

describe("loadModelPriceTable", () => {
  test("returns the validated table", () => {
    expect(loadModelPriceTable(valid(), NOW).models).toHaveLength(1);
  });

  test("an invalid table logs an error and loads as an empty table, so prices stay placeholders", () => {
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    const raw = valid();
    raw.currency = "usd";
    const table = loadModelPriceTable(raw, NOW);
    expect(table.models).toEqual([]);
    expect(table.providers).toEqual([]);
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining("model-price-table"),
      expect.stringContaining("currency"),
    );
    err.mockRestore();
  });

  test("a table older than the warning age logs one warning but still loads", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const old = { ...valid(), asOf: "2025-01-01" };
    const table = loadModelPriceTable(old, NOW);
    expect(table.models).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].join(" ")).toMatch(/older than/);
    warn.mockRestore();
  });

  test("a fresh table logs no warning", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    loadModelPriceTable(valid(), NOW);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("the table shipped in the repo", () => {
  test("is valid against the schema", () => {
    expect(() => validateModelPriceTable(shipped, new Date())).not.toThrow();
  });
});
