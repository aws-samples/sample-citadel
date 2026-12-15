/**
 * CIT-776: `redactInvocationSecretRefFromConfig` removes `invocation.auth.secretRef`
 * (the ARN of a stored invocation secret) from a record's config JSON string
 * and leaves everything else, including a non-JSON string, byte-identical.
 */
import { redactInvocationSecretRefFromConfig } from "../invocation-redact";

const REF =
  "arn:aws:secretsmanager:us-east-1:111122223333:secret:/citadel/agents/org-a/abc-AbCdEf";

describe("redactInvocationSecretRefFromConfig", () => {
  it("removes auth.secretRef and keeps the other auth fields", () => {
    const input = JSON.stringify({
      name: "a",
      invocation: {
        protocol: "MCP",
        auth: { mode: "BEARER", secretRef: REF, header: "x-h" },
      },
    });

    const out = JSON.parse(redactInvocationSecretRefFromConfig(input));

    expect(out.invocation.auth).toEqual({ mode: "BEARER", header: "x-h" });
    expect(out.name).toBe("a");
  });

  it("returns the same string when there is no secretRef", () => {
    const input = JSON.stringify({
      invocation: { auth: { mode: "NONE" } },
    });
    expect(redactInvocationSecretRefFromConfig(input)).toBe(input);
  });

  it("returns the same string when there is no invocation block", () => {
    const input = JSON.stringify({ name: "a", secretRef: REF });
    expect(redactInvocationSecretRefFromConfig(input)).toBe(input);
  });

  it("returns non-JSON, empty and undefined input unchanged", () => {
    expect(redactInvocationSecretRefFromConfig("plain text")).toBe(
      "plain text",
    );
    expect(redactInvocationSecretRefFromConfig("")).toBe("");
    expect(redactInvocationSecretRefFromConfig(undefined)).toBeUndefined();
  });

  it("returns a JSON array or scalar unchanged", () => {
    expect(redactInvocationSecretRefFromConfig("[1,2]")).toBe("[1,2]");
    expect(redactInvocationSecretRefFromConfig('"x"')).toBe('"x"');
  });
});
