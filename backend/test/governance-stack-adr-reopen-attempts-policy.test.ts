/**
 * governance-stack-adr-reopen-attempts-policy.test.ts — CIT-688.
 *
 * The ADR reopen-attempts table is described as an append-only audit log
 * (backend-stack.ts). The ADR resolver used to hold grantReadWriteData on it,
 * which allowed DeleteItem, BatchWriteItem, Scan and an unrestricted
 * UpdateItem. The resolver only puts a row and then sets authResult and
 * transitionError (adr-resolver.ts), and never reads the table.
 *
 * Invariants under test, on the synthesised policy of the ADR resolver:
 *  - Only dynamodb:PutItem and dynamodb:UpdateItem name the table.
 *  - UpdateItem is limited by dynamodb:Attributes to the key, authResult and
 *    transitionError, and cannot return other attributes.
 *  - The grant covers the table ARN only, not its adr-index GSI.
 */
import { Template } from "aws-cdk-lib/assertions";
import { buildGovernanceStack } from "./helpers/governance-stack-fixture";

type Statement = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};

function toArray<T>(v: T | T[]): T[] {
  return Array.isArray(v) ? v : [v];
}

/** Statements on the ADR resolver role that name the reopen-attempts table. */
function adrResolverAttemptStatements(): Statement[] {
  const { stack } = buildGovernanceStack({ environment: "test" });
  const template = Template.fromStack(stack);

  const fns = template.findResources("AWS::Lambda::Function", {
    Properties: { Handler: "adr-resolver.handler" },
  });
  const fnIds = Object.keys(fns);
  expect(fnIds).toHaveLength(1);
  const roleRef = (
    fns[fnIds[0]].Properties.Role as { "Fn::GetAtt": [string, string] }
  )["Fn::GetAtt"][0];

  const statements: Statement[] = [];
  const policies = template.findResources("AWS::IAM::Policy");
  for (const policy of Object.values(policies)) {
    const roles = (policy.Properties.Roles ?? []) as Array<{ Ref?: string }>;
    if (!roles.some((r) => r.Ref === roleRef)) continue;
    const doc = policy.Properties.PolicyDocument as { Statement: Statement[] };
    for (const s of doc.Statement) {
      if (JSON.stringify(s.Resource).includes("AdrReopenAttempts")) {
        statements.push(s);
      }
    }
  }
  return statements;
}

describe("CIT-688: ADR resolver policy on the reopen-attempts table", () => {
  const statements = adrResolverAttemptStatements();
  const actions = statements.flatMap((s) => toArray(s.Action));

  it("grants exactly PutItem and UpdateItem on the table", () => {
    expect([...new Set(actions)].sort()).toEqual([
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
    ]);
  });

  it.each([
    "dynamodb:DeleteItem",
    "dynamodb:BatchWriteItem",
    "dynamodb:Scan",
    "dynamodb:Query",
    "dynamodb:GetItem",
    "dynamodb:BatchGetItem",
    "dynamodb:*",
  ])("does not grant %s on the table", (action) => {
    expect(actions).not.toContain(action);
  });

  it("limits UpdateItem to the key, authResult and transitionError", () => {
    const update = statements.filter((s) =>
      toArray(s.Action).includes("dynamodb:UpdateItem"),
    );
    expect(update).toHaveLength(1);
    // UpdateItem sits in its own statement, so PutItem is not caught by it.
    expect(toArray(update[0].Action)).toEqual(["dynamodb:UpdateItem"]);
    const cond = update[0].Condition ?? {};
    expect(cond["ForAllValues:StringEquals"]).toEqual({
      "dynamodb:Attributes": ["attemptId", "authResult", "transitionError"],
    });
    expect(cond["StringEqualsIfExists"]).toEqual({
      "dynamodb:ReturnValues": "NONE",
    });
  });

  it("covers the table ARN only, not the adr-index GSI", () => {
    for (const s of statements) {
      expect(JSON.stringify(s.Resource)).not.toMatch(/index/i);
    }
  });

  it("uses plain Allow statements with Action, not NotAction", () => {
    for (const s of statements) {
      expect(s.Effect).toBe("Allow");
      expect(s).not.toHaveProperty("NotAction");
    }
  });
});
