/**
 * CIT-657 (PR 1 of 6): every platform-admin bypass site is pinned.
 *
 * `isAdminFromEvent` (Cognito group `admin`) and its HTTP API twin
 * `isAdminFromHttpEvent` are the markers of the platform admin tier. Most call
 * sites skip an organisation comparison (ADR 0003 group (c)). This guard parses
 * every production source under backend/src and requires each call site to be
 * classified in test/fixtures/platform-admin-sites.json (group, access,
 * decision). It fails, naming the file and the enclosing function, when
 *
 *   - a call site exists that the fixture does not list,
 *   - the fixture lists a site that no longer exists,
 *   - the number of calls in a function differs from the fixture's `count`, or
 *   - a marker is used in a way the scan cannot count: an aliased import
 *     (`import { isAdminFromEvent as x }`) or a reference that is not a call
 *     (`roles.some(isAdminFromEvent)`).
 *
 * The fixture is keyed by file, function name and marker, never by line
 * number, so unrelated edits do not break it. Adding a site means adding a row
 * with a decision, which is the review point this test exists for.
 *
 * Decisions follow the owner's choice of Option 3, "read across, write home"
 * (docs/adr/0003-org-admin-tier.md, addendum 2026-12-07): a cross-organisation
 * metadata read is kept and audited; a cross-organisation write is confined to
 * the caller's own organisation in PR 4, 5 or 6; a read of tenant content
 * (access `content-read`: the chatter connect and the two trace routes, and
 * the read callers of the two project helpers, access `content-read+write`) is
 * confined in PR 7 and PR 8 (decision 1bdd694c P2 B). `confined` marks a site
 * whose write path or content reads are confined (PR 4: assertRowOrg and the
 * sites that close through it; PR 5: assertProjectAccess and
 * assertProjectOrgAccess writes; PR 6: the resolver-local sites; PR 7: the
 * chatter and trace sites; PR 8: the project helpers' content reads). No group
 * (c) write or content-read site is left unconfined, no row defers a
 * confinement, and the guard fails on any other decision for one. What stays
 * open by design is the audited metadata read (access `read`).
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const MARKERS = ["isAdminFromEvent", "isAdminFromHttpEvent"] as const;
type Marker = (typeof MARKERS)[number];

const GROUPS = ["a", "b", "c"] as const;
const ACCESS = [
  "read",
  "content-read",
  "write",
  "read+write",
  "content-read+write",
] as const;
const DECISIONS = ["keep", "keep-and-audit", "confined"] as const;

interface FixtureRow {
  readonly file: string;
  readonly function: string;
  readonly marker: Marker;
  readonly count: number;
  readonly group: (typeof GROUPS)[number];
  readonly access: (typeof ACCESS)[number];
  readonly decision: (typeof DECISIONS)[number];
  readonly planSite?: number;
  readonly note?: string;
}

interface Fixture {
  readonly sites: readonly FixtureRow[];
}

/** Calls of one marker inside one function of one file. */
interface FoundSite {
  readonly file: string;
  readonly function: string;
  readonly marker: Marker;
  readonly count: number;
}

interface ScanResult {
  readonly sites: FoundSite[];
  /** Uses the scan cannot count; each is reported as a failure. */
  readonly unscannable: string[];
}

const BACKEND_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(BACKEND_ROOT, "src");
const FIXTURE_PATH = path.join(
  __dirname,
  "fixtures",
  "platform-admin-sites.json",
);

function isMarker(text: string): text is Marker {
  return (MARKERS as readonly string[]).includes(text);
}

/** The name a function-like node is known by, or undefined for an unnamed one. */
function functionNameOf(node: ts.Node): string | undefined {
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.name
  ) {
    return node.name.getText();
  }
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) {
    return undefined;
  }
  // Unnamed function: take the name it is bound to.
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) {
    return parent.name.getText();
  }
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    return parent.left.getText();
  }
  // `export const handler = wrap(async (event) => { ... })`
  if (ts.isCallExpression(parent)) {
    const holder = parent.parent;
    if (ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder)) {
      return holder.name.getText();
    }
  }
  return undefined;
}

