/**
 * CIT-657 PR 5: the five Lambdas below call the project access helpers and get
 * neither ROLE_GATE_PARAMETER nor the SSM grant (test/handler-env-contract
 * .guard.test.ts, PER_HANDLER_OPTIONAL). That is sound only while every call
 * they make passes the literal "read": a platform admin's READ never reads the
 * role-gate mode, a WRITE does. This guard proves it from the source, so a
 * "write" call added to one of these files fails here and must be wired with
 * the environment variable and the grant first.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const READ_ONLY_HANDLERS = [
  "document-resolver.ts",
  "assessment-progress-resolver.ts",
  "design-progress-subscription-authorizer.ts",
  "project-subscription-authorizer.ts",
  "generate-report-url.ts",
];

const HELPERS: Record<string, number> = {
  // helper name -> index of its `access` argument
  assertProjectAccess: 3,
  assertProjectOrgAccess: 2,
};

interface Call {
  helper: string;
  access: string | undefined;
}

function callsIn(source: string): Call[] {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.ES2022, true);
  const found: Call[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text in HELPERS
    ) {
      const helper = node.expression.text;
      const arg = node.arguments[HELPERS[helper]];
      found.push({
        helper,
        access: arg && ts.isStringLiteralLike(arg) ? arg.text : arg?.getText(),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("project helper callers that get no role-gate wiring only read", () => {
  test.each(READ_ONLY_HANDLERS)(
    '%s calls the helpers only with the literal "read"',
    (file) => {
      const source = fs.readFileSync(
        path.join(__dirname, "../src/lambda", file),
        "utf8",
      );
      const calls = callsIn(source);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.filter((c) => c.access !== "read")).toEqual([]);
    },
  );

  test("negative control: a write call and a variable access are reported", () => {
    const calls = callsIn(
      [
        'await assertProjectAccess(id, u, e, "write");',
        "await assertProjectAccess(id, u, e, access);",
        "await assertProjectOrgAccess(id, e);",
        'await assertProjectOrgAccess(id, e, "read");',
      ].join("\n"),
    );
    expect(calls.filter((c) => c.access !== "read")).toHaveLength(3);
  });
});
