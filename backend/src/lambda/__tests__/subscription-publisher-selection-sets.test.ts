/**
 * Guard: an AppSync enhanced subscription filter (setSubscriptionFilter in
 * the Subscription.onChatter / Subscription.onFabricationEvent response
 * templates) can only see fields that are in the mutation's result. Each
 * publisher below must therefore select `orgId` in its publish mutation, and
 * the schema type it returns must declare `orgId`. Dropping `orgId` from a
 * selection set silently empties the org filter's input.
 */
import * as fs from "fs";
import * as path from "path";
import {
  parse,
  Kind,
  type DefinitionNode,
  type FieldNode,
  type OperationDefinitionNode,
  type ObjectTypeDefinitionNode,
} from "graphql";
import { publishChatterMutation } from "../chatter-publisher";
import { publishFabricationEventMutation } from "../fabrication-event-handler";

const SCHEMA = parse(
  fs.readFileSync(path.join(__dirname, "../../schema/schema.graphql"), "utf8"),
);

function selectedFields(
  mutationSource: string,
  mutationField: string,
): string[] {
  const doc = parse(mutationSource);
  const op = doc.definitions.find(
    (d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION,
  );
  if (!op) throw new Error("no operation in mutation source");
  const root = op.selectionSet.selections.find(
    (s): s is FieldNode =>
      s.kind === Kind.FIELD && s.name.value === mutationField,
  );
  if (!root?.selectionSet) {
    throw new Error(`${mutationField} has no selection set`);
  }
  return root.selectionSet.selections
    .filter((s): s is FieldNode => s.kind === Kind.FIELD)
    .map((s) => s.name.value);
}

function typeFieldNames(typeName: string): string[] {
  const def = SCHEMA.definitions.find(
    (d: DefinitionNode): d is ObjectTypeDefinitionNode =>
      d.kind === Kind.OBJECT_TYPE_DEFINITION && d.name.value === typeName,
  );
  if (!def) throw new Error(`type ${typeName} not in schema`);
  return (def.fields ?? []).map((f) => f.name.value);
}

describe.each([
  {
    name: "chatter-publisher",
    source: publishChatterMutation,
    mutation: "publishChatter",
    returnType: "AgentChatterMessage",
  },
  {
    name: "fabrication-event-handler",
    source: publishFabricationEventMutation,
    mutation: "publishFabricationEvent",
    returnType: "FabricationEvent",
  },
])(
  "$name publish mutation selection set",
  ({ source, mutation, returnType }) => {
    test(`${mutation} selects orgId so the subscription's enhanced org filter can see it`, () => {
      expect(selectedFields(source, mutation)).toContain("orgId");
    });

    test(`${returnType} declares orgId in the schema`, () => {
      expect(typeFieldNames(returnType)).toContain("orgId");
    });

    test("the selection helper reports a missing field (negative control)", () => {
      const withoutOrg = source.replace(/\n\s*orgId\b/, "");
      expect(withoutOrg).not.toEqual(source);
      expect(selectedFields(withoutOrg, mutation)).not.toContain("orgId");
    });
  },
);

test("Subscription.onChatter and onFabricationEvent take the orgId argument the filter reads", () => {
  const sub = SCHEMA.definitions.find(
    (d): d is ObjectTypeDefinitionNode =>
      d.kind === Kind.OBJECT_TYPE_DEFINITION && d.name.value === "Subscription",
  );
  for (const field of ["onChatter", "onFabricationEvent"]) {
    const f = sub?.fields?.find((x) => x.name.value === field);
    expect(f?.arguments?.map((a) => a.name.value)).toContain("orgId");
  }
});
