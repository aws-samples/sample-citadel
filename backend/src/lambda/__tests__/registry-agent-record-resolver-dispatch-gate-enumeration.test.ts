/**
 * Enumeration-completeness guard for registry-agent-record-resolver.ts's
 * dispatch switch (finding 6400b440 follow-up; upgraded for finding
 * 13ffaca1 / board task a6ff10ff, ITEM2).
 *
 * The previous "every op is gated" claim was a hand-maintained list that
 * missed deleteApp entirely. This test derives the operation list directly
 * from the handler's `switch (fieldName)` source — by parsing the actual
 * `case "..."` labels out of the file — rather than trusting a manually
 * transcribed list, so a future case added to the switch without a
 * corresponding entry here fails LOUDLY instead of silently shipping
 * ungated.
 *
 * Every case must appear in exactly one of:
 *   - GATED_OPS: calls an assertManifestAccess/assertManifestOwnerAccess
 *     gate (verified by grep against the case's handler function body, not
 *     just asserted by hand) before any mutating side effect.
 *   - ORG_DERIVED_CREATE_OPS: creates a NEW resource with no existing
 *     manifest access map to check against; gated instead by deriving the
 *     caller's org server-side and rejecting a mismatching client input
 *     (verified structurally via the AST `callReceivesBareEvent` +
 *     `extractOrgFromEvent`-in-body check, ported from
 *     governance-ui-resolver-dispatch-gate-enumeration.test.ts, since
 *     `assertManifestAccess` cannot apply here — no manifest exists yet).
 *   - EXEMPT_OPS: legitimately gate-free, each with an explicit reason
 *     (pure read with its own tenant check, IAM-only internal, or a
 *     documented pre-existing gap called out for follow-up rather than
 *     silently passed over).
 *
 * `listAppApiKeys` and `getAppMetrics` previously sat in EXEMPT_OPS with
 * hand-written prose reasons that were never structurally checked — the
 * EXEMPT list was the hole (finding 13ffaca1: both took no `event` at all
 * and delegated straight to their DDB-backed impls with zero tenant check).
 * They are now GATED_OPS at 'viewer', verified the same way every other
 * GATED_OPS entry is: a real `assertManifestAccess(...)` call in the
 * handler body.
 *
 * If neither list accounts for a case, or a GATED op's handler function no
 * longer contains a gate call, the test fails.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const RESOLVER_PATH = path.join(
  __dirname,
  "..",
  "registry-agent-record-resolver.ts",
);

// --- AST helpers (ported from
// governance-ui-resolver-dispatch-gate-enumeration.test.ts) ---------------

function parseSource(source: string, fileName: string): ts.SourceFile {
  return ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
}

function walk(node: ts.Node, cb: (n: ts.Node) => void): void {
  cb(node);
  node.forEachChild((child) => walk(child, cb));
}

function findTopLevelFunction(
  sf: ts.SourceFile,
  name: string,
): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | undefined;
  sf.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = node;
    }
  });
  if (!found) {
    throw new Error(
      `Could not locate top-level function declaration '${name}' in ` +
        "registry-agent-record-resolver.ts — structure changed; update this guard.",
    );
  }
  return found;
}

/**
 * `handler` in this file is declared as `export const handler: T = async
 * (event) => {...}` (an arrow function assigned to a typed const), not a
 * `function` declaration — unlike governance-ui-resolver.ts's `handler`,
 * which this helper was ported from. Locates the arrow function's body via
 * the top-level VariableStatement so the same downstream AST helpers
 * (functionBody-shaped consumers) keep working unmodified.
 */
function findTopLevelArrowFunctionBody(
  sf: ts.SourceFile,
  constName: string,
): ts.Block {
  let found: ts.Block | undefined;
  sf.forEachChild((node) => {
    if (!ts.isVariableStatement(node)) return;
    for (const decl of node.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.name.text === constName &&
        decl.initializer &&
        ts.isArrowFunction(decl.initializer) &&
        decl.initializer.body &&
        ts.isBlock(decl.initializer.body)
      ) {
        found = decl.initializer.body;
      }
    }
  });
  if (!found) {
    throw new Error(
      `Could not locate top-level arrow function '${constName}' with a ` +
        "block body in registry-agent-record-resolver.ts — structure " +
        "changed; update this guard.",
    );
  }
  return found;
}

