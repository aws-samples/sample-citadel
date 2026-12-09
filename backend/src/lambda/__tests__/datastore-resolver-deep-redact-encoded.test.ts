/**
 * deepRedactSecrets and JSON-encoded string values nested inside each other
 * (CIT-746). A string value that holds a JSON string literal which wraps a
 * JSON object or array ("double-encoded") must be unwrapped, redacted and
 * re-encoded; past the unwrap bound the whole value is replaced.
 */
import * as fc from "fast-check";
import { SECRET_FIELD_KEYS } from "../../utils/secret-field-keys";
import {
  deepRedactSecrets,
  MAX_JSON_STRING_UNWRAP_DEPTH,
} from "../datastore-resolver";

const REDACTED = "[REDACTED]";

/** JSON.stringify applied `times` times. */
const encode = (value: unknown, times: number): string => {
  let out: unknown = value;
  for (let i = 0; i < times; i++) out = JSON.stringify(out);
  return out as string;
};

/** JSON.parse applied `times` times. */
const decode = (value: string, times: number): unknown => {
  let out: unknown = value;
  for (let i = 0; i < times; i++) out = JSON.parse(out as string);
  return out;
};

describe("deepRedactSecrets — double-encoded JSON strings (CIT-746)", () => {
  test("a double-encoded object has its secret redacted", () => {
    const secret = "hunter2-double-object";
    const input = { body: encode({ password: secret, safe: "ok" }, 2) };

    const out = deepRedactSecrets(input) as { body: string };

    expect(JSON.stringify(out)).not.toContain(secret);
    expect(decode(out.body, 2)).toEqual({ password: REDACTED, safe: "ok" });
  });

  test("a triple-encoded object has its secret redacted", () => {
    const secret = "hunter2-triple-object";
    const input = { body: encode({ apiKey: secret, safe: "ok" }, 3) };

    const out = deepRedactSecrets(input) as { body: string };

    expect(JSON.stringify(out)).not.toContain(secret);
    expect(decode(out.body, 3)).toEqual({ apiKey: REDACTED, safe: "ok" });
  });

  test("a double-encoded array of objects has its secrets redacted", () => {
    const secret = "hunter2-double-array";
    const input = {
      body: encode([{ token: secret }, { name: "n" }], 2),
    };

    const out = deepRedactSecrets(input) as { body: string };

    expect(JSON.stringify(out)).not.toContain(secret);
    expect(decode(out.body, 2)).toEqual([{ token: REDACTED }, { name: "n" }]);
  });

  test("a triple-encoded array has its secrets redacted", () => {
    const secret = "hunter2-triple-array";
    const input = { body: encode([[{ sessionToken: secret }]], 3) };

    const out = deepRedactSecrets(input) as { body: string };

    expect(JSON.stringify(out)).not.toContain(secret);
    expect(decode(out.body, 3)).toEqual([[{ sessionToken: REDACTED }]]);
  });

  test("a secret under the credentials key is redacted at depth two", () => {
    const secret = "hunter2-credentials-bag";
    const input = { body: encode({ credentials: { x: secret } }, 2) };

    const out = deepRedactSecrets(input) as { body: string };

    expect(JSON.stringify(out)).not.toContain(secret);
    expect(decode(out.body, 2)).toEqual({ credentials: REDACTED });
  });

  test("the output keeps the encoding depth of the input", () => {
    const out = deepRedactSecrets({
      body: encode({ password: "p", n: 1 }, 3),
    }) as { body: string };

    // Three parses reach an object; fewer parses never do.
    expect(typeof decode(out.body, 2)).toBe("string");
    expect(decode(out.body, 3)).toEqual({ password: REDACTED, n: 1 });
  });

  test("a double-encoded string nested in an encoded object is redacted", () => {
    const secret = "hunter2-nested-in-encoded";
    const inner = encode({ password: secret }, 2);
    const input = { body: encode({ inner }, 2) };

    const out = deepRedactSecrets(input) as { body: string };

    expect(JSON.stringify(out)).not.toContain(secret);
  });

  test("a bare top-level encoded string is redacted", () => {
    const secret = "hunter2-top-level";
    const out = deepRedactSecrets(encode({ password: secret }, 2)) as string;

    expect(out).not.toContain(secret);
    expect(decode(out, 2)).toEqual({ password: REDACTED });
  });

  test("an encoded string inside an array is redacted", () => {
    const secret = "hunter2-in-array";
    const out = deepRedactSecrets([encode({ password: secret }, 2)]);

    expect(JSON.stringify(out)).not.toContain(secret);
  });
});

