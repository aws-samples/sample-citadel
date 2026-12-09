/**
 * Shared unwrap-and-redact helper for log and package sanitisers (CIT-746,
 * CIT-747).
 */
import * as fc from "fast-check";
import {
  MAX_JSON_STRING_UNWRAP_DEPTH,
  redactJsonEncodedString,
  type ContainerRedactor,
} from "../redact-json-string";

const MARKER = "[TEST-MARKER]";

/** Replaces the value of every `password` key at any depth. */
const redactPassword: ContainerRedactor = (container) => {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).map(([k, val]) => [
          k,
          k === "password" ? MARKER : walk(val),
        ]),
      );
    }
    return v;
  };
  return walk(container);
};

const encode = (value: unknown, times: number): string => {
  let out: unknown = value;
  for (let i = 0; i < times; i++) out = JSON.stringify(out);
  return out as string;
};

const decode = (value: string, times: number): unknown => {
  let out: unknown = value;
  for (let i = 0; i < times; i++) out = JSON.parse(out as string);
  return out;
};

const run = (text: string, depth = 0) =>
  redactJsonEncodedString(text, depth, redactPassword, MARKER);

describe("redactJsonEncodedString", () => {
  test("redacts a single-encoded object and keeps it parseable", () => {
    const out = run(encode({ password: "hunter2-one", ok: 1 }, 1));
    expect(out).not.toContain("hunter2-one");
    expect(decode(out as string, 1)).toEqual({ password: MARKER, ok: 1 });
  });

  test("redacts a double-encoded object and keeps the encoding depth", () => {
    const out = run(encode({ password: "hunter2-two" }, 2));
    expect(out).not.toContain("hunter2-two");
    expect(decode(out as string, 2)).toEqual({ password: MARKER });
  });

  test("passes the container one level deeper than the string", () => {
    const seen: number[] = [];
    redactJsonEncodedString(
      encode({ a: 1 }, 3),
      5,
      (c, d) => {
        seen.push(d);
        return c;
      },
      MARKER,
    );
    expect(seen).toEqual([6]);
  });

  test.each([
    ["plain text", "just some words"],
    ["empty string", ""],
    ["number literal", "12345"],
    ["boolean literal", "true"],
    ["null literal", "null"],
    ["quoted plain text", JSON.stringify("hello")],
    ["broken JSON", '{"password": "x"'],
  ])("returns undefined for %s", (_name, text) => {
    expect(run(text)).toBeUndefined();
  });

  test("replaces a value still wrapped after the unwrap bound", () => {
    const text = encode({ password: "hunter2-deep" }, 12);
    expect(run(text)).toBe(MARKER);
  });

  test("returns the marker when the container redactor throws", () => {
    const out = redactJsonEncodedString(
      encode({ a: 1 }, 1),
      0,
      () => {
        throw new Error("boom");
      },
      MARKER,
    );
    expect(out).toBe(MARKER);
  });

  test("returns the marker when the redactor result cannot be encoded", () => {
    const out = redactJsonEncodedString(
      encode({ a: 1 }, 1),
      0,
      () => undefined,
      MARKER,
    );
    expect(out).toBe(MARKER);
  });

  test("never throws on deeply nested or very long input", () => {
    const deep = "[".repeat(100_000) + "]".repeat(100_000);
    const long = JSON.stringify({ password: "x".repeat(2_000_000) });
    const lone = "\\".repeat(1_000_000);
    for (const text of [deep, long, lone, '"'.repeat(5000)]) {
      expect(() => run(text)).not.toThrow();
    }
  });

  test("property: no encoding depth up to the bound lets the secret through", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: MAX_JSON_STRING_UNWRAP_DEPTH }),
        fc.stringMatching(/^[A-Za-z0-9]{8,24}$/),
        (times, secret) => {
          const out = run(encode({ x: [{ password: secret }] }, times));
          expect(out).not.toContain(secret);
          expect(decode(out as string, times)).toEqual({
            x: [{ password: MARKER }],
          });
        },
      ),
    );
  });

  test("property: beyond the bound the whole value is replaced", () => {
    fc.assert(
      fc.property(
        fc.integer({
          min: MAX_JSON_STRING_UNWRAP_DEPTH + 1,
          max: MAX_JSON_STRING_UNWRAP_DEPTH + 6,
        }),
        fc.stringMatching(/^[A-Za-z0-9]{8,24}$/),
        (times, secret) => {
          expect(run(encode({ password: secret }, times))).toBe(MARKER);
        },
      ),
    );
  });

  test("property: any string input returns a string, undefined or the marker without throwing", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (text) => {
        const out = run(text);
        expect(out === undefined || typeof out === "string").toBe(true);
      }),
    );
  });
});
