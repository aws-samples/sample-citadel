import { redactAuth, redactingLogger } from "../redact-auth";

function dig(value: unknown, ...keys: string[]): unknown {
  let cur: unknown = value;
  for (const k of keys) cur = (cur as Record<string, unknown>)[k];
  return cur;
}

const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhYmMxMjMifQ.c2lnbmF0dXJlLXZhbHVl";

describe("redactAuth", () => {
  test("masks authorization, idToken, accessToken and jwt fields", () => {
    const out = redactAuth({
      request: { headers: { authorization: `Bearer ${JWT}`, host: "x" } },
      idToken: JWT,
      accessToken: JWT,
      jwt: JWT,
    });
    expect(dig(out, "request", "headers", "authorization")).toBe("[REDACTED]");
    expect(dig(out, "request", "headers", "host")).toBe("x");
    expect(dig(out, "idToken")).toBe("[REDACTED]");
    expect(dig(out, "accessToken")).toBe("[REDACTED]");
    expect(dig(out, "jwt")).toBe("[REDACTED]");
  });

  test("matches key names case-insensitively and ignoring separators", () => {
    const out = redactAuth({ Authorization: "a", id_token: "b" });
    expect(dig(out, "Authorization")).toBe("[REDACTED]");
    expect(dig(out, "id_token")).toBe("[REDACTED]");
  });

  test("masks externalId in camel, snake and kebab variants", () => {
    const out = redactAuth({
      externalId: "abc",
      external_id: "def",
      "external-id": "ghi",
      ExternalId: "jkl",
      nested: { list: [{ externalId: "mno" }] },
    });
    expect(dig(out, "externalId")).toBe("[REDACTED]");
    expect(dig(out, "external_id")).toBe("[REDACTED]");
    expect(dig(out, "external-id")).toBe("[REDACTED]");
    expect(dig(out, "ExternalId")).toBe("[REDACTED]");
    expect(dig(out, "nested", "list", "0", "externalId")).toBe("[REDACTED]");
  });

  test("masks JWT-shaped values under innocuous keys", () => {
    const out = redactAuth({ note: `got ${JWT} here` });
    expect(JSON.stringify(out)).not.toContain(JWT);
  });

  test("does not mutate the input and preserves other fields", () => {
    const input = { arguments: { userId: "u1" }, idToken: JWT };
    const out = redactAuth(input);
    expect(input.idToken).toBe(JWT);
    expect(dig(out, "arguments")).toEqual({ userId: "u1" });
  });

  test("handles arrays, circular references and Error objects", () => {
    const a: Record<string, unknown> = { list: [{ jwt: JWT }] };
    a.self = a;
    const out = redactAuth(a);
    expect(dig(out, "list", "0", "jwt")).toBe("[REDACTED]");
    expect(dig(out, "self")).toBe("[Circular]");
    const err = redactAuth(new Error(`bad ${JWT}`));
    expect(String(dig(err, "message"))).not.toContain(JWT);
  });
});

describe("redactingLogger", () => {
  test("never writes a bearer token to the console", () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    const err = jest.spyOn(console, "error").mockImplementation(() => {});
    redactingLogger.info("Event:", {
      request: { headers: { authorization: `Bearer ${JWT}` } },
    });
    redactingLogger.error(`failed with Bearer ${JWT}`, new Error(JWT));
    const written = JSON.stringify([log.mock.calls, err.mock.calls]);
    expect(written).not.toContain(JWT);
    expect(written).toContain("[REDACTED]");
    log.mockRestore();
    err.mockRestore();
  });
});
