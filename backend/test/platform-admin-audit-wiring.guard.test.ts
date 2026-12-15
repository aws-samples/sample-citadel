/**
 * CIT-657 (PR 2 of 6): every cross-organisation site audits its use.
 *
 * test/fixtures/platform-admin-sites.json classifies the 47 group (c) sites
 * (plan sites 1 to 47). This guard parses backend/src and requires, for each
 * of them, a call of the audit helper (utils/platform-admin-audit.ts) inside
 * the fixture's function, whose Site is `<file name>#<function>` and whose
 * Access agrees with the fixture's access. A site that cannot audit by itself
 * is listed below with the reason; each reason is checked too.
 *
 * It fails, naming the plan site, when
 *   - a group (c) row has no audit call and is not listed as covered elsewhere,
 *   - an audit call names a Site that no group (c) row has, or sits in another
 *     function than the Site names,
 *   - the Access of a call contradicts the fixture (a read-only row audited as
 *     a write or the other way round), or
 *   - the Site of an audit call is not a string literal the guard can read.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

interface FixtureRow {
  readonly file: string;
  readonly function: string;
  readonly group: string;
  readonly access:
    "read" | "content-read" | "write" | "read+write" | "content-read+write";
  readonly planSite?: number;
}

const BACKEND_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(BACKEND_ROOT, "src");
const AUDIT_MODULE = path.join("utils", "platform-admin-audit.ts");

/**
 * Callee name -> fixed access of a local wrapper, or undefined when the access
 * is the third argument. The wrappers read the row for the audit only, in a
 * path that skips the row lookup.
 */
const AUDIT_CALLEES: Record<string, "read" | "write" | undefined> = {
  auditCrossOrg: undefined,
  auditCrossOrgHttp: undefined,
  auditAdminSubscription: "read",
  confineAdminAppWrite: "write",
};

