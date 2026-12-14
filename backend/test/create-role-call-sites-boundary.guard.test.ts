/**
 * CIT-557: every place the platform creates an IAM role at runtime passes a
 * permissions boundary.
 *
 * The scan parses each non-test TypeScript source under src/ and scripts/ and
 * finds `new CreateRoleCommand({...})` and `.createRole({...})` call sites. A
 * call whose argument is not an object literal with a `PermissionsBoundary`
 * property fails: the scan cannot see through a variable, so a role created
 * that way must be restructured to name the property where it is written.
 *
 * The minting grants (the other half of the control) are checked against the
 * synthesised stacks in minting-grants-permissions-boundary.guard.test.ts.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

interface CallSite {
  readonly file: string;
  readonly line: number;
  readonly kind: string;
  readonly passesBoundary: boolean;
}

function propertyName(prop: ts.ObjectLiteralElementLike): string | undefined {
  if (
    ts.isPropertyAssignment(prop) ||
    ts.isShorthandPropertyAssignment(prop) ||
    ts.isMethodDeclaration(prop)
  ) {
    const name = prop.name;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  }
  return undefined;
}

/** Every role-creating call in a source text, and whether it names PermissionsBoundary. */
function findCreateRoleCalls(fileName: string, sourceText: string): CallSite[] {
  const source = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const sites: CallSite[] = [];

  const record = (
    node: ts.Node,
    kind: string,
    arg: ts.Expression | undefined,
  ) => {
    const passesBoundary =
      arg !== undefined &&
      ts.isObjectLiteralExpression(arg) &&
      arg.properties.some((p) => propertyName(p) === "PermissionsBoundary");
    sites.push({
      file: fileName,
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      kind,
      passesBoundary,
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (name === "CreateRoleCommand") {
        record(node, "new CreateRoleCommand", node.arguments?.[0]);
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "createRole"
    ) {
      record(node, ".createRole()", node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "__tests__" ||
      entry.name === "node_modules" ||
      entry.name === "test" ||
      entry.name === "fixtures"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(full));
    else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".d.ts") &&
      !/\.(test|spec)\.ts$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("CIT-557 the role-creation scan sees what it should", () => {
  test("flags a CreateRoleCommand without PermissionsBoundary", () => {
    const sites = findCreateRoleCalls(
      "x.ts",
      `new CreateRoleCommand({ RoleName: "r", AssumeRolePolicyDocument: "{}" });`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].passesBoundary).toBe(false);
  });

  test("accepts a CreateRoleCommand that names PermissionsBoundary, written or shorthand", () => {
    const written = findCreateRoleCalls(
      "x.ts",
      `new CreateRoleCommand({ RoleName: "r", PermissionsBoundary: arn });`,
    );
    const shorthand = findCreateRoleCalls(
      "x.ts",
      `const PermissionsBoundary = arn;\nnew CreateRoleCommand({ RoleName: "r", PermissionsBoundary });`,
    );
    expect(written.map((s) => s.passesBoundary)).toEqual([true]);
    expect(shorthand.map((s) => s.passesBoundary)).toEqual([true]);
  });

  test("flags a call whose argument is a variable: the scan cannot see through it", () => {
    const sites = findCreateRoleCalls(
      "x.ts",
      `const input = { PermissionsBoundary: arn };\nnew CreateRoleCommand(input);`,
    );
    expect(sites.map((s) => s.passesBoundary)).toEqual([false]);
  });

  test("flags the aggregated-client form and a namespaced command", () => {
    const sites = findCreateRoleCalls(
      "x.ts",
      `iam.createRole({ RoleName: "r" });\nnew iamSdk.CreateRoleCommand({ RoleName: "r" });`,
    );
    expect(sites.map((s) => [s.kind, s.passesBoundary])).toEqual([
      [".createRole()", false],
      ["new CreateRoleCommand", false],
    ]);
  });

  test("a property named PermissionsBoundary in a nested object does not count", () => {
    const sites = findCreateRoleCalls(
      "x.ts",
      `new CreateRoleCommand({ RoleName: "r", Tags: [{ PermissionsBoundary: "x" }] });`,
    );
    expect(sites.map((s) => s.passesBoundary)).toEqual([false]);
  });

  test("ignores other commands", () => {
    expect(
      findCreateRoleCalls(
        "x.ts",
        `new PutRolePolicyCommand({ RoleName: "r" });\nnew CreatePolicyCommand({});`,
      ),
    ).toEqual([]);
  });
});

describe("CIT-557 every runtime role creation passes a permissions boundary", () => {
  const backend = path.resolve(__dirname, "..");
  const files = [
    ...sources(path.join(backend, "src")),
    ...sources(path.join(backend, "scripts")),
  ];
  const sites = files.flatMap((file) =>
    findCreateRoleCalls(file, fs.readFileSync(file, "utf8")),
  );

  test("the scan finds the two production call sites", () => {
    const where = sites.map((s) => path.relative(backend, s.file)).sort();
    expect(where).toEqual([
      "src/lambda/adapters/knowledge-base-adapter.ts",
      "src/utils/policy-manager.ts",
    ]);
  });

  test("each call site names PermissionsBoundary in its input", () => {
    const missing = sites
      .filter((s) => !s.passesBoundary)
      .map((s) => `${path.relative(backend, s.file)}:${s.line} (${s.kind})`);
    expect(missing).toEqual([]);
  });

  test("the only callers of PolicyManager.ensureRole are the three known Lambdas, the integration-role helper (CIT-782), the import-invoke-role helper (CIT-218) and the operator scripts", () => {
    const callers = files
      .filter((f) => /\.ensureRole\(/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(backend, f))
      .sort();
    expect(callers).toEqual(
      [
        // Makes the read-only twin roles of existing stores (CIT-787); it
        // needs PERMISSIONS_BOUNDARY_ARN_DATASTORE with --apply, like the
        // two scripts below.
        "scripts/backfill-datastore-read-twins.ts",
        "scripts/migrate-datastore-roles.ts",
        "scripts/resync-datastore-roles.ts",
        "src/lambda/agent-credential-vender.ts",
        "src/lambda/app-publish-handler.ts",
        "src/lambda/datastore-resolver.ts",
        // The import resolver mints the per-import invoke roles through this
        // helper (CIT-218).
        "src/utils/import-invoke-role.ts",
        // The integration resolver mints through this helper (CIT-782).
        "src/utils/integration-role.ts",
      ].sort(),
    );
  });
});
