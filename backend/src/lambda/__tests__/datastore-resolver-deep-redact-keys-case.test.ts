/**
 * deepRedactSecrets matches secret keys without regard to case (CIT-747):
 * `Password`, `APIKEY` and `Credentials` are as secret as `password`.
 */
import * as fc from "fast-check";
import { deepRedactSecrets } from "../datastore-resolver";

const REDACTED = "[REDACTED]";

describe("deepRedactSecrets — key matching ignores case (CIT-747)", () => {
  test.each([
    "Password",
    "PASSWORD",
    "APIKEY",
    "ApiKey",
    "Credentials",
    "TOKEN",
  ])("redacts the value under %s", (key) => {
    const out = deepRedactSecrets({ a: { [key]: "hunter2-case" } });
    expect(JSON.stringify(out)).not.toContain("hunter2-case");
    expect(out).toEqual({ a: { [key]: REDACTED } });
  });

  test("redacts a mixed-case key inside a JSON-encoded string", () => {
    const out = deepRedactSecrets({
      body: JSON.stringify(JSON.stringify({ MasterPassword: "hunter2-enc" })),
    });
    expect(JSON.stringify(out)).not.toContain("hunter2-enc");
  });

  test("leaves keys that only contain a secret word alone", () => {
    expect(
      deepRedactSecrets({ tokenCount: 3, passwordPolicy: "strict" }),
    ).toEqual({ tokenCount: 3, passwordPolicy: "strict" });
  });

  test("property: any casing of a secret key is redacted", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("password", "apikey", "token", "credentials"),
        fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
        (base, flips) => {
          const key = [...base]
            .map((c, i) => (flips[i] ? c.toUpperCase() : c))
            .join("");
          expect(deepRedactSecrets({ [key]: "hunter2-prop" })).toEqual({
            [key]: REDACTED,
          });
        },
      ),
    );
  });
});