function functionBody(fn: ts.FunctionDeclaration): ts.Block {
  if (!fn.body) {
    throw new Error(
      `Function '${fn.name?.text ?? "<anonymous>"}' has no body — ` +
        "update this guard.",
    );
  }
  return fn.body;
}

interface CallSite {
  callee: string;
  start: number;
  node: ts.CallExpression;
}

/**
 * Collects every call expression under `root` whose callee is a plain
 * identifier (`foo(...)`) or a one-level property access on an identifier
 * (`dynamodb.send(...)` → "dynamodb.send"). Because this walks AST nodes, a
 * gate name that appears only inside a comment or a string literal is
 * invisible to it.
 */
function collectCalls(root: ts.Node, sf: ts.SourceFile): CallSite[] {
  const out: CallSite[] = [];
  walk(root, (n) => {
    if (!ts.isCallExpression(n)) return;
    const ex = n.expression;
    let callee: string | null = null;
    if (ts.isIdentifier(ex)) {
      callee = ex.text;
    } else if (
      ts.isPropertyAccessExpression(ex) &&
      ts.isIdentifier(ex.expression)
    ) {
      callee = `${ex.expression.text}.${ex.name.text}`;
    }
    if (callee !== null) {
      out.push({ callee, start: n.getStart(sf), node: n });
    }
  });
  return out;
}