describe("deepRedactSecrets — unwrap bound (CIT-746)", () => {
  test("the bound is a positive integer", () => {
    expect(Number.isInteger(MAX_JSON_STRING_UNWRAP_DEPTH)).toBe(true);
    expect(MAX_JSON_STRING_UNWRAP_DEPTH).toBeGreaterThan(2);
  });

  test("an object wrapped exactly at the bound is redacted and re-encoded", () => {
    const secret = "hunter2-at-bound";
    const input = {
      body: encode({ password: secret }, MAX_JSON_STRING_UNWRAP_DEPTH),
    };

    const out = deepRedactSecrets(input) as { body: string };

    expect(JSON.stringify(out)).not.toContain(secret);
    expect(decode(out.body, MAX_JSON_STRING_UNWRAP_DEPTH)).toEqual({
      password: REDACTED,
    });
  });

  test("an object wrapped one level past the bound is replaced whole", () => {
    const secret = "hunter2-past-bound";
    const input = {
      body: encode({ password: secret }, MAX_JSON_STRING_UNWRAP_DEPTH + 1),
      other: "kept",
    };

    const out = deepRedactSecrets(input) as Record<string, unknown>;

    expect(out.body).toBe(REDACTED);
    expect(out.other).toBe("kept");
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  test("an array wrapped far past the bound is replaced whole", () => {
    const secret = "hunter2-far-past-bound";
    const out = deepRedactSecrets({
      body: encode([{ token: secret }], MAX_JSON_STRING_UNWRAP_DEPTH + 10),
    }) as Record<string, unknown>;

    expect(out.body).toBe(REDACTED);
  });

  test("a string literal wrapped past the bound with no secret is still replaced (fail closed)", () => {
    const out = deepRedactSecrets({
      body: encode("plain text", MAX_JSON_STRING_UNWRAP_DEPTH + 1),
    }) as Record<string, unknown>;

    expect(out.body).toBe(REDACTED);
  });
});

describe("deepRedactSecrets — values that are left unchanged (CIT-746)", () => {
  test.each([
    ["plain text", "hello world"],
    ["empty string", ""],
    ["a number literal", "42"],
    ["a boolean literal", "true"],
    ["a null literal", "null"],
    ["a one-layer string literal", '"hello"'],
    ["a string literal that holds plain text twice", '"\\"hello\\""'],
    ["broken JSON", '{"password": "x"'],
    ["text that mentions a secret key", "password is hunter2"],
  ])("%s is returned unchanged", (_label, value) => {
    expect(deepRedactSecrets({ v: value })).toEqual({ v: value });
    expect(deepRedactSecrets(value)).toBe(value);
  });

  test("a one-layer JSON object string is still re-serialised compactly", () => {
    const out = deepRedactSecrets({ v: '{ "a" : 1, "password": "p" }' });

    expect(out).toEqual({ v: `{"a":1,"password":"${REDACTED}"}` });
  });

  test("a double-encoded object without a secret key keeps its content", () => {
    const out = deepRedactSecrets({
      v: encode({ a: 1, list: [1, 2] }, 2),
    }) as { v: string };

    expect(decode(out.v, 2)).toEqual({ a: 1, list: [1, 2] });
  });
});

describe("deepRedactSecrets — property: no encoding depth leaks a secret (CIT-746)", () => {
  // Alphanumeric with a fixed prefix: JSON encoding never escapes it, so a
  // substring check on the output is exact at every depth.
  const secretValueArb = fc
    .stringMatching(/^[A-Za-z0-9]{10,24}$/)
    .map((s) => `S3cr3t${s}`);
  const secretKeyArb = fc.constantFrom(...SECRET_FIELD_KEYS, "credentials");
  const depthArb = fc.integer({
    min: 1,
    max: MAX_JSON_STRING_UNWRAP_DEPTH + 6,
  });
  const shapeArb = fc.constantFrom("object", "array", "nested-array");

  const build = (shape: string, key: string, secret: string): unknown => {
    if (shape === "object") return { [key]: secret, safe: "ok" };
    if (shape === "array") return [{ [key]: secret }, { safe: "ok" }];
    return [[{ deeper: { [key]: secret } }]];
  };

  test("the secret value never appears in the output", () => {
    fc.assert(
      fc.property(
        secretKeyArb,
        secretValueArb,
        depthArb,
        shapeArb,
        (key, secret, depth, shape) => {
          const input = { body: encode(build(shape, key, secret), depth) };

          const out = JSON.stringify(deepRedactSecrets(input));

          expect(out).not.toContain(secret);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("the secret value never appears when the encoded string is a top-level value or array item", () => {
    fc.assert(
      fc.property(
        secretKeyArb,
        secretValueArb,
        depthArb,
        (key, secret, depth) => {
          const encoded = encode({ [key]: secret }, depth);

          expect(JSON.stringify(deepRedactSecrets(encoded))).not.toContain(
            secret,
          );
          expect(JSON.stringify(deepRedactSecrets([encoded]))).not.toContain(
            secret,
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  test("within the bound the value stays well-formed at the same depth; past it the value is the marker", () => {
    fc.assert(
      fc.property(
        secretKeyArb,
        secretValueArb,
        depthArb,
        (key, secret, depth) => {
          const out = deepRedactSecrets({
            body: encode({ [key]: secret }, depth),
          }) as { body: string };

          if (depth <= MAX_JSON_STRING_UNWRAP_DEPTH) {
            expect(decode(out.body, depth)).toEqual({ [key]: REDACTED });
          } else {
            expect(out.body).toBe(REDACTED);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("deepRedactSecrets — hostile input never throws and fails closed (CIT-746)", () => {
  const SECRET = "S3cr3tHostileValue";

  /** `open` repeated n times, then the core, then `close` repeated n times. */
  const wrap = (open: string, core: string, close: string, n: number) =>
    open.repeat(n) + core + close.repeat(n);

  /** A native object nested n levels deep under key "a", built iteratively. */
  const nativeNest = (n: number, leaf: unknown): unknown => {
    let node: unknown = leaf;
    for (let i = 0; i < n; i++) node = { a: node };
    return node;
  };

  /** A native array nested n levels deep, built iteratively. */
  const nativeArrayNest = (n: number, leaf: unknown): unknown => {
    let node: unknown = leaf;
    for (let i = 0; i < n; i++) node = [node];
    return node;
  };

  const core = `{"password":"${SECRET}"}`;

  test.each([
    ["3000-deep array string", wrap("[", core, "]", 3000)],
    ["100000-deep array string", wrap("[", core, "]", 100000)],
    ["100000-deep object string", wrap('{"a":', core, "}", 100000)],
    [
      "100000-deep array string encoded twice",
      JSON.stringify(JSON.stringify(wrap("[", core, "]", 100000))),
    ],
    [
      "100000-deep object string encoded twice",
      JSON.stringify(JSON.stringify(wrap('{"a":', core, "}", 100000))),
    ],
  ])("%s does not throw and does not leak", (_label, value) => {
    let out: unknown;
    expect(() => {
      out = deepRedactSecrets({ body: value });
    }).not.toThrow();

    const text = JSON.stringify(out);
    expect(text).not.toContain(SECRET);
    expect(text).toContain(REDACTED);
  });

  test("a 100000-deep array string passed as a top-level value does not leak", () => {
    const out = deepRedactSecrets(wrap("[", core, "]", 100000)) as string;

    expect(out).not.toContain(SECRET);
    expect(out).toContain(REDACTED);
  });

  test("a natively nested object 100000 deep does not throw and does not leak a leaf", () => {
    const input = nativeNest(100000, SECRET);
    let out: unknown;
    expect(() => {
      out = deepRedactSecrets(input);
    }).not.toThrow();

    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(JSON.stringify(out)).toContain(REDACTED);
  });

  test("a natively nested array 100000 deep does not throw and does not leak a leaf", () => {
    const input = nativeArrayNest(100000, SECRET);
    let out: unknown;
    expect(() => {
      out = deepRedactSecrets(input);
    }).not.toThrow();

    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(JSON.stringify(out)).toContain(REDACTED);
  });

  test("a leaf nested far deeper than any real event is replaced, not logged", () => {
    const out = deepRedactSecrets(nativeNest(200, SECRET));

    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  test("a realistic event nested a few levels deep is left intact", () => {
    const input = nativeNest(10, "visible");

    expect(deepRedactSecrets(input)).toEqual(input);
  });

  test("a 5 MB encoded string finishes and redacts the secret", () => {
    const filler = Array.from(
      { length: 50000 },
      (_, i) => `"k${i}":"${"x".repeat(80)}"`,
    ).join(",");
    const big = JSON.stringify(
      JSON.stringify({ filler: `{${filler}}`, password: SECRET }),
    );
    expect(big.length).toBeGreaterThan(4_000_000);

    const out = deepRedactSecrets({ body: big });

    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  test("a value whose property getter throws is replaced instead of throwing", () => {
    const hostile = {
      get boom(): string {
        throw new Error("getter failed");
      },
    };
    let out: unknown;
    expect(() => {
      out = deepRedactSecrets({ nested: hostile });
    }).not.toThrow();

    expect(out).toBe(REDACTED);
  });
});