/** Group (c) sites whose own function cannot audit, and why. */
const COVERED_ELSEWHERE: Record<number, { reason: string; check: RegExp }> = {
  1: {
    reason:
      "its admin call is a role check; the organisation bypass is assertRowOrg",
    check: /assertRowOrg\(/,
  },
  4: {
    reason: "its admin call is a role check; callers pass assertRowOrg first",
    check: /assertRowOrg\(/,
  },
  5: {
    reason:
      "its admin call is a role check; the organisation bypass is assertRowOrg",
    check: /assertRowOrg\(/,
  },
  37: {
    reason:
      "builds a Viewer and knows no row; its callers audit the rows they return",
    check: /viewerFromEvent\(/,
  },
};

interface AuditCall {
  readonly file: string;
  readonly enclosing: string;
  readonly callee: string;
  readonly site: string | undefined;
  readonly access: "read" | "content-read" | "write" | undefined;
  readonly accessIsLiteral: boolean;
}

function enclosingFunction(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) {
      return p.name.getText();
    }
    if (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) {
      const parent = p.parent;
      if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) {
        return parent.name.getText();
      }
    }
  }
  return "<top>";
}

export function findAuditCalls(fileName: string, text: string): AuditCall[] {
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const calls: AuditCall[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text in AUDIT_CALLEES
    ) {
      const callee = node.expression.text;
      const fixed = AUDIT_CALLEES[callee];
      const siteArg = node.arguments[1];
      const accessArg = node.arguments[2];
      calls.push({
        file: fileName,
        enclosing: enclosingFunction(node),
        callee,
        site:
          siteArg && ts.isStringLiteralLike(siteArg) ? siteArg.text : undefined,
        access:
          fixed ??
          (accessArg && ts.isStringLiteralLike(accessArg)
            ? (accessArg.text as "read" | "content-read" | "write")
            : undefined),
        accessIsLiteral:
          fixed !== undefined ||
          (!!accessArg && ts.isStringLiteralLike(accessArg)),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

function productionSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...productionSources(full));
    else if (/\.ts$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "fixtures", "platform-admin-sites.json"),
    "utf8",
  ),
) as { sites: FixtureRow[] };

const groupC = fixture.sites.filter((r) => r.group === "c");
const siteKeyOf = (r: FixtureRow): string =>
  `${path.basename(r.file, ".ts")}#${r.function}`;

const allCalls: AuditCall[] = [];
for (const abs of productionSources(SRC_ROOT)) {
  if (abs.endsWith(AUDIT_MODULE)) continue;
  const text = fs.readFileSync(abs, "utf8");
  if (!/auditCrossOrg|auditAdmin/.test(text)) continue;
  allCalls.push(
    ...findAuditCalls(path.relative(path.dirname(BACKEND_ROOT), abs), text),
  );
}

describe("CIT-657 the audit scan sees what it should", () => {
  test("finds a call, its site literal, access and enclosing function", () => {
    const calls = findAuditCalls(
      "backend/src/lambda/x-resolver.ts",
      `export async function listThings(event) {\n  auditCrossOrg(event, "x-resolver#listThings", "read", rows);\n}`,
    );
    expect(calls).toEqual([
      {
        file: "backend/src/lambda/x-resolver.ts",
        enclosing: "listThings",
        callee: "auditCrossOrg",
        site: "x-resolver#listThings",
        access: "read",
        accessIsLiteral: true,
      },
    ]);
  });

  test("a site that is not a literal is reported as undefined", () => {
    const [call] = findAuditCalls(
      "backend/src/lambda/x-resolver.ts",
      `function f(event, site) { auditCrossOrg(event, site, "read", o); }`,
    );
    expect(call.site).toBeUndefined();
  });
});

describe("CIT-657 every group (c) site audits its use", () => {
  test("the fixture still has the 47 group (c) sites, with unique site keys", () => {
    expect(groupC).toHaveLength(47);
    expect(new Set(groupC.map(siteKeyOf)).size).toBe(47);
  });

  test("every audit call names its Site with a literal", () => {
    const unreadable = allCalls
      .filter(
        (c) =>
          c.site === undefined &&
          // the two local wrappers pass their `site` parameter through
          !["auditAdminSubscription", "confineAdminAppWrite"].includes(
            c.enclosing,
          ),
      )
      .map((c) => `${c.file} function ${c.enclosing}`);
    expect(unreadable).toEqual([]);
  });

  test("every audit call is in the function its Site names, on a group (c) row", () => {
    const rows = new Map(groupC.map((r) => [siteKeyOf(r), r]));
    const problems: string[] = [];
    for (const call of allCalls) {
      if (call.site === undefined) continue;
      const row = rows.get(call.site);
      if (!row) {
        problems.push(
          `${call.file} function ${call.enclosing}: Site ${call.site} is not a group (c) row`,
        );
      } else if (
        !call.file.endsWith(row.file.replace(/^backend\//, "")) &&
        !row.file.endsWith(call.file)
      ) {
        problems.push(
          `${call.site}: called from ${call.file}, not ${row.file}`,
        );
      } else if (row.function !== call.enclosing) {
        // A call through a wrapper sits in the site's own function too.
        problems.push(
          `${call.site}: called in function ${call.enclosing}, not ${row.function}`,
        );
      }
    }
    expect(problems).toEqual([]);
  });

  test.each(groupC.map((r) => [r.planSite, r] as const))(
    "plan site %i audits its use or is covered by a named helper",
    (planSite, row) => {
      const key = siteKeyOf(row);
      const calls = allCalls.filter((c) => c.site === key);
      const exemption = COVERED_ELSEWHERE[planSite as number];
      if (exemption) {
        expect(calls).toHaveLength(0); // listed only while it cannot audit itself
        const text = fs.readFileSync(
          path.join(path.dirname(BACKEND_ROOT), row.file),
          "utf8",
        );
        expect(text).toMatch(exemption.check);
        return;
      }
      expect(calls.length).toBeGreaterThan(0);
    },
  );

  test("the audit helpers themselves are group (b) rows, never group (c)", () => {
    const helperRows = fixture.sites.filter((r) =>
      r.file.endsWith("utils/platform-admin-audit.ts"),
    );
    expect(helperRows.length).toBe(2);
    expect(helperRows.every((r) => r.group === "b")).toBe(true);
  });

  test("a call's access agrees with the fixture's access of its site", () => {
    const rows = new Map(groupC.map((r) => [siteKeyOf(r), r]));
    const problems: string[] = [];
    for (const call of allCalls) {
      const row = call.site ? rows.get(call.site) : undefined;
      if (!row) continue;
      // The caller decides (a shared gate, the project helpers).
      if (row.access === "read+write" || row.access === "content-read+write") {
        continue;
      }
      if (!call.accessIsLiteral) {
        problems.push(`${call.site}: access is not a literal`);
      } else if (call.access !== row.access) {
        problems.push(
          `${call.site}: audited as ${call.access}, the fixture says ${row.access}`,
        );
      }
    }
    expect(problems).toEqual([]);
  });
});