/** Innermost named function around a node; unnamed callbacks defer outward. */
function enclosingFunction(node: ts.Node): string {
  for (let p = node.parent; p; p = p.parent) {
    const name = functionNameOf(p);
    if (name) return name;
  }
  return "<top>";
}

/**
 * Every use of a platform-admin marker in one source text. Comments are not
 * nodes, so they are never counted. A function declaration of the marker
 * itself, a plain import and a re-export are not uses.
 */
export function findAdminSites(
  fileName: string,
  sourceText: string,
): ScanResult {
  const source = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const tally = new Map<string, FoundSite>();
  const unscannable: string[] = [];

  const where = (node: ts.Node): string =>
    `${fileName} function ${enclosingFunction(node)}`;

  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && node.propertyName) {
      // import { isAdminFromEvent as other }: later calls are invisible.
      if (isMarker(node.propertyName.text)) {
        unscannable.push(
          `${fileName}: ${node.propertyName.text} is imported under the alias ` +
            `${node.name.text}; import it without an alias so the guard can count its calls`,
        );
      }
    } else if (
      ts.isIdentifier(node) &&
      isMarker(node.text) &&
      !isDeclarationOrImport(node)
    ) {
      const call = callOf(node);
      if (call) {
        const fn = enclosingFunction(call);
        const key = `${node.text}|${fn}`;
        const found = tally.get(key);
        tally.set(key, {
          file: fileName,
          function: fn,
          marker: node.text,
          count: (found?.count ?? 0) + 1,
        });
      } else {
        unscannable.push(
          `${where(node)}: ${node.text} is referenced without being called; ` +
            `call it directly so the guard can count it`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { sites: [...tally.values()], unscannable };
}

/** The call expression whose callee is this identifier, if any. */
function callOf(id: ts.Identifier): ts.CallExpression | undefined {
  const parent = id.parent;
  if (ts.isCallExpression(parent) && parent.expression === id) return parent;
  if (
    ts.isPropertyAccessExpression(parent) &&
    parent.name === id &&
    ts.isCallExpression(parent.parent) &&
    parent.parent.expression === parent
  ) {
    return parent.parent;
  }
  return undefined;
}

function isDeclarationOrImport(id: ts.Identifier): boolean {
  const parent = id.parent;
  return (
    (ts.isFunctionDeclaration(parent) && parent.name === id) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isTypeQueryNode(parent) ||
    // `typeof isAdminFromEvent` in a type position and doc-style type refs
    ts.isTypeReferenceNode(parent)
  );
}

function siteKey(s: {
  file: string;
  function: string;
  marker: string;
}): string {
  return `${s.file}|${s.function}|${s.marker}`;
}

/** Every difference between the scan and the fixture, each naming file and function. */
export function compareToFixture(scan: ScanResult, fixture: Fixture): string[] {
  const problems: string[] = [...scan.unscannable];
  const rows = new Map(fixture.sites.map((r) => [siteKey(r), r]));
  const found = new Map(scan.sites.map((s) => [siteKey(s), s]));

  for (const [key, site] of found) {
    const row = rows.get(key);
    if (!row) {
      problems.push(
        `unlisted platform-admin site: ${site.file} function ${site.function} ` +
          `calls ${site.marker} ${site.count} time(s); add a row to ` +
          `test/fixtures/platform-admin-sites.json with a group, access and decision`,
      );
    } else if (row.count !== site.count) {
      problems.push(
        `count differs: ${site.file} function ${site.function} calls ` +
          `${site.marker} ${site.count} time(s), the fixture lists ${row.count}`,
      );
    }
  }
  for (const [key, row] of rows) {
    if (!found.has(key)) {
      problems.push(
        `stale fixture row: ${row.file} function ${row.function} no longer ` +
          `calls ${row.marker}; remove the row from test/fixtures/platform-admin-sites.json`,
      );
    }
  }
  return problems;
}

function productionSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...productionSources(full));
    else if (
      /\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !/\.(test|spec)\.tsx?$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

function scanRepository(): ScanResult {
  const sites: FoundSite[] = [];
  const unscannable: string[] = [];
  for (const abs of productionSources(SRC_ROOT)) {
    const text = fs.readFileSync(abs, "utf8");
    if (!MARKERS.some((m) => text.includes(m))) continue;
    const rel = path
      .relative(path.dirname(BACKEND_ROOT), abs)
      .split(path.sep)
      .join("/");
    const result = findAdminSites(rel, text);
    sites.push(...result.sites);
    unscannable.push(...result.unscannable);
  }
  return { sites, unscannable };
}

function loadFixture(): Fixture {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as Fixture;
}

describe("CIT-657 the platform-admin site scan sees what it should", () => {
  const FILE = "backend/src/lambda/x-resolver.ts";

  test("finds a call and names its enclosing function", () => {
    const { sites, unscannable } = findAdminSites(
      FILE,
      `export async function listThings(event) {\n  if (isAdminFromEvent(event)) return all();\n}`,
    );
    expect(unscannable).toEqual([]);
    expect(sites).toEqual([
      {
        file: FILE,
        function: "listThings",
        marker: "isAdminFromEvent",
        count: 1,
      },
    ]);
  });

  test("counts two calls in one function as one site with count 2", () => {
    const { sites } = findAdminSites(
      FILE,
      `function both(e) { return isAdminFromEvent(e) || isAdminFromEvent(e); }`,
    );
    expect(sites.map((s) => [s.function, s.count])).toEqual([["both", 2]]);
  });

  test("names an arrow function by the variable it is bound to", () => {
    const { sites } = findAdminSites(
      FILE,
      `const gate = (e) => isAdminFromHttpEvent(e);`,
    );
    expect(sites.map((s) => [s.function, s.marker])).toEqual([
      ["gate", "isAdminFromHttpEvent"],
    ]);
  });

  test("names a wrapped handler by the variable the wrapper result is bound to", () => {
    const { sites } = findAdminSites(
      FILE,
      `export const handler = wrap(async (e) => { return isAdminFromEvent(e); });`,
    );
    expect(sites.map((s) => s.function)).toEqual(["handler"]);
  });

  test("names a method by its own name", () => {
    const { sites } = findAdminSites(
      FILE,
      `class R { check(e) { return isAdminFromEvent(e); } }`,
    );
    expect(sites.map((s) => s.function)).toEqual(["check"]);
  });

  test("an unnamed callback defers to the named function around it", () => {
    const { sites } = findAdminSites(
      FILE,
      `function outer(events) {\n  events.forEach(function (e) { isAdminFromEvent(e); });\n}`,
    );
    expect(sites.map((s) => s.function)).toEqual(["outer"]);
  });

  test("a call outside every function is named <top>", () => {
    const { sites } = findAdminSites(
      FILE,
      `const flag = isAdminFromEvent(ev);`,
    );
    expect(sites.map((s) => s.function)).toEqual(["<top>"]);
  });

  test("counts a call through a namespace import", () => {
    const { sites } = findAdminSites(
      FILE,
      `import * as authEvent from "../utils/auth-event";\nfunction f(e) { return authEvent.isAdminFromEvent(e); }`,
    );
    expect(sites.map((s) => [s.function, s.marker])).toEqual([
      ["f", "isAdminFromEvent"],
    ]);
  });

  test("ignores comments, a plain import, a re-export and the declaration itself", () => {
    const { sites, unscannable } = findAdminSites(
      FILE,
      [
        `import { isAdminFromEvent } from "../utils/auth-event";`,
        `export { isAdminFromEvent } from "../utils/auth-event";`,
        `// isAdminFromEvent(event) is described here`,
        `/** isAdminFromHttpEvent(event) too */`,
        `export function isAdminFromEvent(event: unknown): boolean { return false; }`,
        `const s = "isAdminFromEvent(event)";`,
      ].join("\n"),
    );
    expect(sites).toEqual([]);
    expect(unscannable).toEqual([]);
  });

  test("does not count a similarly named function", () => {
    const { sites } = findAdminSites(
      FILE,
      `function f(e) { return isOrgAdminFromEvent(e) || isAdminFromEventX(e); }`,
    );
    expect(sites).toEqual([]);
  });

  test("reports an aliased import: later calls would be invisible", () => {
    const { unscannable } = findAdminSites(
      FILE,
      `import { isAdminFromEvent as amAdmin } from "../utils/auth-event";\nfunction f(e) { return amAdmin(e); }`,
    );
    expect(unscannable).toHaveLength(1);
    expect(unscannable[0]).toContain(FILE);
    expect(unscannable[0]).toContain("alias amAdmin");
  });

  test("reports a reference that is not a call, naming the function", () => {
    const { unscannable } = findAdminSites(
      FILE,
      `function viewers(events) { return events.some(isAdminFromEvent); }`,
    );
    expect(unscannable).toHaveLength(1);
    expect(unscannable[0]).toContain(`${FILE} function viewers`);
  });
});

describe("CIT-657 the guard fails on drift, naming file and function", () => {
  const FILE = "backend/src/lambda/x-resolver.ts";
  const row = (over: Partial<FixtureRow> = {}): FixtureRow => ({
    file: FILE,
    function: "listThings",
    marker: "isAdminFromEvent",
    count: 1,
    group: "c",
    access: "read",
    decision: "keep-and-audit",
    ...over,
  });
  const SOURCE = `export async function listThings(e) { return isAdminFromEvent(e); }`;

  test("passes when the fixture and the source agree", () => {
    expect(
      compareToFixture(findAdminSites(FILE, SOURCE), { sites: [row()] }),
    ).toEqual([]);
  });

  test("an added isAdminFromEvent call fails and names the file and function", () => {
    const withNewSite = `${SOURCE}\nexport function deleteThing(e) { if (isAdminFromEvent(e)) return; }`;
    const problems = compareToFixture(findAdminSites(FILE, withNewSite), {
      sites: [row()],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("unlisted platform-admin site");
    expect(problems[0]).toContain(FILE);
    expect(problems[0]).toContain("function deleteThing");
  });

  test("an added isAdminFromHttpEvent call fails too", () => {
    const withNewSite = `${SOURCE}\nexport function route(e) { return isAdminFromHttpEvent(e); }`;
    const problems = compareToFixture(findAdminSites(FILE, withNewSite), {
      sites: [row()],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("function route");
    expect(problems[0]).toContain("isAdminFromHttpEvent");
  });

  test("a second call in a listed function fails with the counts", () => {
    const twice = `export async function listThings(e) { return isAdminFromEvent(e) && isAdminFromEvent(e); }`;
    const problems = compareToFixture(findAdminSites(FILE, twice), {
      sites: [row()],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("count differs");
    expect(problems[0]).toContain(`${FILE} function listThings`);
  });

  test("a deleted fixture row fails and names the file and function", () => {
    const problems = compareToFixture(findAdminSites(FILE, SOURCE), {
      sites: [],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("unlisted platform-admin site");
    expect(problems[0]).toContain(`${FILE} function listThings`);
  });

  test("a fixture row for a site that was removed fails and names the file and function", () => {
    const problems = compareToFixture(findAdminSites(FILE, `export {};`), {
      sites: [row()],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("stale fixture row");
    expect(problems[0]).toContain(`${FILE} function listThings`);
  });

  test("a renamed function is both unlisted and stale", () => {
    const renamed = SOURCE.replace("listThings", "listWidgets");
    const problems = compareToFixture(findAdminSites(FILE, renamed), {
      sites: [row()],
    });
    expect(problems.map((p) => p.split(":")[0]).sort()).toEqual([
      "stale fixture row",
      "unlisted platform-admin site",
    ]);
  });

  test("an unscannable use is carried into the failures", () => {
    const aliased = `import { isAdminFromEvent as a } from "x";\n${SOURCE}`;
    const problems = compareToFixture(findAdminSites(FILE, aliased), {
      sites: [row()],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("alias a");
  });
});

/** A site whose write path or tenant content reads are confined (PRs 4 to 7). */
function isConfineDecision(decision: string): boolean {
  return decision === "confined";
}

describe("CIT-657 the fixture is well formed and follows Option 3", () => {
  let fixture: Fixture;
  beforeAll(() => {
    fixture = loadFixture();
  });

  test("every row has a known group, access and decision", () => {
    const bad = fixture.sites.filter(
      (r) =>
        !GROUPS.includes(r.group) ||
        !ACCESS.includes(r.access) ||
        !DECISIONS.includes(r.decision) ||
        !isMarker(r.marker) ||
        !Number.isInteger(r.count) ||
        r.count < 1,
    );
    expect(bad.map((r) => `${r.file} ${r.function}`)).toEqual([]);
  });

  test("no two rows share a file, function and marker", () => {
    const keys = fixture.sites.map(siteKey);
    const duplicated = keys.filter((k, i) => keys.indexOf(k) !== i);
    expect(duplicated).toEqual([]);
  });

  test("rows are sorted by file, function and marker so diffs stay reviewable", () => {
    const keys = fixture.sites.map(siteKey);
    expect(keys).toEqual([...keys].sort());
  });

  test("group (a) and (b) sites are kept: they are platform gates or user administration", () => {
    const wrong = fixture.sites.filter(
      (r) => r.group !== "c" && r.decision !== "keep",
    );
    expect(wrong.map((r) => `${r.file} ${r.function}`)).toEqual([]);
  });

  test("a cross-organisation read is kept and audited", () => {
    const wrong = fixture.sites.filter(
      (r) =>
        r.group === "c" &&
        r.access === "read" &&
        r.decision !== "keep-and-audit",
    );
    expect(wrong.map((r) => `${r.file} ${r.function}`)).toEqual([]);
  });

  test("a cross-organisation write, or a gate with write callers, is confined (PRs 4 to 6)", () => {
    const wrong = fixture.sites.filter(
      (r) =>
        r.group === "c" &&
        r.access !== "read" &&
        !isConfineDecision(r.decision),
    );
    expect(wrong.map((r) => `${r.file} ${r.function}`)).toEqual([]);
  });

  test("a confine decision is only given to a group (c) site", () => {
    const wrong = fixture.sites.filter(
      (r) => isConfineDecision(r.decision) && r.group !== "c",
    );
    expect(wrong.map((r) => `${r.file} ${r.function}`)).toEqual([]);
  });

  test("the helpers named in the plan are confined in the PR the plan gives", () => {
    const decisionOf = (file: string, fn: string): string | undefined =>
      fixture.sites.find((r) => r.file === file && r.function === fn)?.decision;
    expect(
      decisionOf("backend/src/utils/row-org-access.ts", "assertRowOrg"),
    ).toBe("confined");
    expect(
      decisionOf("backend/src/utils/project-access.ts", "assertProjectAccess"),
    ).toBe("confined");
    expect(
      decisionOf(
        "backend/src/utils/project-org-access.ts",
        "assertProjectOrgAccess",
      ),
    ).toBe("confined");
  });

  test("the confined sites are the write paths of assertRowOrg (PR 4), of the project helpers (PR 5), the resolver-local writes (PR 6) and the tenant content reads (PR 7)", () => {
    const confined = fixture.sites
      .filter((r) => r.decision === "confined")
      .map((r) => r.planSite)
      .sort((x, y) => (x ?? 0) - (y ?? 0));
    expect(confined).toEqual([
      1, 4, 5, 8, 11, 18, 24, 31, 32, 35, 36, 38, 39, 40, 41, 42, 43, 44, 46,
      47,
    ]);
  });

  test("the sites left open are metadata reads: the group (c) rows that are not confined are of access read", () => {
    const left = fixture.sites.filter(
      (r) => r.group === "c" && r.decision !== "confined",
    );
    expect(left.length).toBeGreaterThan(0);
    expect(left.every((r) => r.access === "read")).toBe(true);
  });

  test("a read of tenant content is confined (CIT-657 PR 7 and PR 8): the chatter connect, both trace routes and the project helpers' read callers", () => {
    const content = fixture.sites
      .filter((r) => r.access.startsWith("content-read"))
      .map((r) => r.planSite)
      .sort((x, y) => (x ?? 0) - (y ?? 0));
    expect(content).toEqual([11, 35, 36, 46, 47]);
    expect(
      fixture.sites.filter(
        (r) => r.access.startsWith("content-read") && r.decision !== "confined",
      ),
    ).toEqual([]);
  });

  test("the project helpers are of access content-read+write: they have no plain read caller left (CIT-657 PR 8)", () => {
    const helpers = fixture.sites.filter(
      (r) => r.planSite === 35 || r.planSite === 36,
    );
    expect(helpers.map((r) => r.access)).toEqual([
      "content-read+write",
      "content-read+write",
    ]);
  });

  test("no row defers a confinement: the fixture has no open site (CIT-657 PR 8)", () => {
    const open = fixture.sites.filter((r) =>
      /follow-up row|stay open until|until the next PR|deferred/i.test(
        r.note ?? "",
      ),
    );
    expect(open.map((r) => `${r.file} ${r.function}`)).toEqual([]);
    const unconfined = fixture.sites.filter(
      (r) =>
        r.group === "c" && r.access !== "read" && r.decision !== "confined",
    );
    expect(unconfined.map((r) => `${r.file} ${r.function}`)).toEqual([]);
  });

  test("the raw trace id route has no row: it was removed (decision 1bdd694c P6 B)", () => {
    expect(
      fixture.sites.filter((r) => r.function === "handleRawTraceId"),
    ).toEqual([]);
  });

  test("the classification totals are 96 sites: 5 in (a), 44 in (b), 47 in (c)", () => {
    const total = (group: string): number =>
      fixture.sites
        .filter((r) => r.group === group)
        .reduce((n, r) => n + r.count, 0);
    expect([total("a"), total("b"), total("c")]).toEqual([5, 44, 47]);
  });

  test("the 47 cross-organisation sites carry plan site numbers 1 to 47", () => {
    const numbers = fixture.sites
      .filter((r) => r.group === "c")
      .map((r) => r.planSite)
      .sort((x, y) => (x ?? 0) - (y ?? 0));
    expect(numbers).toEqual(Array.from({ length: 47 }, (_, i) => i + 1));
  });
});

describe("CIT-657 every platform-admin call site in backend/src is classified", () => {
  test("the scan of backend/src matches the fixture", () => {
    const problems = compareToFixture(scanRepository(), loadFixture());
    expect(problems).toEqual([]);
  });

  test("the scan sees the call sites left after PR 7: 90 of isAdminFromEvent and 6 of isAdminFromHttpEvent (the plan counted 89 and 6; PR 2 added the two audit helpers; PR 7 removed the raw trace id route)", () => {
    const scan = scanRepository();
    const calls = (marker: Marker): number =>
      scan.sites
        .filter((s) => s.marker === marker)
        .reduce((n, s) => n + s.count, 0);
    expect([calls("isAdminFromEvent"), calls("isAdminFromHttpEvent")]).toEqual([
      90, 6,
    ]);
  });
});
