/**
 * sanitizeBundle redacts secrets inside JSON-encoded string values at any
 * encoding depth up to the unwrap bound and fails closed beyond it (CIT-747).
 * Which keys and patterns count as secret is unchanged: the walk is still
 * key-blind, and the value patterns come from secret-patterns.ts.
 */
import * as fc from "fast-check";
import { assertBundleSecretFree, sanitizeBundle } from "../replay-sanitize";
import { MAX_JSON_STRING_UNWRAP_DEPTH } from "../../../utils/redact-json-string";
import { scanForSecrets } from "../../../utils/secret-patterns";
import { githubToken } from "../../../utils/__tests__/secret-fixture-helper";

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

describe("sanitizeBundle — JSON-encoded string values (CIT-747)", () => {
  test.each([1, 2, 3])(
    "redacts a key-anchored secret inside a string encoded %i time(s)",
    (times) => {
      const secret = "hunter2abc-replay";
      const bundle = { step: { payload: encode({ password: secret }, times) } };
      const out = sanitizeBundle(bundle);
      expect(JSON.stringify(out)).not.toContain(secret);
      // The bundle goes on to the publication gate; it must pass.
      expect(() => assertBundleSecretFree(out)).not.toThrow();
    },
  );

  test("redacts a token pattern inside a double-encoded string and keeps its shape", () => {
    const token = githubToken();
    const out = sanitizeBundle({ p: encode({ note: token, n: 1 }, 2) }) as {
      p: string;
    };
    expect(JSON.stringify(out)).not.toContain(token);
    expect(decode(out.p, 2)).toEqual({ note: "[REDACTED:github-token]", n: 1 });
  });

  test("keeps harmless content of an encoded string", () => {
    const out = sanitizeBundle({
      p: encode({ status: "ok", count: 3 }, 2),
    }) as {
      p: string;
    };
    expect(decode(out.p, 2)).toEqual({ status: "ok", count: 3 });
  });

  test("leaves plain strings, quoted text and scalar literals as before", () => {
    expect(
      sanitizeBundle({
        a: "just text",
        b: JSON.stringify("quoted text"),
        c: "123",
        d: "true",
      }),
    ).toEqual({
      a: "just text",
      b: JSON.stringify("quoted text"),
      c: "123",
      d: "true",
    });
  });

  test("replaces a string wrapped beyond the unwrap bound", () => {
    const secret = "hunter2abc-replay-deep";
    const out = sanitizeBundle({
      p: encode({ password: secret }, MAX_JSON_STRING_UNWRAP_DEPTH + 3),
    });
    expect(out).toEqual({ p: "[REDACTED:json-string]" });
  });

  test("is idempotent on encoded strings", () => {
    const once = sanitizeBundle({
      p: encode({ password: "hunter2abc-idem" }, 2),
    });
    expect(sanitizeBundle(once)).toEqual(once);
  });

  test("hostile input never throws", () => {
    let nested: unknown = "leaf";
    for (let i = 0; i < 20_000; i++) nested = [nested];
    const deepString = "[".repeat(100_000) + "]".repeat(100_000);
    for (const bundle of [nested, { s: deepString }, { s: "\\".repeat(1e6) }]) {
      expect(() => sanitizeBundle(bundle)).not.toThrow();
    }
  });

  test("property: no encoding depth up to the bound lets the secret through", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: MAX_JSON_STRING_UNWRAP_DEPTH + 4 }),
        fc.stringMatching(/^[a-z0-9]{10,20}$/),
        (times, secret) => {
          const out = sanitizeBundle({
            a: [encode({ x: { password: secret } }, times)],
          });
          const text = JSON.stringify(out);
          expect(text).not.toContain(secret);
          expect(scanForSecrets(text)).toEqual([]);
          if (times > MAX_JSON_STRING_UNWRAP_DEPTH) {
            expect(out).toEqual({ a: ["[REDACTED:json-string]"] });
          }
        },
      ),
    );
  });
});
