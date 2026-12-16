/**
 * CIT-850: the schema carries a Project on a Create Worker request, and a
 * Project reports its organisation so the wizard can offer only the caller's
 * organisation's projects.
 */
import * as fs from "fs";
import * as path from "path";
import { parse, print, Kind } from "graphql";
import type { InputObjectTypeDefinitionNode, ObjectTypeDefinitionNode } from "graphql";

const doc = parse(
  fs.readFileSync(path.resolve(__dirname, "../src/schema/schema.graphql"), "utf8"),
);

function fieldsOf(kind: Kind, name: string): Map<string, string> {
  const def = doc.definitions.find(
    (d) =>
      d.kind === kind &&
      (d as InputObjectTypeDefinitionNode | ObjectTypeDefinitionNode).name
        .value === name,
  ) as InputObjectTypeDefinitionNode | ObjectTypeDefinitionNode | undefined;
  expect(def).toBeDefined();
  const out = new Map<string, string>();
  for (const f of def!.fields ?? []) out.set(f.name.value, print(f.type));
  return out;
}

describe("schema: Create Worker project (CIT-850)", () => {
  test("CreateAgentRequestInput has an optional projectId", () => {
    const f = fieldsOf(Kind.INPUT_OBJECT_TYPE_DEFINITION, "CreateAgentRequestInput");
    expect(f.get("projectId")).toBe("String");
  });

  test("CreateToolRequestInput is unchanged: no projectId", () => {
    const f = fieldsOf(Kind.INPUT_OBJECT_TYPE_DEFINITION, "CreateToolRequestInput");
    expect(f.has("projectId")).toBe(false);
  });

  test("Project has an optional organization", () => {
    const f = fieldsOf(Kind.OBJECT_TYPE_DEFINITION, "Project");
    expect(f.get("organization")).toBe("String");
  });
});
