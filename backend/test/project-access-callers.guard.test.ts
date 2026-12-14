/**
 * CIT-657 PR 8: every caller of `assertProjectAccess` and
 * `assertProjectOrgAccess` passes the literal "content-read" or "write" as its
 * `access`. There is no plain "read" for these helpers: each read caller
 * reaches tenant content (conversations, documents, report links, transcripts,
 * ADRs, execution specifications, interrogation rounds, assessments, program
 * reviews, project event streams), and a platform admin's read of another
 * organisation's content is confined like a write (decisions 1bdd694c P2 B and
 * 67cfcecc P7 B). A variable or an unknown literal would hide the kind from
 * this scan, so it is refused too.
 *
 * Every file with such a call also reads the role-gate mode, so its Lambda
 * must carry ROLE_GATE_PARAMETER, ENVIRONMENT and the SSM grant
 * (test/handler-env-contract.guard.test.ts and the stack tests).
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SRC = path.join(__dirname, "../src");

const HELPERS: Record<string, number> = {
  // helper name -> index of its `access` argument
  assertProjectAccess: 3,
  assertProjectOrgAccess: 2,
};

const ALLOWED = new Set(["content-read", "write"]);

interface Call {
  file: string;
  helper: string;
  access: string | undefined;
}

function callsIn(file: string, source: string): Call[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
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
        file,
        helper,
        access: arg && ts.isStringLiteralLike(arg) ? arg.text : arg?.getText(),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.ts$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function repositoryCalls(): Call[] {
  return sourceFiles(SRC).flatMap((f) =>
    callsIn(path.relative(SRC, f), fs.readFileSync(f, "utf8")),
  );
}

describe("every caller of the project access helpers names a confined access kind", () => {
  const calls = repositoryCalls();

  test("the scan finds the callers", () => {
    expect(calls.length).toBeGreaterThan(30);
  });

  test("no call passes a plain read, a variable or anything but content-read or write", () => {
    const wrong = calls.filter((c) => !ALLOWED.has(c.access ?? ""));
    expect(wrong).toEqual([]);
  });

  test("the read callers named in the plan all pass content-read", () => {
    const contentReaders = [
      "lambda/adr-resolver.ts",
      "lambda/assessment-progress-resolver.ts",
      "lambda/agent-design-assessment-resolver.ts",
      "lambda/conversation-resolver.ts",
      "lambda/design-progress-subscription-authorizer.ts",
      "lambda/document-resolver.ts",
      "lambda/document-upload-resolver.ts",
      "lambda/execspec-resolver.ts",
      "lambda/generate-report-url.ts",
      "lambda/interrogation-round-resolver.ts",
      "lambda/program-review-resolver.ts",
      "lambda/project-subscription-authorizer.ts",
    ];
    for (const file of contentReaders) {
      const own = calls.filter((c) => c.file === file);
      expect(own.some((c) => c.access === "content-read")).toBe(true);
    }
  });

  test("negative control: a plain read, a variable and a missing access are reported", () => {
    const found = callsIn(
      "x.ts",
      [
        'await assertProjectAccess(id, u, e, "read");',
        "await assertProjectAccess(id, u, e, access);",
        "await assertProjectOrgAccess(id, e);",
        'await assertProjectOrgAccess(id, e, "content-read");',
        'await assertProjectOrgAccess(id, e, "write");',
      ].join("\n"),
    );
    expect(found.filter((c) => !ALLOWED.has(c.access ?? ""))).toHaveLength(3);
  });
});
