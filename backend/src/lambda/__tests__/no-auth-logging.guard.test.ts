/**
 * Guard: resolver code must not write the caller's credentials to logs.
 *
 * AppSync forwards the bearer token in `event.request.headers.authorization`.
 * A `console.*` call that receives the request headers, an authorization
 * value, or an ID/access token writes a live JWT to CloudWatch. Use `redactingLogger` from
 * ../../utils/redact-auth instead.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const LAMBDA_DIR = path.resolve(__dirname, "..");

const SENSITIVE =
  /request\.headers|\.headers\b|\bauthorization\b|\bidToken\b|\baccessToken\b/i;

export function findLeakyConsoleCalls(
  fileName: string,
  source: string,
): string[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "console" &&
      ["log", "info", "debug", "warn", "error"].includes(
        node.expression.name.text,
      )
    ) {
      const args = node.arguments.map((a) => a.getText(sf)).join(", ");
      if (SENSITIVE.test(args)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        hits.push(`${fileName}:${line + 1}: ${node.getText(sf).slice(0, 80)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "__tests__" || e.name === "node_modules") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listSources(p));
    else if (/\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("no credential logging in lambda sources", () => {
  test("detector flags console calls that pass headers, authorization or tokens", () => {
    const bad = [
      'console.log("h", event.request.headers);',
      'console.log("a", authorization);',
      'console.error("t", idToken);',
    ];
    for (const line of bad) {
      expect(findLeakyConsoleCalls("x.ts", line)).toHaveLength(1);
    }
    expect(
      findLeakyConsoleCalls("x.ts", 'console.log("ok", event.arguments.id);'),
    ).toHaveLength(0);
  });

  test("no lambda source passes credentials to console", () => {
    const hits = listSources(LAMBDA_DIR).flatMap((f) =>
      findLeakyConsoleCalls(
        path.relative(LAMBDA_DIR, f),
        fs.readFileSync(f, "utf8"),
      ),
    );
    expect(hits).toEqual([]);
  });
});