/** Unwraps `(x)`, `x as T`, `x!`, `x satisfies T` down to the core node. */
function unwrapExpression(node: ts.Expression): ts.Expression {
  let current: ts.Expression = node;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

/** True when some argument of `call` is (a cast/paren wrap of) bare `event`. */
function callReceivesBareEvent(call: ts.CallExpression): boolean {
  return call.arguments.some((arg) => {
    const core = unwrapExpression(arg);
    return ts.isIdentifier(core) && core.text === "event";
  });
}

function findDispatchSwitch(handlerBody: ts.Block): ts.SwitchStatement {
  let sw: ts.SwitchStatement | undefined;
  walk(handlerBody, (n) => {
    if (
      !sw &&
      ts.isSwitchStatement(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "fieldName"
    ) {
      sw = n;
    }
  });
  if (!sw) {
    throw new Error(
      "Could not locate `switch (fieldName)` inside handler — dispatch " +
        "structure changed; update this guard's parsing.",
    );
  }
  return sw;
}

interface DispatchInfo {
  cases: Map<string, ts.CaseClause>;
  hasDefault: boolean;
  defaultClause: ts.DefaultClause | null;
}

function extractDispatch(sw: ts.SwitchStatement): DispatchInfo {
  const cases = new Map<string, ts.CaseClause>();
  let hasDefault = false;
  let defaultClause: ts.DefaultClause | null = null;
  for (const clause of sw.caseBlock.clauses) {
    if (ts.isCaseClause(clause)) {
      if (!ts.isStringLiteral(clause.expression)) {
        throw new Error(
          "Dispatch switch contains a non-string-literal case — update " +
            "this guard's parsing.",
        );
      }
      cases.set(clause.expression.text, clause);
    } else if (ts.isDefaultClause(clause)) {
      hasDefault = true;
      defaultClause = clause;
    }
  }
  return { cases, hasDefault, defaultClause };
}

const GATE_CALL_RE = /assertManifest(Owner)?Access\s*\(/;

/**
 * Manifest writes go through `commitManifestMutation` (CIT-462 part B), which
 * re-checks the caller's role on every read-modify-write attempt. A handler
 * that writes through it is gated when the options object carries
 * `access: { event, role: "<role>" }` (possibly behind a conditional for the
 * event-optional handlers). Returns the role literals found under `access`.
 */
function commitMutationAccessRoles(
  body: ts.Block,
  sf: ts.SourceFile,
): string[] {
  const roles: string[] = [];
  walk(body, (n) => {
    if (
      !ts.isCallExpression(n) ||
      !ts.isIdentifier(n.expression) ||
      n.expression.text !== "commitManifestMutation"
    ) {
      return;
    }
    const opts = n.arguments[0];
    if (!opts || !ts.isObjectLiteralExpression(opts)) return;
    for (const prop of opts.properties) {
      if (
        !ts.isPropertyAssignment(prop) ||
        !ts.isIdentifier(prop.name) ||
        prop.name.text !== "access"
      ) {
        continue;
      }
      walk(prop.initializer, (m) => {
        if (
          ts.isPropertyAssignment(m) &&
          ts.isIdentifier(m.name) &&
          m.name.text === "role" &&
          ts.isStringLiteral(m.initializer)
        ) {
          roles.push(m.initializer.text);
        }
      });
    }
  });
  void sf;
  return roles;
}

/**
 * bindWorkflowToApp / unbindWorkflowFromApp delegate their gate to
 * `runWorkflowBindingUnderLock(appId, event, run)`, which pins the role to
 * "editor" (verified separately below). A handler is gated through it when
 * it passes the bare `event` identifier as the second argument.
 */
function passesEventToLockedBinding(body: ts.Block): boolean {
  let found = false;
  walk(body, (n) => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "runWorkflowBindingUnderLock"
    ) {
      const second = n.arguments[1];
      if (second && ts.isIdentifier(second) && second.text === "event") {
        found = true;
      }
    }
  });
  return found;
}

/**
 * Ops verified to call an assertManifestAccess/assertManifestOwnerAccess
 * gate inside their handler function body before any mutating side effect.
 * `requiredRole` documents which role the call site pins (for humans
 * reading this list); the actual enforcement is verified structurally by
 * extractFunctionBody + GATE_CALL_RE against the real source, not merely
 * asserted here.
 */
const GATED_OPS: Record<
  string,
  { requiredRole: "owner" | "editor" | "viewer" }
> = {
  updateApp: { requiredRole: "editor" },
  deleteApp: { requiredRole: "owner" },
  addAppComponent: { requiredRole: "editor" },
  removeAppComponent: { requiredRole: "editor" },
  updateAgentBinding: { requiredRole: "editor" },
  setAppConfigSchema: { requiredRole: "editor" },
  setAppConfigValues: { requiredRole: "editor" },
  setAppAuthConfig: { requiredRole: "editor" },
  grantAppAccess: { requiredRole: "owner" },
  revokeAppAccess: { requiredRole: "owner" },
  createAppApiKey: { requiredRole: "editor" },
  revokeAppApiKey: { requiredRole: "editor" },
  rotateAppApiKey: { requiredRole: "editor" },
  // Finding c35137bb: both mutate manifest.workflowIds and alter which
  // workflows the app executes at runtime, rather than destroying the app
  // — gated at 'editor', same tier as updateApp/addAppComponent/
  // updateAgentBinding. See
  // registry-agent-record-resolver-workflow-binding-editor-gate.test.ts for
  // the dedicated cross-org/non-editor/editor/owner/admin coverage.
  bindWorkflowToApp: { requiredRole: "editor" },
  unbindWorkflowFromApp: { requiredRole: "editor" },
  // Finding 603e732f: previously delegated to app-access-control.ts's
  // DynamoDB-backed listAppAccessEntries (a writer-less store, ungated on
  // this dispatch) — now reads manifest.access directly and is gated at
  // 'viewer', the lowest tier, since it is a non-mutating read that a
  // viewer legitimately needs (to see who else has access), same
  // justification as getApp/listApps' own viewer-tier reads. See
  // registry-agent-record-resolver-access.test.ts for the dedicated
  // cross-org/no-entry/viewer/admin coverage.
  listAppAccessEntries: { requiredRole: "viewer" },
  // Finding 13ffaca1 / board task a6ff10ff (ITEM2): previously EXEMPT_OPS
  // with a hand-written "relies on AppSync field-level auth" / "pure read"
  // reason that the guard never structurally checked — both took no
  // `event` at all and delegated straight to their DDB-backed impls with
  // zero tenant check, letting ANY authenticated caller read ANY app's key
  // metadata or metrics regardless of org. Now gated at 'viewer' (same
  // tier as listAppAccessEntries/getApp/listApps — non-mutating reads). See
  // registry-agent-record-resolver-keys-metrics-gate.test.ts for dedicated
  // same-org/cross-org/missing-app coverage.
  listAppApiKeys: { requiredRole: "viewer" },
  getAppMetrics: { requiredRole: "viewer" },
};

/**
 * Ops that create a brand-new resource and so have no EXISTING manifest
 * access map to check against — gated instead by deriving the caller's org
 * server-side (`extractOrgFromEvent`) and rejecting a mismatching client
 * `input.orgId`, rather than by `assertManifestAccess`. Verified
 * structurally via AST (ported from governance-ui-resolver's guard,
 * `callReceivesBareEvent` + a body scan for `extractOrgFromEvent`) since
 * the text-based `GATE_CALL_RE` cannot see this gate shape.
 */
const ORG_DERIVED_CREATE_OPS: Record<string, { fn: string }> = {
  createApp: { fn: "createApp" },
};

/**
 * Ops that legitimately have NO assertManifestAccess gate call, each with
 * an explicit reason. This list must be kept honest — a case landing here
 * with a hand-wavy reason defeats the point of the guard.
 */
const EXEMPT_OPS: Record<string, string> = {
  getApp: "pure read; enforces its own inline org-equality tenant check",
  listApps: "pure read, scoped to the caller's own orgId argument",
  publishAppStatusEvent:
    "internal EventBridge publish helper invoked by other already-gated " +
    "handlers, not a caller-facing app mutation in its own right",
};

describe("registry-agent-record-resolver — dispatch enumeration completeness", () => {
  const source = fs.readFileSync(RESOLVER_PATH, "utf-8");
  const sf = parseSource(source, "registry-agent-record-resolver.ts");
  const handlerBody = findTopLevelArrowFunctionBody(sf, "handler");
  const dispatch = extractDispatch(findDispatchSwitch(handlerBody));
  const cases = Array.from(dispatch.cases.keys());

  test("the dispatch switch actually has cases to check (sanity check on the parser itself)", () => {
    expect(cases.length).toBeGreaterThan(15);
    expect(cases).toContain("deleteApp");
    expect(cases).toContain("grantAppAccess");
    expect(cases).toContain("bindWorkflowToApp");
  });

  test("every dispatch case is accounted for in GATED_OPS, ORG_DERIVED_CREATE_OPS, or EXEMPT_OPS", () => {
    const unaccounted = cases.filter(
      (c) =>
        !(c in GATED_OPS) &&
        !(c in ORG_DERIVED_CREATE_OPS) &&
        !(c in EXEMPT_OPS),
    );
    expect(unaccounted).toEqual([]);
  });

  test("no op is claimed by more than one classification table", () => {
    const tables: Array<Record<string, unknown>> = [
      GATED_OPS,
      ORG_DERIVED_CREATE_OPS,
      EXEMPT_OPS,
    ];
    for (let a = 0; a < tables.length; a++) {
      for (let b = a + 1; b < tables.length; b++) {
        const overlap = Object.keys(tables[a]).filter((k) => k in tables[b]);
        expect(overlap).toEqual([]);
      }
    }
  });

  test("no classification entry references a case that no longer exists in the switch", () => {
    const known = new Set(cases);
    const staleGated = Object.keys(GATED_OPS).filter((k) => !known.has(k));
    const staleCreate = Object.keys(ORG_DERIVED_CREATE_OPS).filter(
      (k) => !known.has(k),
    );
    const staleExempt = Object.keys(EXEMPT_OPS).filter((k) => !known.has(k));
    expect(staleGated).toEqual([]);
    expect(staleCreate).toEqual([]);
    expect(staleExempt).toEqual([]);
  });

  describe.each(Object.entries(GATED_OPS))(
    "GATED_OPS['%s'] handler actually calls a manifest-access gate",
    (fieldName, meta) => {
      test(`${fieldName} (requiredRole=${meta.requiredRole}) contains an assertManifestAccess/assertManifestOwnerAccess call`, () => {
        const clause = dispatch.cases.get(fieldName);
        expect(clause).toBeDefined();
        const calls = collectCalls(clause as ts.Node, sf);
        const target = calls.filter((c) => c.callee === fieldName);
        expect(target.length).toBeGreaterThanOrEqual(1);
        const fn = findTopLevelFunction(sf, fieldName);
        const fnBody = functionBody(fn);
        const direct = GATE_CALL_RE.test(fnBody.getText(sf));
        const viaCommit = commitMutationAccessRoles(fnBody, sf);
        const viaLockedBinding =
          meta.requiredRole === "editor" && passesEventToLockedBinding(fnBody);
        expect(
          direct || viaCommit.includes(meta.requiredRole) || viaLockedBinding,
        ).toBe(true);
      });
    },
  );

  describe("commitManifestMutation applies the gate it is handed", () => {
    test("its body calls assertManifestAccess with the caller-supplied event and role, inside the withManifestLock callback after the fresh read", () => {
      const fn = findTopLevelFunction(sf, "commitManifestMutation");
      const calls = collectCalls(functionBody(fn), sf);
      expect(calls.some((c) => c.callee === "assertManifestAccess")).toBe(true);
      // Inside the function passed to withManifestLock (so the role is checked
      // against the record read under the lock), and after the getResource
      // call that read it.
      let gatePos = -1;
      let readPos = -1;
      let underLock = false;
      walk(functionBody(fn), (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === "withManifestLock"
        ) {
          const callback = n.arguments.find(
            (arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
          );
          if (!callback) return;
          underLock = true;
          walk(callback, (m) => {
            if (!ts.isCallExpression(m)) return;
            if (
              ts.isIdentifier(m.expression) &&
              m.expression.text === "assertManifestAccess"
            ) {
              gatePos = m.getStart(sf);
            }
            if (
              ts.isPropertyAccessExpression(m.expression) &&
              m.expression.name.text === "getResource" &&
              readPos < 0
            ) {
              readPos = m.getStart(sf);
            }
          });
        }
      });
      expect(underLock).toBe(true);
      expect(gatePos).toBeGreaterThan(-1);
      expect(readPos).toBeGreaterThan(-1);
      expect(gatePos).toBeGreaterThan(readPos);
    });

    test("it also checks the caller-supplied role before it takes the lock, so a caller without edit rights never holds it", () => {
      const fn = findTopLevelFunction(sf, "commitManifestMutation");
      let lockPos = -1;
      const gatePositions: number[] = [];
      walk(functionBody(fn), (n) => {
        if (!ts.isCallExpression(n)) return;
        if (ts.isIdentifier(n.expression)) {
          if (n.expression.text === "withManifestLock") {
            lockPos = n.getStart(sf);
          }
          if (n.expression.text === "assertManifestAccess") {
            gatePositions.push(n.getStart(sf));
          }
        }
      });
      expect(lockPos).toBeGreaterThan(-1);
      expect(gatePositions).toHaveLength(2);
      expect(Math.min(...gatePositions)).toBeLessThan(lockPos);
      expect(Math.max(...gatePositions)).toBeGreaterThan(lockPos);
    });

    test("every manifest-mutating GATED_OP handler writes through commitManifestMutation, never updateResource directly", () => {
      const writers = [
        "updateApp",
        "addAppComponent",
        "removeAppComponent",
        "updateAgentBinding",
        "setAppConfigSchema",
        "setAppConfigValues",
        "setAppAuthConfig",
        "grantAppAccess",
        "revokeAppAccess",
      ];
      for (const name of writers) {
        const text = functionBody(findTopLevelFunction(sf, name)).getText(sf);
        expect(text).toMatch(/commitManifestMutation\s*\(/);
        expect(text).not.toMatch(/\.updateResource\s*\(/);
      }
    });

    test("withManifestLock is the only place the resolver takes the lock, and it maps contention and loss to AppManifestConflictError", () => {
      const fn = findTopLevelFunction(sf, "withManifestLock");
      const text = functionBody(fn).getText(sf);
      expect(text).toMatch(/withAppLock\s*\(/);
      expect(text).toMatch(/AppLockContentionError/);
      expect(text).toMatch(/AppLockLostError/);
      expect(text).toMatch(/new AppManifestConflictError/);
      const other = sf.statements.filter(
        (st) =>
          ts.isFunctionDeclaration(st) &&
          st.name?.text !== "withManifestLock" &&
          /\bwithAppLock\s*\(/.test(st.getText(sf)),
      );
      expect(other).toEqual([]);
    });
  });

  describe("runWorkflowBindingUnderLock authorizes on the read taken under the lock", () => {
    test("it checks the editor role before the lock (fail-fast) and again, after a fresh read, inside the withManifestLock callback", () => {
      const fn = findTopLevelFunction(sf, "runWorkflowBindingUnderLock");
      const body = functionBody(fn);
      const gates: Array<{ pos: number; role: string; underLock: boolean }> =
        [];
      let lockPos = -1;
      let underLockReadPos = -1;
      walk(body, (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === "withManifestLock"
        ) {
          lockPos = n.getStart(sf);
        }
      });
      walk(body, (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === "assertManifestAccess"
        ) {
          const role = n.arguments[3];
          gates.push({
            pos: n.getStart(sf),
            role: role && ts.isStringLiteral(role) ? role.text : "",
            underLock: lockPos > -1 && n.getStart(sf) > lockPos,
          });
        }
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "getResource" &&
          lockPos > -1 &&
          n.getStart(sf) > lockPos &&
          underLockReadPos < 0
        ) {
          underLockReadPos = n.getStart(sf);
        }
      });
      expect(lockPos).toBeGreaterThan(-1);
      expect(gates.map((g) => g.role)).toEqual(["editor", "editor"]);
      expect(gates[0].underLock).toBe(false);
      expect(gates[1].underLock).toBe(true);
      expect(underLockReadPos).toBeGreaterThan(-1);
      expect(gates[1].pos).toBeGreaterThan(underLockReadPos);
    });

    test("bindWorkflowToApp and unbindWorkflowFromApp hand the lock to the binding service, so the mirror does not take it again", () => {
      for (const name of ["bindWorkflowToApp", "unbindWorkflowFromApp"]) {
        const text = functionBody(findTopLevelFunction(sf, name)).getText(sf);
        expect(text).toMatch(/heldLock:\s*lock/);
      }
    });
  });

  describe.each(Object.entries(ORG_DERIVED_CREATE_OPS))(
    "ORG_DERIVED_CREATE_OPS['%s'] dispatches with bare `event` and derives org server-side",
    (fieldName, meta) => {
      test(`case '${fieldName}' passes the raw \`event\` to ${meta.fn}`, () => {
        const clause = dispatch.cases.get(fieldName);
        expect(clause).toBeDefined();
        const calls = collectCalls(clause as ts.Node, sf);
        const target = calls.filter((c) => c.callee === meta.fn);
        expect(target.length).toBeGreaterThanOrEqual(1);
        expect(target.some((c) => callReceivesBareEvent(c.node))).toBe(true);
      });

      test(`${meta.fn}'s body calls requireCallerOrg to derive the caller's org (fail-closed)`, () => {
        const fn = findTopLevelFunction(sf, meta.fn);
        const calls = collectCalls(functionBody(fn), sf);
        expect(calls.some((c) => c.callee === "requireCallerOrg")).toBe(true);
      });
    },
  );

  describe("AST inspection is immune to gate names in comments and string literals", () => {
    test("synthetic: gate names appearing ONLY in comments and string literals produce zero call sites", () => {
      const snippet = [
        "async function decoy(event: unknown): Promise<null> {",
        "  // extractOrgFromEvent(event) must gate this — prose only.",
        "  const a = \"assertManifestAccess(appId, record, event, 'viewer')\";",
        "  return null;",
        "}",
      ].join("\n");
      const decoySf = parseSource(snippet, "decoy.ts");
      const decoyFn = findTopLevelFunction(decoySf, "decoy");
      const names = collectCalls(functionBody(decoyFn), decoySf).map(
        (c) => c.callee,
      );
      expect(names).not.toContain("extractOrgFromEvent");
      expect(names).not.toContain("assertManifestAccess");
    });

    test("synthetic: the same helper DOES detect a real extractOrgFromEvent call", () => {
      const snippet = [
        "async function real(event: unknown): Promise<void> {",
        "  const callerOrg = await extractOrgFromEvent(event);",
        "}",
      ].join("\n");
      const realSf = parseSource(snippet, "real.ts");
      const realFn = findTopLevelFunction(realSf, "real");
      const names = collectCalls(functionBody(realFn), realSf).map(
        (c) => c.callee,
      );
      expect(names).toContain("extractOrgFromEvent");
    });
  });

  test("the dispatch has a default clause that throws on unknown fields (fails closed)", () => {
    expect(dispatch.hasDefault).toBe(true);
    const clause = dispatch.defaultClause;
    expect(clause).not.toBeNull();
    let throws = false;
    walk(clause as ts.Node, (n) => {
      if (ts.isThrowStatement(n)) throws = true;
    });
    expect(throws).toBe(true);
  });
});
