/**
 * redactAuth redacts secrets inside JSON-encoded string values (CIT-748), at
 * any encoding depth up to the shared unwrap bound, and fails closed beyond it.
 */
import * as fc from "fast-check";
import { redactAuth, redactingLogger } from "../redact-auth";
import { MAX_JSON_STRING_UNWRAP_DEPTH } from "../redact-json-string";

const encode = (value: unknown, times: number): string => {
  let out: unknown = value;
  for (let i = 0; i < times; i++) out = JSON.stringify(out);
  return out as string;
};

const decode = (text: string, times: number): unknown => {
  let out: unknown = text;
  for (let i = 0; i < times; i++) out = JSON.parse(out as string);
  return out;
};

describe("redactAuth — JSON-encoded string values (CIT-748)", () => {
  test("redacts a secret key inside a single-encoded string", () => {
    const out = redactAuth({
      body: encode({ password: "hunter2-auth-1", ok: "yes" }, 1),
    });
    expect(JSON.stringify(out)).not.toContain("hunter2-auth-1");
    expect(decode(out.body, 1)).toEqual({ password: "[REDACTED]", ok: "yes" });
  });

  test("redacts a secret key inside a double-encoded string", () => {
    const out = redactAuth({
      body: encode({ token: "tok-double-2", ok: "yes" }, 2),
    });
    expect(JSON.stringify(out)).not.toContain("tok-double-2");
    expect(decode(out.body, 2)).toEqual({ token: "[REDACTED]", ok: "yes" });
  });

  test("redacts a secret nested in an array inside an encoded string", () => {
    const out = redactAuth({
      body: encode([{ headers: { authorization: "Basic abc-secret-3" } }], 1),
    });
    expect(JSON.stringify(out)).not.toContain("abc-secret-3");
  });

  test("redacts a JWT inside a value of an encoded string", () => {
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhYmMxMjMifQ.c2lnbmF0dXJlLXZhbHVl";
    const out = redactAuth({ body: encode({ note: `see ${jwt}` }, 2) });
    expect(JSON.stringify(out)).not.toContain("eyJzdWIiOiJhYmMxMjMifQ");
  });

  test("redacts an encoded string inside nested objects and arrays", () => {
    const out = redactAuth({
      a: { b: [{ c: encode({ secret: "deep-secret-4" }, 1) }] },
    });
    expect(JSON.stringify(out)).not.toContain("deep-secret-4");
  });

  test("redacts an encoded string passed to the redacting logger", () => {
    const spy = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      redactingLogger.info("event", {
        body: encode({ password: "logger-pass-5" }, 2),
      });
      expect(JSON.stringify(spy.mock.calls)).not.toContain("logger-pass-5");
    } finally {
      spy.mockRestore();
    }
  });

  test("redacts at exactly the unwrap bound", () => {
    const out = redactAuth({
      body: encode({ password: "bound-pass-6" }, MAX_JSON_STRING_UNWRAP_DEPTH),
    });
    expect(JSON.stringify(out)).not.toContain("bound-pass-6");
    expect(decode(out.body, MAX_JSON_STRING_UNWRAP_DEPTH)).toEqual({
      password: "[REDACTED]",
    });
  });

  test("replaces a value wrapped beyond the bound", () => {
    const out = redactAuth({
      body: encode(
        { password: "beyond-pass-7" },
        MAX_JSON_STRING_UNWRAP_DEPTH + 1,
      ),
    });
    expect(JSON.stringify(out)).not.toContain("beyond-pass-7");
    expect(out.body).toBe("[REDACTED]");
  });

  test("leaves plain strings unchanged", () => {
    const input = {
      a: "hello world",
      b: "123",
      c: "true",
      d: "null",
      e: '"just a quoted string"',
      f: "{not json",
    };
    expect(redactAuth(input)).toEqual(input);
  });

  test("never throws on hostile strings", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        expect(() => redactAuth({ s })).not.toThrow();
      }),
      { numRuns: 200 },
    );
    const deep = "[".repeat(100000) + "]".repeat(100000);
    expect(() => redactAuth({ deep })).not.toThrow();
    const wide = encode({ a: "x".repeat(100000), password: "wide-8" }, 3);
    expect(JSON.stringify(redactAuth({ wide }))).not.toContain("wide-8");
  });

  test("no encoding depth lets a secret value through", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: MAX_JSON_STRING_UNWRAP_DEPTH + 4 }),
        fc.stringMatching(/^[a-z0-9]{12,20}$/),
        (extra, secret) => {
          const out = redactAuth({
            body: encode({ password: secret }, extra + 1),
          });
          expect(JSON.stringify(out)).not.toContain(secret);
        },
      ),
      { numRuns: 100 },
    );
  });
});
