/**
 * Schema contract for an integration's own description (CIT-846): an optional
 * String on the type, the create input and the update input.
 */
import { readFileSync } from "fs";
import { join } from "path";

function block(kind: "type" | "input", name: string): string {
  const schema = readFileSync(join(__dirname, "..", "schema.graphql"), "utf8");
  const match = schema.match(new RegExp(`${kind} ${name} \\{[^}]*\\}`));
  if (!match) {
    throw new Error(`${kind} ${name} not found in schema.graphql`);
  }
  return match[0];
}

describe("schema.graphql integration description (CIT-846)", () => {
  it.each([
    ["type", "Integration"],
    ["input", "CreateIntegrationInput"],
    ["input", "UpdateIntegrationInput"],
  ] as const)("%s %s has an optional description: String", (kind, name) => {
    const text = block(kind, name);
    expect(text).toMatch(/^\s*description:\s*String\s*$/m);
    expect(text).not.toMatch(/description:\s*String!/);
  });
});
